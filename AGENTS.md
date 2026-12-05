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
  - **Cross-process is out of scope**: the shared store is per-process. Two `pi` processes on the same `cwd` share `/tmp/bg-run/<hash(cwd)>/jobs.json` and overwrite each other; run concurrent agents in separate worktrees.
- Expose programmatic handles at **factory time** via `src/shared/api/registry.ts` under `Symbol.for("pi-kit.<ext>.api")` with token-checked unregister and shutdown disposal. Every API method **must** run through the same execution gateway (`invokeTool`: `preflight` + `halted` + `ToolDef.execute` + flush) as LLM tools — calling `deps` or the reducer directly is a backdoor and will be rejected.

## 4. Versioning & releases

- **SemVer**:
  - **MAJOR (`x.0.0`)**: breaking snapshot/sidecar layout, removing a tool/command/config key, or breaking a programmatic API (`version` bump).
  - **MINOR (`0.x.0`)**: new extension, new public tool/action/parameter (e.g. `clear ids`), or new programmatic API.
  - **PATCH (`0.0.x`)**: bug fixes, performance work, default tuning (e.g. `taskRetentionMs` 0 → 7d), docs/tests.
- **CHANGELOG**: Keep a Changelog format (`## [x.y.z] - YYYY-MM-DD` or `Unreleased`) with `Added` / `Changed` / `Fixed` / `Notes`, covering **every PR merged since the previous version**.
- **Bump timing**: bump `package.json` and `package-lock.json` together on the release commit; replace `Unreleased` with `YYYY-MM-DD` right before merge/tag.
- **Pre-`npm publish` check**: `npm run release:check` (`scripts/release-check.mjs`, git-aware and therefore outside vitest): on `main`, clean tree, `package.json` / `package-lock.json` / top `CHANGELOG.md` agree and are dated, version is **newer than the last `v*` tag**, a new extension or programmatic API forces at least a MINOR bump, every PR merged since that tag is cited in the current changelog section, and `npm pack --dry-run` leaks nothing (no `docs/**/design`, `node_modules`, probes). Then a real `pi -ne -e ./extensions/vigil-todo.ts` smoke pass. Tag the released commit `vX.Y.Z` so the next check has a baseline.

## 5. Documentation rules

- **User-facing docs** (`README.md`, `docs/<name>/*.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `AGENTS.md`) are English; `README.zh-CN.md` mirrors `README.md` in Chinese and must stay in sync on extensions and headline features.
- **Design archive** (`docs/<name>/design/`) is excluded from npm (`!docs/**/design`) and may keep its original language.
- **Specs & self-checks**: new capabilities append the next sequential `## N.` section in the spec with an acceptance table (`### N.3`) and a matching non-self-referencing check in `tests/selfcheck/spec-coverage.test.ts`.

## 6. Before you commit

1. **`npm run verify` exits 0** — `test` + `typecheck` + `coverage:check` (gates: 95% lines / 90% branches / 95% functions, `tests/selfcheck/coverage-gate.test.ts`). A red verify is not a commit.
2. **Release surface in sync** (`tests/selfcheck/release-surface.test.ts`): `package.json`, `package-lock.json` and the top `CHANGELOG.md` entry agree; `README.md` and `README.zh-CN.md` mention every extension in `pi.extensions`; `docs/<name>/README.md` and `configuration.md` match `DEFAULTS` / `CONFIG_KEYS`.
3. **Clean tree.** `node_modules` is a dev symlink; it is ignored with and without the trailing slash, so a `??` is fine, a `M` is not.
4. **Branch and PR.** No direct commits to `main`, no force-push. Repo rulesets block both; the PR template lists what a reviewer expects.

## 7. Verifying a change (yours or someone else's)

Run on a **detached worktree of the exact SHA** (`git worktree add --detach /tmp/verify-<sha> <sha>`), never on a checkout someone else is editing and never with absolute-path imports that resolve into their working tree — both produce false verdicts.

1. `git ls-remote origin refs/heads/<branch>` matches the SHA under review.
2. `git diff --stat main..<sha>` has no unrelated files and no symlinks.
3. `npm run verify` passes **in that worktree**.
4. **Changed branches actually ran.** "Tests pass" does not mean a new `if` executed; look at the uncovered lines for the diff.
5. **Mutation test the important conditions.** Break one on purpose; the new tests must go red; restore. A test that stays green when the code is broken is a false green.
6. **Audit the test diff.** No loosened assertions, no self-referencing corpus (a spec-coverage test excludes its own file), no hand-written literal standing in for the real handle.
7. **Try the non-obvious order.** The defects that survived a green suite were all in the order nobody tried: the orchestrator loaded *before* the extension, a board that *already* had tasks, a job *already* on disk, a foreign `-e` extension.

A claim in a report counts when it is machine-checkable — a remote SHA, an exit code, a test name that was red before the fix. Prose is not evidence.
