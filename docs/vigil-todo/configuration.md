# vigil-todo configuration

## Priority chain

```
~/.config/pi-kit/config.json          (highest)
  → pi.getSettings().vigilTodo
  → pi.getSettings().bgRun            (legacy keys)
  → DEFAULTS                           (lowest)
```

Each key is resolved independently: if the key appears at the highest layer with a valid value, that value wins. Invalid values (wrong type, below minimum, above maximum) **fall back to the default per key**, without affecting other keys and without throwing. A missing or corrupt file simply means that layer has no configuration.

## Contract

- **Types and ranges**: every key declares a type and minimum (see table); `CONFIG_KEYS` is the single source of metadata and `default` references `DEFAULTS`, so docs, validation, and defaults cannot drift.
- **Hot-reload matrix**: all keys apply immediately except `collapseKey` and `haltKey` (each key decision reads the mtime cache); the two shortcuts are registered once, so they require `/reload`.
- **Failure direction**: a configuration problem never crashes or disables the extension; the worst case is that a key falls back to its default.

## All keys

| Key | Type | Min | Max | Default | When it applies |
|---|---|---|---|---|---|
| `wipLimit` | int | 1 | 100 | 1 | Immediate (every WIP decision) |
| `retries` | int | 0 | 20 | 5 | Immediate (next retry decision; total attempts = 1 + retries = 6) |
| `retryDelaysMs` | int[] | 0 (per item) | 3600000 (per item) | `[0, 30000, 120000, 300000, 600000]` | Immediate (next backoff schedule; five tiers) |
| `staleReverify` | int | 0 | 10 | 1 | Immediate (next stale decision) |
| `nonRetryableExitCodes` | int[] | 1 (per item) | 255 (per item) | `[2, 126, 127]` | Immediate (next failure decision); per-job `non_retryable_exit_codes` replaces it, `[]` opts out |
| `maxTurns` | int | 1 | 10000 | 50 | Immediate (first-line gate in `tryDeliver`) |
| `maxConcurrentJobs` | int | 1 | 200 | 10 | Immediate (next spawn admission) |
| `completedTtlMs` | int | 1 | 31536000000 (365 days) | 604800000 (7 days) | Immediate (next GC) |
| `taskRetentionMs` | int | 0 | 31536000000 (365 days) | **604800000 (7 days)** | Immediate (next sweep / next turn) |
| `tailLines` | int | 1 | 500 | 20 | Immediate (next tail read) |
| `maxTailBytes` | int | 1 | 1048576 (1MB) | 8192 | Immediate (next tail read) |
| `maxWidgetLines` | int | 3 | 200 | 9 | Immediate (next render; >9 is truncated by pi's 10-line widget cap) |
| `collapseKey` | string | — | — | `ctrl+shift+t` / `off` | **`/reload` required** (shortcut is registered once) |
| `haltKey` | string | — | — | `alt+h` / `off` | **`/reload` required** (one-key forced halt) |
| `notifyRetryMs` | int | 1 | 86400000 (24h) | 600000 (10 min) | Immediate (next catch-up scan) |
| `wakeMergeMs` | int | 0 | 60000 (1 min) | 250 | Immediate (next wake merge window) |
| `elapsedGranularityMs` | int | 1000 | 3600000 (1 h) | 60000 (1 min) | Immediate (next panel render) |
| `breathingLight` | string | — | — | `spin` / `off` | Immediate (next panel registration) |
| `breathingMs` | int | 100 | 2000 | 200 | Immediate (next spinner interval) |
| `onboardingPrompt` | string | — | — | `live` / `once` / `off` | Immediate (next `before_agent_start`) |

`onboardingPrompt` controls the model-facing onboarding text injected through `before_agent_start`: `live` (default) adds a light board digest (current WIP plus the next actionable task) to the base sentence, `once` injects only the base sentence, and `off` injects nothing. An unknown value falls back to `live`. The base sentence can be replaced with `guidance.onboardingPromptText` (same priority chain as the rest of guidance).

`breathingLight: "spin"` (default) animates the running row icons while a job is running: `◐` braille spinner (10 frames) and `✶` six-frame starburst pulse on the same `breathingMs` beat; `↻` stays static; `off` keeps the static `◐` and adds no timer. `breathingMs` sets the frame interval (100..2000 ms, default 200).

`elapsedGranularityMs` controls how the live panel quantizes elapsed time: `60000` (default) renders `<1m` / `5m` / `1h 5m`, `1000` restores second-level `5m43s`. Coarser values mean the panel text (and therefore the TUI widget) changes less often; the wake message keeps its exact `3m12s` formatting regardless.

Values outside min/max **fall back to the default per key** without affecting other keys; the maxima prevent settings such as `maxTailBytes` from causing TB-scale buffers or disk reads.

`jobs.json` also has a non-configurable hard cap of **2000 terminal records** (≈1.4 MB): in addition to the TTL, sweep GC reclaims only complete chains that are “finalized + projected + acked/self”. Running, backoff, unprojected, and unacked records are never removed by the cap.

## Tool guidance overrides (§19.2)

The configuration layers (file / `settings.vigilTodo` / `settings.bgRun`) may contain:

```json
{
  "guidance": {
    "snippets": {
      "todo": "one-line todo summary",
      "bg_run": "one-line bg_run summary",
      "bg_list": "one-line bg_list summary",
      "bg_kill": "one-line bg_kill summary"
    },
    "promptSnippet": "global fallback snippet (optional)",
    "promptGuidelines": ["point 1", "point 2"]
  }
}
```

`snippets.<tool>` overrides per tool (the four should differ; the Available tools section shows one line per tool); `promptSnippet` is kept for backward compatibility and acts as the fallback for tools without a per-tool override. The priority chain is the same as the main configuration (file > settings.vigilTodo > legacy.bgRun > defaults), with per-key fallback for both global and per-tool values. `promptGuidelines` is shared (pi's buildRules deduplicates, so it does not grow 4×). Tools are registered or re-registered with the effective values at `session_start`: a guidance change takes effect on the **next session_start (or `/reload`)**; no pi restart is needed. The default guidance covers bg_run-vs-bash choice, WIP=1, park reason, evidence-based completion, clear scope, and acting immediately after a wake.

## Per-job retry policy (`bg_run` / `startJob`)

Three optional, orthogonal parameters override the config for one chain (they are inherited by that
chain's retries and its reverify job):

| Parameter | Type | Effect |
|---|---|---|
| `retries` | int 0..20 | Retry budget for this chain. `0` = a non-zero exit parks immediately (one-shot commands). |
| `reverify` | boolean | `true` = a stale workspace may re-run **this command** (declare it idempotent); `false` = never auto-reverify, even with `task.verify`; omitted = only `task.verify.command` is re-run. |
| `non_retryable_exit_codes` | int[] 1..255, ≤64, deduplicated | Exit codes that are terminal for this chain (parks immediately with `terminal exit N`). **Replaces** `nonRetryableExitCodes`; `[]` opts out of the global list. |

### Stale workspaces are safe by default

If a job succeeds but the workspace changed during its run (`fp:stale`), vigil-todo no longer re-runs
`job.command` unless you asked for it:

| `reverify` | `task.verify` | Behaviour |
|---|---|---|
| omitted | set | re-runs `task.verify.command` |
| omitted | not set | records the stale evidence and **does not re-run anything**; the wake offers `accept:"stale"` or `todo verify` |
| `true` | either | re-runs `task.verify.command`, else `job.command` |
| `false` | either | records the evidence, never reverifies |

Consuming commands (`hao wait`, deploy scripts, anything that can only run once) should be started with
`{ retries: 0, reverify: false }`; see `docs/vigil-todo/dispatching-agents.md`.

`nonRetryableExitCodes` defaults to `[2, 126, 127]` (shell misuse, not executable, command not found).
Some tools use exit 2 for ordinary errors; override globally with `[]` or per job.

## Why `taskRetentionMs` defaults to 7 days

Automatically deleting tasks is **irreversible data loss**, so the scope is deliberately narrow: only
`completed` and `deleted` tasks whose `statusSince` is older than `now - taskRetentionMs` are cleared,
using the same path as manual `clear` (including the sidecar `purged` marker). `parked` is a human
decision hand-off and is **never** auto-cleared; `pending` / `in_progress` are never touched either.
Tasks whose jobs are still running, in backoff, or awaiting a reverify are skipped even if expired.

Set `taskRetentionMs: 0` to disable automatic cleanup entirely. Expiry is checked on every tick, at
`session_start`, and once per new turn (`before_agent_start`), so a long-idle session without
background jobs still clears stale terminal tasks.


## Example

```json
{
  "wipLimit": 1,
  "retries": 2,
  "maxTurns": 30,
  "taskRetentionMs": 604800000,
  "collapseKey": "off",
  "haltKey": "alt+h"
}
```

`collapseKey: "off"` disables the collapse shortcut; `haltKey: "off"` likewise disables the one-key halt (both need `/reload`).
