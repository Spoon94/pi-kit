# relay-bg

Auto-backgrounds long `bash` calls instead of blocking the turn, and wakes the model when they finish.

## What it does

`relay-bg` hooks `tool_call` for the `bash` tool and inspects only `timeout`:

| `timeout` | Behaviour |
|---|---|
| missing / invalid | injects `defaultTimeoutSeconds` (default 120) so a simple command can never wait forever |
| `> thresholdSeconds` | **blocks** the call, starts the command through the shared background layer, and returns the job id, log path and a "do not re-run; completion wakes you" note |
| `<= thresholdSeconds` | passes through untouched — simple commands stay synchronous |

Nested tool calls (`parentToolCallId`) and other tools are ignored. With `relayBg.enabled: false` nothing is injected or blocked.

## Why pre-judge instead of taking over at the deadline

Taking over a running `bash` call would mean replacing pi's execution and owning its process/timeout, which is fragile. Judging by the requested `timeout` is O(1), never kills a process, and keeps simple commands exactly as they are.

## Configuration

`~/.config/pi-kit/config.json` → `pi.getSettings().relayBg` → defaults.

| Key | Type | Default | Notes |
|---|---|---|---|
| `relayBg.enabled` | boolean | `true` | `false` disables injection and blocking |
| `relayBg.defaultTimeoutSeconds` | int 30..86400 | `120` | injected when `timeout` is missing/invalid |
| `relayBg.thresholdSeconds` | int 30..86400 | `120` | values above this are moved to the background |

## Background jobs and wake-ups

Jobs are spawned and tracked through `src/shared/bg/` (the same store vigil-todo uses at `/tmp/bg-run/<hash(cwd)>/jobs.json`), so a running relay job is visible to `bg_list` and can be bound by vigil-todo's `bg_run`/task board when that extension is also loaded. relay-bg works on its own too: exit detection is event-driven (`close`), and completion sends a `steer` message with the log tail.

`session_shutdown` cancels relay-owned jobs and hard-kills their process groups, then releases every monitor handle; no orphaned relay process survives the session.
