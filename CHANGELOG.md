# Changelog

## [0.6.1] - 2026-12-20

Refs Spoon94/skill-vault#37.

### Included since the last published npm version (0.4.0)

- **#31 — `relay-bg` runtime takeover:** long-running commands move to background only after the actual
  synchronous threshold, retaining the same PID instead of restarting non-idempotent work. Short commands
  return immediately even with a generous model timeout, and explicit timeouts remain hard deadlines.
- **#32 — Per-job retry policy:** `bg_run` and `VigilTodoApi.startJob` support `retries`, `reverify`, and
  `non_retryable_exit_codes` (`[]` overrides the global default). Stale workspaces only re-run a configured
  `task.verify.command`, or the original command after explicit `reverify: true`; consuming commands should
  use `{ retries: 0, reverify: false }`. Auto-park now kills sibling active chains, retries retain labels
  and policy, and reverify wake reasons stay accurate.
- **#33 — Quiet parked-task panels:** parked tasks fold into a compact count; idle boards hide the widget
  and footer, while `/todos` and the collapse toggle retain full details. Auto-parks notify once and record
  reverify failures even when the underlying process exits `0`.

See the `[0.5.0]` and `[0.6.0]` sections below for full details and behavior changes.

### Fixed

- **Parked tasks no longer crowd the live widget or the footer.** The panel used to expand parked
  tasks to two rows each (subject + reason) whenever spare rows allowed, repeating stale park reasons
  across unrelated turns, and the status bar kept `vigil ⚠ N parked` forever. Parked tasks are now a
  single `⚠ N parked` segment in the merged tail row (`（/todos）` still shows the full list with every
  reason), and a board with no live work (no `in_progress`/`pending` task, no running or backoff job,
  not halted) unmounts the widget and clears the footer. The collapse key (`ctrl+shift+t`) still
  toggles the panel and also peeks at an idle board. Parked tasks remain durable, out of WIP, never
  auto-cleared, and resumable.
- **Auto-parks are now announced once and wake with the real reason.** A sweep respawn failure
  (`spawn failed`) or a reverify slot failure (`no free slot for reverify`) now emits one
  `vigil-todo: auto-parked #N (reason) → /todos` notice on the transition and records that reason as a
  failed chain result, so the wake says `✗` plus the reason instead of `✓ exit 0` "completed" when the
  last subprocess happened to exit 0. Repeated ticks, halted boards and self-initiated kills stay silent.

## [0.6.0] - 2026-12-14

### Added

- **Per-job retry policy on `bg_run` / `VigilTodoApi.startJob`** (#32): `retries` (0-20, `0` = never retry a
  failure), `reverify` (`true` = a stale workspace may re-run this command, `false` = never,
  omitted = only `task.verify`), and `non_retryable_exit_codes` (terminal exit codes for this chain; it
  **replaces** the global list, `[]` opts out). The values are inherited by that chain's retries and its
  reverify job.
- **`nonRetryableExitCodes` config key** (default `[2, 126, 127]`): deterministic shell errors no longer
  burn the retry budget (and no longer re-run a consuming command five times).

### Fixed

- **Auto-park no longer leaks sibling chains** (#32): an automatic park (terminal exit, exhausted retries,
  respawn failure, reverify slot) now cancels the task's other running/backoff chains after committing
  the park, and never stamps `kill("self")` on the chain that triggered it (that would have swallowed the
  failure wake). A self-requested `bg_kill` while a sibling chain still runs records and keeps the task
  `in_progress`; external kills and unknown exit codes still park.
- **Retry respawns keep their identity (#32) and policy**: `sweepRespawns` passes the original `label`
  (`reverify ` prefixed once for reverify jobs) plus `maxRetries` / `reverify` /
  `nonRetryableExitCodes` on every retry, so the label no longer degrades to a truncated command and
  attempt 2 still enforces the policy; the panel's `↻ retry N/M` denominator now follows the job's own
  `maxRetries` instead of the config default.

### Changed

- **Stale workspaces are safe by default.** A successful job whose fingerprint is `stale` is re-run only
  when `task.verify.command` exists (it runs that command) or the caller passed `reverify (#32): true` (it runs
  the job command). Otherwise the evidence is recorded, the task stays `in_progress`, and the wake offers
  `accept:"stale"` / `todo({action:"verify"})` instead of silently re-executing a possibly consuming
  command. Consuming commands should be started with `{ retries: 0, reverify: false }`.

## [0.5.0] - 2026-12-07

### Changed

- **`relay-bg` now takes over at runtime instead of pre-judging** (#31). It replaces pi's `bash` tool through
  `createBashToolDefinition` and keeps a single spawned process: a command that is still running at
  `relayBg.thresholdSeconds` (default 120) is moved to the background **with the same pid**, so
  non-idempotent commands are never restarted. Fast commands are no longer backgrounded just because the
  model declared a generous `timeout` (`bash({command:"ls", timeout:300})` returns in milliseconds), and an
  explicit `timeout` is a hard deadline again (backgrounded jobs are killed when it expires). Shutdown,
  `/reload`, cwd switch and abort reap sync-phase children, cancel takeover timers, remove spill logs and
  leave no `running` job records behind.

### Deprecated

- `relayBg.defaultTimeoutSeconds` is no longer used (still parsed, so existing configs keep working): the
  threshold already bounds the synchronous wait, and an injected hard kill would collide with the takeover.

- **Test suite no longer writes into the real `/tmp/bg-run`** (#31): under vitest the job store goes to a per-process temp directory (`PI_KIT_RUN_DIR` overrides). The suite used to leak one directory per temporary cwd — 9,766 had accumulated.

## [0.4.0] - 2026-12-06

### Added

- **Programmatic API for vigil-todo** (#27) (`getVigilTodoApi()`, registered as `Symbol.for("pi-kit.vigil-todo.api")`): in-process orchestrators — extensions, watcher scripts, other agents — can now `createTask`, `startJob`, `list`, `killJob`, and call any `todo` action. Every call goes through the same `invokeTool` gateway as the LLM tools (preflight, `halted`, WIP=1, read-only fields), so nothing can be bypassed. A started job's completion wakes the session exactly like a model-started one. The handle is registered in the extension factory, so an orchestrator loaded before vigil-todo still finds it; `/reload` leaves no stale handle. `src/shared/api/registry.ts` is generic and ready for other extensions.
- **`npm run release:check`** (#28): git-aware pre-publish gate — on `main`, clean tree, versions agree and are dated, newer than the last tag, MINOR forced for a new extension or API, every merged PR cited, tarball leaks nothing. Lives outside vitest so shallow clones stay green.
- **`clear` by ids** (#26): `clear({ ids: [86, 188] })` removes only those tasks (history and everything else untouched); `ids` + `force: true` kills their active chains first. `ids` and `scope` are mutually exclusive; unknown ids fail atomically; `deleted` tombstones can be cleared. The model guidance now points to this instead of stalling on "has jobs/evidence".

## [0.3.1] - 2026-12-05

### Added

- **`relay-bg` extension (enabled by default)**: bash calls with a long `timeout` are moved to a background job instead of blocking the agent turn, and the model is woken with the log tail on completion. Reuses the shared background layer; works alongside `vigil-todo` (jobs visible in `bg_list`, bindable) and on its own. Config: `relayBg.enabled`, `relayBg.defaultTimeoutSeconds`, `relayBg.thresholdSeconds`.
- **Shared background layer `src/shared/bg/`**: the job store/monitor extracted from `vigil-todo` so extensions can share one execution engine.

### Fixed

- **`jobs.json` no longer overwritten between extensions**: `vigil-todo` and `relay-bg` each held a private in-memory store over the same file (last-writer-wins). They now share one per-directory store and monitor; exits are dispatched only to the owning extension, and a shutdown no longer dismantles the other's monitors.

### Changed

- **Stale tasks are cleaned up automatically.** `taskRetentionMs` now defaults to **7 days** (was `0` = off).
  `completed`/`deleted` tasks older than this are cleared once per turn (`before_agent_start`), guarded by
  `halted`; only persists when something was actually cleared. `parked`/`pending`/`in_progress` are never
  auto-removed. Set `taskRetentionMs: 0` to opt out.

### Fixed

- **Aborted or cancelled tasks can now be deleted.** `todo delete` used to reject any task with jobs or
  evidence (`has jobs/evidence; use status:"parked" instead of deleting`), even after its job had failed or
  been killed. Deletion is now blocked **only** while a task has jobs that are running, in backoff, or pending
  re-verify (judged from the job sidecar, the authority). The rejection names the next step
  (`bg_kill`, `park`, or `/vt clear settled`), and deleting a task purges its finished job chains so they
  never wake anyone later.

## [0.3.0] - 2026-11-30

### Added

- `vigil-todo` panel animation: the elapsed marker pulses through six starburst frames
  (`✧ ✶ ✷ ✸ ✹ ✺`) on the same `breathingMs` beat as the braille spinner; the retry marker stays
  static (`↻`) because a clockwise glyph already reads correctly.
- 0.2.0 carry-over: three-icon breathing animation (braille spinner, retry rotation, elapsed pulse),
  `breathingLight` (`spin`/`off`) and `breathingMs` settings (shipped after the 0.2.0 cut).

### Fixed

- Long subjects/active forms no longer truncate the running row's `✶ elapsed` and `↻ retry` suffix:
  the suffix is preserved whole and only the head is cut.
- The animation now repaints once when the last running job finishes, so the stopped frame shows the
  final state immediately instead of waiting for an unrelated refresh.

## [0.2.0] - 2026-11-30

### Added

- **Running-row braille spinner** (`feat/breathing-light`, PR #17): the running task's icon animates through `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏` while a job runs. Implemented through pi's widget **factory** form so the component is registered once and never rebuilt — this does not reintroduce the fullscreen flicker fixed in 0.1.0. New keys: `breathingLight` (`spin` default / `off`) and `breathingMs` (default 200, 100–2000). No interval exists when nothing is running, and `dispose()` clears it.

### Changed

- **Active-first panel** (PR #16): rows are ordered `head → in_progress/running → pending → done summary → parked → merged fold/overflow`. Running rows are allocated first and can no longer be squeezed off-screen by accumulated parked tasks.
- **Parked folding is budget-driven**: spare rows expand parked tasks (newest first); the rest collapse into a single row `⚠ N parked · newest #id <reason>`, sharing one row with the overflow hint so the same tasks are never counted twice.
- **`maxWidgetLines` default 12 → 9**: `renderPanel` returns `rows + [""]`, exactly pi's 10-row widget cap, so pi's own `... (widget truncated)` no longer hides content.
- The `（/todos）` suffix is never truncated, so the full board stays reachable at any terminal width.

## [0.1.0] - 2026-11-28

### Added

- `vigil-todo`: task board + background jobs as one closed loop — evidence-based completion, failure backoff/retry, single-next wake delivery, park semantics, halt/resume, selective clear, and Tab completion.
- `vigil-todo` onboarding: a conditional user-role nudge on the first real user run (3+ steps / multiple files / long-running commands → `todo create`, long commands via `bg_run`, trivial questions skipped), a live WIP/next board digest in its own prompt section, and the `onboardingPrompt` setting (`live` / `once` / `off`) with an optional `guidance.onboardingPromptText` override.
- `vigil-todo` UI: the overlay no longer repaints once per second while jobs run. `refreshOverlay` skips `setStatus`/`setWidget` when content is unchanged, the panel quantizes elapsed time (default per minute, configurable via `elapsedGranularityMs`), and idle ticks perform no `ctx.ui` calls — fixing continuous flicker in pi fullscreen mode.
- Multi-extension repo layout: `extensions/<name>.ts` + `src/<name>/` + `tests/<name>/` + `docs/<name>/`.
- Repository guards: module boundaries, retired-mechanism scope, CJK-free source, spec↔test coverage, and config-consumed checks.

### Notes
- Published as `@spoon94/pi-kit`: npm rejects the unscoped name `pi-kit` under its package-name similarity policy (`pdfkit`). The repository and extension name are unchanged.

- Remove `@juicesharp/rpiv-todo` and `pi-bg-run` first: with both packages present, pi 1.5.2 prints `Error: Failed to load extension "<path>": Tool "todo" conflicts with <path>` and refuses to start (exit 1). The prefix is misleading — the extension is loaded; the conflict is a startup diagnostic. At the loader level both extensions stay loaded and the first registrant owns the tool, so a half-effective state is possible only where such diagnostics are non-fatal (embedded/SDK use); the `session_start` self-check (F13) guards exactly that. Uninstall both before installing this package.
