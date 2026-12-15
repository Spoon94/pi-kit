# vigil-todo

**North star: leave with confidence.** Queue a batch of work overnight, go to sleep, and come back to a board where finished work is finished, stopped work sits where it should, and progress is trustworthy.

`vigil-todo` closes the loop between task planning and background jobs: a job exit refills task state, evidence decides completion, failures back off and retry, and the single next step is delivered back to the model. It replaces `@juicesharp/rpiv-todo` + `pi-bg-run`.

## Quickstart

1. **Remove the old packages first** (hard prerequisite; see [migration.md](migration.md)):
   ```bash
   pi remove @juicesharp/rpiv-todo
   pi remove pi-bg-run
   ```
   With both packages present, pi 1.5.2 prints `Error: Failed to load extension "<path>": Tool "todo" conflicts with <path>` and refuses to start (exit 1). The prefix is misleading — the extension is loaded; the conflict is a startup diagnostic. At the loader level both extensions stay loaded and the first registrant owns the tool, so a half-effective state is possible only where such diagnostics are non-fatal (embedded/SDK use); the `session_start` self-check (F13) guards exactly that. Remove both old packages before installing this one.
2. Install this repository with pi (see the collection [README](../../README.md) for local and git-source forms).
3. Restart pi. `/vigil-todo doctor` should show `✓ No issues found`.

## First run

The extension does not seed tasks; it makes the model reach for the board on its own. Two layers work together, both applied in `before_agent_start` (pi exposes prompt options there):

1. **One user-role message per session.** On the first real user run, the model receives a single hidden instruction: if the request spans 3+ steps, multiple files, or long-running commands, call `todo create` before doing anything else, keep one `in_progress`, complete only with evidence, and use `bg_run({task_id, command})` for long commands. Trivial questions are told to skip task creation. Later user runs in the same session get no repeat, and `messageType:"custom"` (wake) runs never trigger it.
2. **System-prompt onboarding.** A stable base sentence plus a digest of the current WIP and the next actionable task. The digest lives in its own prompt section (`sections["vigil-todo-board"]`), so a changed board replaces it instead of stacking stale summaries.

Modes (`onboardingPrompt`): `live` (default) = base sentence + first-run message + board digest; `once` = base sentence + first-run message, no digest; `off` = nothing. The base sentence can be replaced with `guidance.onboardingPromptText`, following the same configuration priority chain as the rest of the guidance.

## Tools

| Tool | Purpose |
|---|---|
| `todo` | `create` / `update` / `list` / `get` / `delete` / `clear` / `verify` |
| `bg_run` | Start a background job bound to `task_id` (optional only when exactly one `in_progress` task exists). Per-job policy: `retries` (0-20), `reverify` (boolean), `non_retryable_exit_codes` (replaces the global list; `[]` opts out) |
| `bg_list` | List job status and exit codes |
| `bg_kill` | Cancel an entire retry chain (accepts rootId or any id in the chain) |

Use `todo({ action: "clear", ids: [86, 188] })` to remove specific tasks (mutually exclusive with `scope`); add `force:true` to kill the listed active chains first — other tasks' jobs are never touched. A task can be deleted once its jobs are **terminal** (`completed` / `failed` / `killed`). Only jobs that are `running`, in backoff, or pending re-verify block deletion; the rejection names the next step (`bg_kill`, `park`, or `/vt clear settled`). Deleting a task also purges its finished job chains so they never wake anyone later.

`todo` adds only `verify` to its action enum; all other intents use `update` + fields:

```
start    todo({action:"update", id, status:"in_progress"})
finish   todo({action:"update", id, status:"completed"})
accept stale todo({action:"update", id, status:"completed", accept:"stale"})
park     todo({action:"update", id, status:"parked", reason:"…"})
reverify todo({action:"verify", id})
```

## Commands

| Command | Effect |
|---|---|
| `/vigil-todo` or `/vt` | Board + one-line quick help (no need to memorize halt/resume/doctor) |
| `/vigil-todo halt` | Forced halt: stop autonomous progress, kill this session's jobs, park affected tasks, abort the in-flight turn, and freeze model mutation tools until resume |
| `/vigil-todo resume` | Resume after a halt (does not reset turnsUsed) |
| `/vigil-todo doctor` | Conflict / sidecar degraded / halted / purged / overdue / in_progress without a job |
| `/vt clear` | Clear history: default `settled` (completed+deleted); also `clear completed` / `deleted` / `settled`. pending/in_progress/parked are never cleared |
| `/todos` | Every task with exit code + fingerprint drill-down |
| `/bg` | Job list; `/bg k <id>` confirms a two-step chain cancel; `/bg tail <id>` shows the log tail |

## Panel

Rows are ordered **active first**: `head → in_progress/running → pending → done summary → one compact tail row`. A running task is allocated before anything else, so accumulated parked tasks can no longer push it off-screen.

Parked tasks never take rows of their own in the live widget: they are a single `⚠ N parked` segment in the merged tail row (with `+N pending` / `+N in_progress` when those overflow), and a park reason is never repeated across turns. The `（/todos）` suffix is never truncated, keeping the full board reachable at any width; `/todos` lists every parked subject and its full reason.

### Quiet when idle

The widget and footer show **live work** only. A board with no `in_progress`/`pending` tasks, no running or backoff jobs and not halted is idle: the widget unmounts and the status bar clears (it used to keep `vigil ⚠ N parked` forever). Press the collapse key (`ctrl+shift+t` by default) to peek at an idle board's parked/completed summary, and press it again to hide it; on an active board the same key collapses and re-expands the panel. On an active board that also has parked tasks, the footer reads `vigil ✓ done/total · N parked` — a calm count, no warning glyph.

Parked tasks stay durable and resumable: they are still out of WIP, never auto-cleared by `taskRetentionMs`, and listed by `/todos`.

While a job runs, the running row's icon animates through `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`. The widget is registered through pi's factory form, so the component is **not rebuilt** on each frame (this is what avoids the fullscreen flicker that per-second `setWidget` calls used to cause). No interval exists when nothing runs. Set `breathingLight: "off"` for a static `◐`, or tune the frame rate with `breathingMs`.

The status bar shows `vigil ● N jobs` / `vigil ⏸ halted` / `vigil ✓ done/total` (plus `· N parked` on an active board with parked tasks) and clears when idle.

Tab completion: `/vigil-todo` and `/vt` complete `halt`/`resume`/`doctor`/`clear` (`clear ` then completes the three scopes completed/deleted/settled); `/bg` completes `k`/`tail`, then current job ids after a space (cancellable jobs first, max 50); `/todos` has no candidates.

While a job runs, the panel animates two icons on the `breathingMs` beat (default 200 ms): `◐` braille spinner (10 frames) and `✶` six-frame starburst pulse. The retry marker `↻` stays static — a clockwise glyph already reads correctly. The running row keeps `✶ <elapsed>` and `↻ retry N/M` intact even when the subject is long: only the head is truncated. `breathingLight: "off"` restores the static icons and adds no timer.

Collapse shortcut defaults to `ctrl+shift+t`; the one-key halt defaults to `alt+h` (both accept `off`; `/reload` required).

Model-side triggers work at two levels that complement each other. The onboarding layer above covers the general case: any multi-step instruction (3+ steps, multiple files, or a long-running command) is captured with `todo create` before acting, without the user naming a tool. The explicit-intent layer adds emphasis when the user says “run it in the background / I'm going to sleep / batch / long task / run overnight”, so the model creates a todo and starts `bg_run` immediately. Neither layer creates tasks by itself — the model still calls the tool. `/vt halt` is always the brake: it aborts the in-flight turn and freezes model writes until `/vt resume`.

## Configuration

Priority: `~/.config/pi-kit/config.json` → `pi.getSettings().vigilTodo` → `pi.getSettings().bgRun` (legacy keys) → defaults.

| Key | Default |
|---|---|
| `wipLimit` | 1 (the model focuses on one todo at a time) |
| `retries` | 5 (6 total attempts) |
| `retryDelaysMs` | `[0, 30000, 120000, 300000, 600000]` (5 tiers; worst-case cumulative wait ≈17.5 min) |
| `staleReverify` | 1 |
| `maxTurns` | 50 |
| `maxConcurrentJobs` | 10 |
| `completedTtlMs` | 7 days (plus a hard cap of 2000 terminal records to keep the sidecar bounded) |
| `taskRetentionMs` | 7 days (auto-clears `completed`/`deleted` tasks older than this on each turn; `0` disables) |
| `tailLines` / `maxTailBytes` | 20 / 8192 |
| `maxWidgetLines` | 9 (matches pi's 10-row widget cap) |
| `wakeMergeMs` | 250 |
| `notifyRetryMs` | 10min |
| `collapseKey` / `haltKey` | collapse key / one-key halt key (default `alt+h`, `off` disables) |
| `onboardingPrompt` | `live` (default; first-run message + board digest), `once` (message only), `off` (nothing) |
| `breathingLight` | `spin` (default; braille spinner on the running row), `off` (static `◐`, no timer) |
| `breathingMs` | 200 (spinner frame interval, 100–2000 ms) |

Full key contract, validation ranges, hot-reload matrix, and examples: [configuration.md](configuration.md). The onboarding base sentence can be overridden per project with `guidance.onboardingPromptText` (same priority chain).

## Dispatching sub-agents

When wrapping “dispatch + wait for report” in `bg_run`, write it as an idempotent poller: see [dispatching-agents.md](dispatching-agents.md) for the two-step atomic flow, the halt-only-kills-the-watcher gap, and residual risk/recovery.

## Docs

- [configuration.md](configuration.md) — all keys, defaults, hot reload.
- [migration.md](migration.md) — moving from `rpiv-todo` + `pi-bg-run`.
- [dispatching-agents.md](dispatching-agents.md) — sub-agent watcher pattern and boundaries.
- [quality-matrix.md](quality-matrix.md) — eight-aspect design/code/test matrix, coverage and performance baselines.
- [design.md](design.md) — historical design record (superseded by the spec; kept for history).
- [p0-findings.md](p0-findings.md) — historical P0 evidence from the pi 1.5.2 source.
- [optimization-backlog.md](optimization-backlog.md) — historical optimization backlog.

## Development

Repository-level development commands and conventions are in the collection [README](../../README.md).

## Programmatic API

Other extensions can drive vigil-todo without going through the LLM by fetching the process-wide handle:

```ts
const vt = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-kit.vigil-todo.api")] as VigilTodoApi | undefined;
if (vt?.isActive()) {
  const t = await vt.createTask({ subject: "watch worker" }, ctx);
  if (t.ok) await vt.startJob({ taskId: t.data.taskId, command: "until [ -s /tmp/report ]; do sleep 1; done" }, ctx);
}
```

`createTask` / `startJob` / `list` / `killJob` / `todo(params)` all run through the same execution gateway as the LLM tools: `halted`, WIP=1, capacity admission, atomic spawn+bind, evidence rules and `markPurged` apply unchanged. Completion still surfaces as the normal wake (`WAKE_CUSTOM_TYPE` steer message); no callbacks or timers are added. The handle is registered in the extension factory, so an orchestrator loaded before vigil-todo can fetch it inside its own `session_start`. After `session_shutdown` or `/reload` the old handle is disposed (`isActive() === false`, calls return an explicit error). Cross-process scripts cannot reach `globalThis`; use the polling pattern in `dispatching-agents.md` instead.
