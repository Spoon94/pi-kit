# AGENTS.md — operating manual for pi-kit

Working rules for every agent (and human) changing this repository. Where a rule is enforced by a test, the test is the source of truth and is named here; this file explains the invariants and intent. Human PR etiquette lives in `CONTRIBUTING.md`; extension scaffolding lives in `docs/adding-an-extension.md`.

## 1. Repository shape

One package, N independent pi extensions:
- `extensions/<name>.ts` — thin pi entry point (registered in `package.json` `pi.extensions`)
- `src/<name>/` — private implementation
- `tests/<name>/` — extension tests (`perf/` serialized via `fileParallelism: false`)
- `docs/<name>/` — user-facing docs; internal specs/plans live under `docs/<name>/design/`
- `src/shared/` — cross-extension code (`shared/bg/`, `shared/api/`). **Never extract to `src/shared/` for a single consumer** — wait for the second real extension.

## 2. Coding conventions

- **English-only in code, tests, and user-facing docs** (`tests/arch/language.test.ts` rejects CJK in `src/`, `extensions/`, `tests/`). Exceptions: `README.zh-CN.md` (mirrored Chinese README) and the historical archive under `docs/<name>/design/`.
- **Strict module boundaries** (`tests/arch/boundaries.test.ts`, `tests/arch/scope.test.ts`):
  - `src/vigil-todo/board/` is a pure state machine: **zero** `@earendil-works/*` or `extensions/` imports, zero I/O, zero timers or process signals.
  - `src/shared/bg/` is board-agnostic: **zero** `@earendil-works/*`, `board/`, `bind/`, `wake/`, `ui/`, or `tool/` imports.
  - `src/vigil-todo/ui/` is read-only: **never** calls `.commit()`, `.put()`, `.save()`, or `appendEntry()`.
  - Retired mechanisms (`defer`, `adopt`, `heartbeat`, `claims`, `adoptedAway`) are permanently banned in `src/` and `extensions/`.
- **In-band error handling (never throw for domain errors)**: tools return `{ isError: true, content: [{ type: "text", text: "Error: …" }], details: { error } }`. Every rejection or warning has three parts: **what failed + why/current state + `→` an executable next step** (concrete tool call, command, or config action). A message that only says "not allowed" is a bug.
- **Read-only task fields**: `READONLY_FIELDS` (`jobs`, `evidence`, `lastFailure`, `inProgressSince`, `statusSince`, `verifyChanged`, `halted`, `haltedAt`) are written only by the extension; caller writes must be rejected.
- **Configuration contract**: every key lives in `CONFIG_KEYS` (single metadata + min/max source referencing `DEFAULTS`), hot-reloads immediately unless `reload: true`, falls back per-key on invalid values without throwing, and **must be consumed in production code** (`tests/selfcheck/config-consumed.test.ts`).
- **Test craft**:
  - Test observable behavior, not private internals.
  - Assertion strength is contractual: never weaken `toBe`/`toEqual`/`toContain` to `toBeDefined`/`not.toThrow`, and never delete or skip cases to turn a suite green.
  - Every repo guard (`tests/arch/`, `tests/selfcheck/`) must include an **injected negative probe** proving the guard actually fails on a violation.
  - Spec-coverage tests (`tests/selfcheck/spec-coverage.test.ts`) must exclude their own file from the scanned corpus.

## 3. Design invariants

The enduring rules distilled from the vigil-todo design (R1–R21; R8/R13/R17 retired):

- **Single source of truth**: runtime decisions read durable state — `jobs.json` sidecar for jobs and branch `customEntry` snapshots for tasks — never evictable display caches or the evidence ring.
- **WIP = 1 & focus**: at most `wipLimit` (default 1) `in_progress` task. `parked` requires a non-empty `reason`, synchronously cancels its chain, and **does not occupy WIP**. Yielding (`in_progress → pending`) is forbidden while a job is running or in backoff.
- **Evidence-gated completion**: tasks with bound jobs or `verify` cannot complete without fresh, known-exit passing evidence (`evidence.at >= inProgressSince` / `job.startedAt`); unresolved failures block completion; `fp:"stale"` triggers bounded automatic reverify or requires explicit logged `accept:"stale"`; editing `verify.command` records evidence and disables auto-complete.
- **Dependencies & cycles**: `blockedBy` requires all dependencies to be `completed` or `deleted`; adding edges runs DFS cycle detection and rejects cycles.
- **Four-layer human brake (`halt`)**: human-only (`/vt halt`, `alt+h`); `halted` is read-only so models cannot resume. When halted, **all** autonomous entry points short-circuit (`tryDeliver`, `sweepRespawns`, `catchUpScan`, `agent_before_settle`, `applyRetention`) and model write tools freeze. Distinct from pi's `Esc`/`abort()` (which only stops the active turn).
- **Deletion, cleanup, and retention**:
  - `delete` (and `update(status:"deleted")`) shares one guard (`checkDeletable`): allowed once bound jobs are terminal (`completed`/`failed`/`killed`, no running/backoff/undecided `pendingReverify`), leaves an auditable tombstone, and marks finished chains `purged`.
  - `clear` defaults to `settled` (`completed` + `deleted`, skipping active jobs); `scope:"all"` requires `force:true` and zero active jobs; `ids` is mutually exclusive with `scope` and with `force:true` kills only the named tasks' active chains first.
  - `taskRetentionMs` defaults to 7 days (`0` disables) for `completed`/`deleted` only. **`parked` is never auto-cleared.**
- **Multi-extension & programmatic API (zero backdoors)**:
  - Check tool conflicts via `pi.getAllTools()` at startup (`detectToolConflict`); when `sourceInfo.source === "cli"`, disambiguate using `sourceInfo.path` so foreign `-e` extensions are still caught.
  - Share per-directory job state via `src/shared/bg/service.ts` on `globalThis[Symbol.for("pi-kit.shared-bg.entries")]` (pi loads extensions with `jiti moduleCache:false`; never "simplify" to a module `Map`). On shutdown, call `releaseOwner` — never tear down another owner's watches.
  - Expose programmatic handles at **factory time** via `src/shared/api/registry.ts` under `Symbol.for("pi-kit.<ext>.api")` with token-checked unregister and shutdown disposal. Every API method **must** run through the same execution gateway (`invokeTool`: `preflight` + `halted` + `ToolDef.execute` + flush) as LLM tools — calling `deps` or the reducer directly is a backdoor and will be rejected.

## 4. Versioning & releases

- **SemVer**:
  - **MAJOR (`x.0.0`)**: breaking snapshot/sidecar layout, removing a tool/command/config key, or breaking a programmatic API (`version` bump).
  - **MINOR (`0.x.0`)**: new extension, new public tool/action/parameter (e.g. `clear ids`), or new programmatic API.
  - **PATCH (`0.0.x`)**: bug fixes, performance work, default tuning (e.g. `taskRetentionMs` 0 → 7d), docs/tests.
- **CHANGELOG**: Keep a Changelog format (`## [x.y.z] - YYYY-MM-DD` or `Unreleased`) with `Added` / `Changed` / `Fixed` / `Notes`, covering **every PR merged since the previous version**.
- **Bump timing**: bump `package.json` and `package-lock.json` together on the release commit; replace `Unreleased` with `YYYY-MM-DD` right before merge/tag.
- **Pre-`npm publish` check**: `npm run verify` green, `package.json` === `package-lock.json` === dated top `CHANGELOG.md` entry, `npm pack --dry-run` verified (no `docs/**/design`, no `node_modules`, no scratch files), clean `git status`, real `pi -ne -e ./extensions/vigil-todo.ts` smoke pass.

## 5. Documentation rules

- **User-facing docs** (`README.md`, `docs/<name>/*.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `AGENTS.md`) are English; `README.zh-CN.md` mirrors `README.md` in Chinese and must stay in sync on extensions and headline features.
- **Design archive** (`docs/<name>/design/`) is excluded from npm (`!docs/**/design`) and may keep its original language.
- **Specs & self-checks**: new capabilities append the next sequential `## N.` section in the spec with an acceptance table (`### N.3`) and a matching non-self-referencing check in `tests/selfcheck/spec-coverage.test.ts`.

## 6. Before you claim "done" (delivery gate)

1. **`npm run verify` exits 0** (`test` + `typecheck` + `coverage:check` — 95% lines / 90% branches / 95% functions, `tests/selfcheck/coverage-gate.test.ts`). Never commit red.
2. **Release surface in sync** (`tests/selfcheck/release-surface.test.ts`): `package.json`, `package-lock.json`, `CHANGELOG.md` (covering every merged PR), `README.md` + `README.zh-CN.md`, and `docs/<name>/{README,configuration}.md` defaults match `DEFAULTS`/`CONFIG_KEYS`.
3. **Clean tree & verified push**: never commit `node_modules` (dev symlink; ignored with and without trailing slash in `.gitignore`). Run `git status` and `git ls-remote origin refs/heads/<branch>` — **"pushed" is a claim; verify the remote SHA matches what you report.**
4. **Never force-push, never push to `main`, never merge your own PR.** Work on a branch; a human merges.

## 7. Reviewing someone else's work (G2 checklist)

Run inside a **detached worktree of the reported SHA** (`git worktree add --detach /tmp/verify-<sha> <sha>`), never on the author's checkout and never with absolute-path imports that resolve into their working tree.

1. `git ls-remote origin refs/heads/<branch>` equals the reported SHA.
2. `git diff --stat main..<sha>` contains no unrelated files or symlinks.
3. `npm run verify` passes locally inside the detached worktree.
4. **Changed-branch coverage**: inspect `Uncovered Line #s` — every new/changed branch in the diff actually executed.
5. **Mutation test**: intentionally break the 1–2 most critical new conditions, confirm new tests turn red, then restore.
6. **Test diff audit** (`git diff -- tests/`): no weakened assertions, no self-referencing corpus, no literal fakes standing in for real handles.
7. **Boundary & load-order check**: test the non-obvious order (orchestrator loaded *before* extension, non-empty restored board, pre-existing jobs on disk, foreign `-e` conflict).

## 8. Unattended orchestration & roles

- **One agent, one worktree**: separate `pi` processes on the same `cwd` share `/tmp/bg-run/<hash(cwd)>/jobs.json` and overwrite each other (the in-process singleton cannot help across processes).
- **Completion is an atomic file, not prose**: write `<path>.tmp` then `mv` to `<path>`; treat `hao done` / sentinels as fast-path hints, never the sole source of truth (`--mode file`).
- **Separate dispatch from watch**: never mix one-shot dispatch and polling in one retryable command.
- **Never retry deterministic failures**: disable outer retries (`retries: 0` or a non-retrying watcher) for compile/test/dispatch pipelines; lock scripts with `flock` / PID-checked lock; cap rework at 2–3 rounds with hard per-dispatch timeouts and escalate repeated identical failures to a human.

| Role | Owns | Does not |
|---|---|---|
| `architect` | G1 design + acceptance criteria, G3 final verdict | implement, poll/wait |
| `tech lead` | decompose, dispatch, run G2 checklist on detached worktree | skip G2 because tests are green |
| `developer` | implement, verify locally, push, report machine-checkable evidence | open/merge final PRs, claim "pushed" without `ls-remote` |

A report is trusted only on **machine-checkable evidence** (remote SHA, `verify` exit code, red-before/green-after test output). Prose is not evidence.
