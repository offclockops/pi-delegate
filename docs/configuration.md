# Configuration

Everything you can change about a dispatch, and the edges of what the mode hook covers, for
someone who has pi-delegate running and has hit something they want to adjust.

## Pinning a provider and a model

If you want to pin a different model long-term (for example, a cheap local model dedicated to
dispatches while interactive pi uses something else), write
`~/.claude/pi-delegate/config.json`:

```json
{
  "provider": "ollama",
  "model": "qwen3:8b",
  "timeout_s": 1500,
  "thinking": "off",
  "tools": "read,write,edit",
  "no_context_files": true,
  "drafter_patterns": ["-draft", "_assistant", "-assistant"]
}
```

Every field is optional. Resolution order is **`pi_dispatch` call arguments → this file → pi's
own defaults**.

Each `pi_dispatch` reads this file and `~/.pi/agent/settings.json` again, so a change applies
to the next dispatch of a running Claude Code session, with no restart. Two settings are
exceptions: `intercom` is read once, when the server starts, and `arena_refresh` is read by the
SessionStart hook. A dispatch that resumes a session (`resume_session_id`) also uses the current
file, so a conversation moves to a model that the file now names. A pi process that is already
running keeps the model it started with.

If the file exists but does not parse, for example while it is being written, a dispatch of the
MCP server uses the last version that this server read and parsed, or the defaults if there is
none. The dispatch reply then starts with a `Note:` line that says so. `bin/pi-dispatch` reads
the file once per run, so it gets the defaults.

## Overriding one dispatch

To override one of the measured defaults for a single dispatch, specify it directly in the
`pi_dispatch` call (`thinking`, `tools`, `no_context_files`, `append_system_prompt`, `provider`,
`model`, `timeout_s`).

`--mode rpc` and `--session-id` are structural and not overridable; `--no-session` is
**deliberately never passed** (omitting it is what makes the session land on disk, which is what
gives `pi_transcript` something to read).

## Skills, extensions and the child environment

These keys go in the same `config.json`. They apply to every dispatch.

| Key | Default | Effect |
|---|---|---|
| `no_skills` | `true` | Passes `--no-skills`, so pi does not load the user's skills into a dispatch. Set `false` to let pi discover them. |
| `no_extensions` | `true` | Passes `--no-extensions`, so pi does not discover extensions. Set `false` to let pi discover them. |
| `extensions` | `[]` | Paths of extension files. Each one becomes `--extension <path>`, in order. They load even while `no_extensions` is `true`. Use absolute paths: pi resolves a relative one against the working directory of the dispatch. |
| `env_passthrough` | `[]` | Names of environment variables the child may inherit. See below. |

```json
{
  "extensions": ["/opt/ext/guard.ts"],
  "env_passthrough": ["SOME_PROVIDER_KEY"]
}
```

The pi child process does **not** inherit the whole environment of the host process. It gets a
fixed base set: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, every `LC_*`,
`TERM`, `COLORTERM`, `TMPDIR`, `TZ`, the `XDG_*` base-directory names, and on Windows the usual
system names (`Path`, `PATHEXT`, `SystemRoot`, `USERPROFILE`, `APPDATA`, `TEMP`, and so on).
Anything else stays out, including session tokens of the host. If pi reads a provider key from
the environment, list its name in `env_passthrough`, or the child will not see it.

## Coordinating independent pi sessions

`pi_intercom` makes this Claude session a peer on [pi-intercom](https://github.com/nicobailon/pi-intercom)'s
local broker, the one your pi windows already use. It is off until the config names the pi package
set and the pi agent directory:

```json
{
  "intercom": {
    "modules": "/path/to/pi/npm/node_modules",
    "agent_dir": "/path/to/pi/agent",
    "name": "claude-coord",
    "ack_timeout_s": 60
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `modules` | — | A `node_modules` that holds `pi-intercom` and `tsx`. The plugin loads pi-intercom's own client from it, so it speaks the same protocol as the installed release. |
| `agent_dir` | — | The pi agent directory (`PI_CODING_AGENT_DIR`); it picks the broker. |
| `name` | `claude-` + 8 characters of a per-session key | Starting name. A [saved session name](../README.md#intercom-names-and-receipts) takes precedence. Use the name from `list` in handoffs. |
| `ack_timeout_s` | `60` | After a `send`, a notification arrives if the target sends nothing back in this time. A send can override it with `expect_reply_s`; `0` turns it off. |

The MCP server holds the connection for the whole Claude session and reconnects if the broker goes
away. Every inbound message reaches the session through the same notification channel as a finished
dispatch, so it needs the monitor, which runs in interactive sessions only. Whether an idle pi window
wakes on a message is pi-intercom's `inboundTrigger` setting on the pi side.

Claude Code cuts a notification at 500 characters per line and at 3,000 per batch (measured on
2.1.353). A message above either limit, or one with attachments, therefore arrives as a preview
that names its id. `pi_intercom` with `action: "read"` and that `id` returns the whole message with
its attachments. Without `id` it lists the held messages, newest first: use that when a burst of
messages was cut as one batch. The server holds the last 100 messages in memory, so
`/reload-plugins` drops them.

`pi_intercom` with `action: "pool"` moves this session into a pi-intercom pool (routing scope):
the session then sees and messages only sessions in the same pool. Give `name`, or omit it for a
generated `pool-xxxx`; `default` leaves the pool. The result carries the `/intercom-pool <pool>`
line to run in each pi window. Switches run one at a time and wait for a connect in flight. A
switch drops pending reply deadlines and reports how many: a reply to a message sent before the
switch goes to the old pool, where the broker holds it. A session can also start in a pool: launch Claude with
`PI_INTERCOM_SCOPE_ID=<pool>`. Dispatched pi children never inherit the pool, because their
environment is an allowlist.

## Task as a file or as text

`pi_dispatch` takes exactly one of `task_file` (the absolute path of a task book; pi is told to
read it) or `prompt` (the task text; it is sent to pi word for word). Giving both, giving
neither, or giving a blank `prompt` is an error and nothing is dispatched.

## Steering

`pi_steer` returns an error, and sends nothing, when the run has already ended (the message names
the final status), when the pi child process has exited, or when the message could not be written.
It also returns an error while a run is being closed out after an abort or a timeout. It answers
`Sent: <message>` only when the message was written to a child that was still running.

## Modes, and what counts as existing product code

Switch modes with `/pi-delegate:mode <mode>`; state lives in `~/.claude/pi-delegate/modes.json`,
remembered per project. "Existing product code" means a source file that already exists under
the project root's `src/`; `tasks/`, `scripts/`, `docs/`, markdown, config files, and brand-new
files are all allowed through.

`strict` is a discipline guardrail, not enforcement: the hook is only wired to `Write|Edit`, so
editing the same file with `Bash` (`sed -i`, a heredoc, `python - <<EOF`, …) is never intercepted.
There's always a way around it — it blocks editing the file yourself out of habit, not a
deliberate workaround.

To make one hand-edit (a probe), run `/pi-delegate:probe` first for a one-time bypass.
