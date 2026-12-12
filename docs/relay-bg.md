# relay-bg

Moves a `bash` command that runs too long to the background **without restarting it**, and wakes the model when it finishes.

## What it does

`relay-bg` replaces pi's built-in `bash` tool through pi's public extension API
(`createBashToolDefinition` + custom `BashOperations`). Every call starts once in the shell, and until it
finishes the tool behaves exactly like pi's native `bash` (same schema, renderers, streaming, truncation,
`PI_*` env, structured output).

The only difference is what happens at the threshold:

| Situation | Behaviour |
|---|---|
| `relayBg.enabled: false`, a nested call, or an explicit `timeout <= thresholdSeconds` | Native path — 100% pi's own bash, no takeover |
| Otherwise (no timeout, or `timeout > thresholdSeconds`), command finishes within `thresholdSeconds` | Sync return as usual; nothing is backgrounded, no `jobs.json` entry, no log file |
| Same path, still running at `thresholdSeconds` | The **live process** (same pid) is handed to the shared background job layer and the tool returns a normal, non-error result with the job id, pid, log path and "do not re-run" guidance. Completion wakes the model with the log tail. |
| Backgrounded and an explicit `timeout` was given | The leftover deadline is honoured: the job is killed at `timeout` seconds and the wake reports `✗ killed` |

So `bash({ command: "ls", timeout: 300 })` returns in milliseconds — it is never backgrounded just because
the model declared a generous timeout. A long-running command is moved at 120s instead of being killed.

## Interaction matrix

| `timeout` | Actual runtime | Result |
|---|---|---|
| `30` (≤ threshold) | 10s | native sync return |
| `30` (≤ threshold) | 60s | **pi kills it at 30s** with the standard timeout error (explicit short deadlines are respected) |
| `300` (> threshold) | 13ms | takeover path, sync return, no files |
| `300` (> threshold) | 200s | backgrounded at 120s (same pid), finishes at 200s → wake with log tail |
| `300` (> threshold) | 500s | backgrounded at 120s, hard-killed at 300s → wake `✗ killed` |
| omitted | 13ms | sync return, no files |
| omitted | 200s | backgrounded at 120s, runs to completion (or session shutdown) → wake |

## Why runtime takeover instead of pre-judging

The earlier version guessed from the declared `timeout` and blocked the call up front. That punished fast
commands (`ls` with `timeout: 300` was backgrounded for no reason) and could not tell a 200ms command from a
10-minute one. Waiting for the real runtime is the only honest signal; taking over the live process keeps
one pid, so non-idempotent commands (`npm publish`, migrations, `>>` appends) are never re-run. Re-spawning at
the threshold would corrupt them, and `tool_call`-based interception either cannot see elapsed time or
replaces the whole native UX.

## Configuration

`~/.config/pi-kit/config.json` → `pi.getSettings().relayBg` → defaults.

| Key | Type | Default | Notes |
|---|---|---|---|
| `relayBg.enabled` | boolean | `true` | `false` disables the takeover entirely (pure pi bash) |
| `relayBg.thresholdSeconds` | int 30..86400 | `120` | wall-clock sync time before the live process is backgrounded |
| `relayBg.defaultTimeoutSeconds` | int 30..86400 | `120` | **deprecated**: still parsed so existing config files stay valid, but no timeout is injected any more (`thresholdSeconds` already bounds the synchronous wait, and injecting a hard kill would collide with it) |

## Background jobs and wake-ups

Takeover registers the live child in the shared job layer (`src/shared/bg/`), so the job appears in
`bg_list` immediately (labelled `(unbound)` when `vigil-todo` is loaded) and can be bound by a task. It never
creates a task on its own. Exit detection is event-driven; completion sends a `steer` message with the last
lines of the log. `bg_kill` or `session_shutdown` kills the process group.

Cleanup guarantees: `session_shutdown` / `/reload` / cwd switch / abort (`Esc`, `halt`) kill any
still-running sync-phase child, cancel its takeover timer, remove temporary spill logs, and leave no
`status: "running"` record behind. A backgrounded job killed by shutdown is persisted as `killed`.

## Caveats

- **Another extension also overriding `bash`**: pi resolves duplicate tool registrations last-wins. If you
  load a remote-execution extension (SSH bash, containers) that overrides `bash`, the last one loaded wins.
- **Daemonizing commands**: a backgrounded command that leaves a grandchild holding the stdout pipe keeps the
  job "running" until the pipe closes or the session shuts down — identical to pi's native bash behaviour.
