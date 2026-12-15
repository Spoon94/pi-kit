import { completedSummary, selectNext, wipCount } from "../board/selectors.js";
import type { BoardState, Task } from "../board/types.js";
import { passingEvidence } from "../board/evidence.js";
import { detectCycle, formatCycle } from "../board/graph.js";
import { jobFactsOf } from "../../shared/bg/facts.js";
import type { JobStore } from "../../shared/bg/store.js";
import { DEFAULTS, type VigilConfig } from "../lib/config.js";
import { formatElapsedCoarse, quantizeNow } from "../lib/format.js";
import { sanitizeMultiline, sanitizeTerminalText } from "../lib/sanitize.js";

export const WIDGET_KEY = "vigil-todo";
export const STATUS_KEY = "vigil-todo-status";

/** Persistent status-line indicator (C2); empty when there are no tasks or jobs, taking no space. */
export function renderStatus(state: BoardState, jobs: JobStore): string | undefined {
  if (state.counters.halted) return "vigil ⏸ halted";
  const active = jobs.all().filter((j) => j.status === "running" || j.retryAt != null).length;
  if (active > 0) return `vigil ● ${active} job${active === 1 ? "" : "s"}`;
  const visible = state.tasks.filter((t) => t.status !== "deleted");
  if (visible.length === 0) return undefined;
  // A board with only historical rows (completed / parked) is idle: the footer clears (C2).
  if (!visible.some((t) => t.status === "in_progress" || t.status === "pending")) return undefined;
  const done = visible.filter((t) => t.status === "completed").length;
  const parked = visible.filter((t) => t.status === "parked").length;
  return parked > 0 ? `vigil ✓ ${done}/${visible.length} · ${parked} parked` : `vigil ✓ ${done}/${visible.length}`;
}

/** Live work worth a permanently mounted widget: anything queued, running, in backoff, or halted. */
export function hasActiveWork(state: BoardState, jobs: JobStore): boolean {
  if (state.counters.halted) return true;
  if (state.tasks.some((t) => t.status === "in_progress" || t.status === "pending")) return true;
  return jobs.all().some((j) => j.status === "running" || j.retryAt != null);
}

/** Truncate panel rows to display width (conservatively by char count) with an ellipsis; the full /todos view does not truncate. */
export function truncateToWidth(value: string, width: number): string {
  const chars = Array.from(value);
  if (chars.length <= width) return value;
  return chars.slice(0, Math.max(0, width - 1)).join("") + "…";
}

export function layoutRows(
  state: BoardState, jobs: JobStore, budget: number,
  cfg: VigilConfig = DEFAULTS, now = Date.now(), width = 100,
) {
  const sum = completedSummary(state, jobs);
  const atLimit = state.counters.turnsUsed >= cfg.maxTurns;
  // One pass over the task list for the three groups; newest-first for the parked expansion (single sort).
  const inflight: Task[] = [];
  const pending: Task[] = [];
  const parked: Task[] = [];
  for (const t of state.tasks) {
    if (t.status === "in_progress") inflight.push(t);
    else if (t.status === "pending") pending.push(t);
    else if (t.status === "parked") parked.push(t);
  }
  parked.sort((a, b) => b.id - a.id);
  const busySlots = jobs.all().filter((j) => j.status === "running" || j.retryAt != null).length;
  const capacityFull = busySlots >= cfg.maxConcurrentJobs;
  const stuck = pending.length > 0 && !capacityFull && wipCount(state) < cfg.wipLimit
    && selectNext(state, cfg.wipLimit, capacityFull) === undefined;
  const active = wipCount(state);
  const oversold = active > cfg.wipLimit;
  const head = `● vigil-todo ${sum.done}/${sum.total}${parked.length ? ` · ⚠ ${parked.length} parked` : ""}`
    + `${atLimit ? ` · ⏸ turn limit reached (${state.counters.turnsUsed}/${cfg.maxTurns})` : ""}`
    + `${oversold ? ` · ⚠ WIP oversold (${active}/${cfg.wipLimit})` : ""}`
    + `${stuck ? " · ⚠ nothing actionable" : ""}`;
  const rows: string[] = [head];
  const protectedRows = new Set<number>();
  let used = 1;

  // Priority (§26.6): head + in_progress are guaranteed first and are never squeezed by a fixed
  // reservation; then pending, done summary, parked expansion, and one merged tail row last.
  // Head + at least one running row is guaranteed; extra running rows yield to the tail when tight.
  const inflightCap = inflight.length > budget - 1 ? Math.max(2, budget - 1) : Math.max(2, budget);
  let hiddenInflight = 0;
  for (const t of inflight) {
    if (used >= inflightCap) { hiddenInflight++; continue; }
    const running = jobs.all().find((j) => j.taskId === t.id && j.status === "running");
    const elapsed = running ? ` · ✶ ${formatElapsedCoarse(now - running.startedAt, cfg.elapsedGranularityMs)}` : "";
    // The denominator follows the job's own retry budget (per-job policy), not the config default.
    const retry = running ? ` · ↻ retry ${running.attempt}/${1 + (running.maxRetries ?? cfg.retries)}` : "";
    const id = `◐ #${t.id}`;
    const suffixFull = `${elapsed}${retry}`;
    // When the row is very tight, drop the "·" separators before dropping the marker.
    const suffixCompact = `${elapsed.replace(/^ · /, " ")}${retry.replace(/^ · /, " ")}`;
    const fits = (candidate: string): boolean => width - Array.from(candidate).length >= Array.from(id).length + 1;
    const suffix = fits(suffixFull) || !fits(suffixCompact) ? suffixFull : suffixCompact;
    const detail = `${sanitizeTerminalText(t.subject)}${t.activeForm ? ` (${sanitizeTerminalText(t.activeForm)})` : ""}`;
    // Only subject/activeForm are truncatable: the icon+id marker and the ✶/↻ suffix must survive
    // any width (the suffix may exceed the row before the marker is dropped).
    const label = `├─ ${id}`;
    const suffixW = Array.from(suffix).length;
    const room = width - suffixW;
    let line: string;
    if (room >= Array.from(label).length + 1) {
      const cut = truncateToWidth(detail, room - Array.from(label).length - 1);
      line = `${label}${cut ? ` ${cut}` : ""}${suffix}`;
    } else if (room >= Array.from(id).length + 1) {
      const cut = truncateToWidth(detail, room - Array.from(id).length - 1);
      line = `${id}${cut ? ` ${cut}` : ""}${suffix}`;
    } else {
      line = `${id}${suffix}`;               // last resort: marker + suffix, may exceed the width
    }
    rows.push(line);
    protectedRows.add(rows.length - 1);
    used++;
  }
  const rem = budget - used;
  // The merged tail row outranks the done summary and parked expansion, but never the running rows.
  const tailNeeded = parked.length > 0 || hiddenInflight > 0 || pending.length > rem;
  const tailReserve = tailNeeded && budget - used >= 1 ? 1 : 0;
  const contentRoom = Math.max(used, budget - tailReserve);
  // The done summary keeps its slot when at least one content row can also survive; a tiny
  // budget drops it before the running rows or the tail (F180 vs F185/F186).
  const doneReserve = sum.done > 0 && contentRoom - used >= 2 ? 1 : 0;
  const pendingRoom = contentRoom - doneReserve;

  let shownPending = 0;
  for (const t of pending) {
    if (used >= pendingRoom) break;
    const dep = t.blockedBy?.length ? `  ⛓ ${t.blockedBy.map((d) => `#${d}`).join(",")}` : "";
    rows.push(`├─ ○ #${t.id} ${sanitizeTerminalText(t.subject)}${dep}`);
    used++;
    shownPending++;
  }
  const hiddenPending = pending.length - shownPending;

  const summaryParts = [
    `${sum.done} done`,
    sum.evidenceRolled ? "⚠ evidence rolled" : (sum.allExit0 ? "all exit 0" : "nonzero exit"),
  ];
  if (sum.fpUnknown) summaryParts.push(`⚠ ${sum.fpUnknown} with fp:?`);
  if (sum.reverified) summaryParts.push(`↺ ${sum.reverified} reverified`);
  if (sum.verifyChanged) summaryParts.push(`${sum.verifyChanged} verify changed`);
  const showDone = sum.done > 0 && doneReserve > 0 && used < contentRoom;
  if (showDone) { rows.push(`├─ ✓ ${summaryParts.join(" · ")}`); used++; }

  // Parked tasks are always a compact summary (never two rows, never a repeated reason): /todos is
  // the full drill-down, so a stale park reason does not sit in the live widget across turns (§33).
  const folded = parked.length;
  let tail = "";
  if (folded > 0 || hiddenPending > 0 || hiddenInflight > 0) {
    const bits: string[] = [];
    if (folded > 0) bits.push(`⚠ ${folded} parked`);
    if (hiddenPending > 0) bits.push(`+${hiddenPending} pending`);
    if (hiddenInflight > 0) bits.push(`+${hiddenInflight} in_progress`);
    tail = `└─ ${bits.join(" · ")}`;
  }

  if (rows.length > 1 && !tail) rows[rows.length - 1] = rows[rows.length - 1].replace("├─", "└─");
  const suffix = "（/todos）";
  const mapped = rows.map((r, i) => (protectedRows.has(i) ? sanitizeTerminalText(r) : truncateToWidth(sanitizeTerminalText(r), width)));
  if (tail && rows.length >= budget) tail = "";                 // no slot left at all
  if (tail) {
    // The guidance suffix never participates in truncation: cut the body, then append it whole.
    const body = truncateToWidth(tail, Math.max(0, width - Array.from(suffix).length));
    mapped.push(Array.from(suffix).length <= width ? `${body}${suffix}` : suffix);
  }
  return { rows: mapped, hiddenParked: folded };
}

export function renderPanel(
  state: BoardState, jobs: JobStore, cfg: VigilConfig, width = 100, now = quantizeNow(Date.now(), cfg.elapsedGranularityMs),
): string[] {
  if (state.tasks.every((t) => t.status === "deleted")) return [];
  return [...layoutRows(state, jobs, cfg.maxWidgetLines, cfg, now, width).rows, ""];
}

/** Cheap identity of everything the live panel shows; equal stamps mean "no re-render needed". */
export interface PanelStamp {
  board: unknown; jobs: number; running: number; retry: number;
  now: number; halted: boolean | undefined; turns: number; collapsed: boolean;
}

export function panelStamp(
  board: BoardState, jobs: JobStore, now: number, collapsed: boolean,
): PanelStamp {
  let running = 0;
  let retry = 0;
  for (const j of jobs.all()) {
    if (j.status === "running") running++;
    if (j.retryAt != null) retry++;
  }
  return {
    board, jobs: jobs.all().length, running, retry,
    now, halted: board.counters.halted, turns: board.counters.turnsUsed, collapsed,
  };
}

export function samePanelStamp(a: PanelStamp | undefined, b: PanelStamp): boolean {
  return a !== undefined && a.board === b.board && a.jobs === b.jobs && a.running === b.running
    && a.retry === b.retry && a.now === b.now && a.halted === b.halted
    && a.turns === b.turns && a.collapsed === b.collapsed;
}

export function renderTodos(state: BoardState, _jobs: JobStore): string {
  const text = state.tasks.filter((t) => t.status !== "deleted").map((t) => {
    const fin = (t.evidence ?? []).filter((e) => e.chainFinal).at(-1);
    const ev = fin ? `  exit ${fin.exitCode ?? "?"} fp:${fin.fp}` : "";
    const park = t.park ? `  parked: ${t.park.reason}` : "";
    return `[${t.status}] #${t.id} ${t.subject}${ev}${park}`;
  }).join("\n") || "No tasks";
  return sanitizeMultiline(text);
}

export interface DoctorExtra {
  purgedRoots: number; retentionOverdue: number; orphanJobs: number;
  maxTurns?: number; wipLimit?: number; maxConcurrentJobs?: number;
}

export function renderDoctor(state: BoardState, jobs: JobStore, conflict: boolean, degraded?: string, extra?: DoctorExtra): string {
  const lines: string[] = [];
  if (conflict) lines.push("✗ todo tool conflict: old package not unloaded, this extension registered no event handlers");
  if (degraded) lines.push(`✗ ${degraded}`);
  if (state.counters.halted) lines.push("⏸ Halted → /vigil-todo resume to resume");
  const maxTurns = extra?.maxTurns ?? DEFAULTS.maxTurns;
  if (state.counters.turnsUsed >= maxTurns) {
    lines.push(`⏸ Turn limit reached (${state.counters.turnsUsed}/${maxTurns}) → user sends a message to reset`);
  }
  const wipLimit = extra?.wipLimit ?? DEFAULTS.wipLimit;
  const maxJobs = extra?.maxConcurrentJobs ?? DEFAULTS.maxConcurrentJobs;
  const active = wipCount(state);
  if (active > wipLimit) {
    lines.push(`⚠ ${active} in_progress exceeds wipLimit=${wipLimit} (historical residue; park to release)`);
  }
  const pending = state.tasks.filter((t) => t.status === "pending");
  const busySlots = jobs.all().filter((j) => j.status === "running" || j.retryAt != null).length;
  const capacityFull = busySlots >= maxJobs;
  const stuck = pending.length > 0 && !capacityFull && wipCount(state) < wipLimit
    && selectNext(state, wipLimit, capacityFull) === undefined;
  if (stuck) {
    lines.push(`⚠ ${pending.length} pending but nothing actionable (dependency cycle or all blocked) → /todos to inspect dependencies`);
  }
  const cycle = detectCycle(state);
  if (cycle) {
    lines.push(`✗ Dependency cycle detected: ${formatCycle(cycle)} → todo({action:"update", id:${cycle[0]}, removeBlockedBy:[…]})`);
  }
  if (extra?.purgedRoots) {
    lines.push(`✗ ${extra.purgedRoots} chains purged (catch-up skips them) → expected after clear, no action needed; create a new task to rerun`);
  }
  if (extra?.retentionOverdue) {
    lines.push(`⚠ ${extra.retentionOverdue} completed/deleted tasks overdue for cleanup → /vt clear to clear history (terminal only)`);
  }
  if (extra?.orphanJobs) {
    lines.push(`⚠ ${extra.orphanJobs} orphan jobs (no bound task in sidecar) → bg_list to inspect, bg_kill({job_id:"…"}) to reclaim`);
  }
  const facts = jobFactsOf(jobs);
  const staleGate = state.tasks.filter((t) => t.status === "in_progress" && passingEvidence(t, facts) !== undefined);
  if (staleGate.length) {
    const id = staleGate[0].id;
    lines.push(`⚠ ${staleGate.length} in_progress tasks have passing evidence but were not completed (e.g. #${id}) → todo({action:"update", id:${id}, status:"completed"})`);
  }
  const noEvidence = state.tasks.filter((t) => t.status === "in_progress" && (t.jobs?.length ?? 0) === 0);
  if (noEvidence.length) {
    const id = noEvidence[0].id;
    lines.push(`⚠ ${noEvidence.length} in_progress tasks have no bound job (e.g. #${id}) → todo({action:"verify", id:${id}}) to re-collect evidence, or start a job`);
  }
  return lines.length ? sanitizeMultiline(lines.join("\n")) : "✓ No issues found";
}
