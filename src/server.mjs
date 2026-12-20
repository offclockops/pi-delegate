import { existsSync, appendFileSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { dispatch as realDispatch } from "./dispatch.mjs";
import { createRegistry } from "./registry.mjs";
import { serve } from "./stdio-server.mjs";
import { LAST_MESSAGE_LIMIT, formatVerdict, assistantText, writtenPaths, progressSummary, collapseRepeats } from "./verdict.mjs";
import { createConfigReader, loadConfig, loadPiDefaults, isDrafterModel } from "./config.mjs";
import { formatToolCalls, formatLastN, capped } from "./transcript.mjs";
import { findCompletion, formatRecovered, unknownSessionMessage } from "./recover.mjs";
import { createNotifier } from "./notifier.mjs";
import { createIntercom } from "./intercom.mjs";
import { eventsSocketPath } from "./events-log.mjs";
import { writeStatus, clearStatus } from "./status.mjs";
import { installFatalLog, recordFatal } from "./fatal-log.mjs";
import { eventsLogPath as sessionEventsLogPath } from "./events-log.mjs";

// Re-exported so existing callers keep one import site; the reasoning for the per-session
// path lives in src/events-log.mjs.
export { eventsLogPath } from "./events-log.mjs";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

const text = (body, isError = false) => ({ content: [{ type: "text", text: body }], isError: isError || undefined });

export function realGitDiffStat(cwd) {
  try {
    // stderr is discarded, not inherited: outside a git repo `git diff --stat` prints its
    // whole usage block, and with the default stdio that lands on the console of whoever
    // called us — 20 lines of git help in the middle of a verdict.
    return execFileSync("git", ["diff", "--stat"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim().split("\n").pop() ?? "";
  } catch {
    return "";
  }
}

// spec §5 requires pi_status to return current_tool. A single pi tool call fires
// start → update* → end, so "what's running right now" = whichever call has a start
// but no end yet.
function currentTool(events) {
  const open = new Map();
  for (const event of events) {
    if (event?.type === "tool_execution_start") open.set(event.toolCallId, event.toolName);
    else if (event?.type === "tool_execution_end") open.delete(event.toolCallId);
  }
  const names = [...open.values()];
  return names.length ? names[names.length - 1] : null;
}

export const TOOL_DEFINITIONS = [
  {
    name: "pi_dispatch",
    description:
      "Dispatch a task to the local pi agent. Give it either `task_file` (the absolute path of a task book, " +
      "which pi reads) or `prompt` (the task text itself, sent to pi word for word) — exactly one of the two. " +
      "Defaults to mode=async: returns a session_id immediately and " +
      "notifies you on completion, so give pi a whole coherent unit of work the way you would a subagent. " +
      "mode=sync blocks until completion and returns a ~15 line verdict. " +
      "Leave provider / model unset to use the user's own pi configuration (the default model in " +
      "~/.pi/agent/settings.json) — this plugin needs no separate setup. The defaults for the flags below " +
      "were measured, not guessed; read the reason before overriding one.",
    inputSchema: {
      type: "object",
      properties: {
        task_file: {
          type: "string",
          description: "Absolute path to the task book. Give this or prompt, not both.",
        },
        prompt: {
          type: "string",
          description: "The task as text, sent to pi word for word. Give this or task_file, not both.",
        },
        cwd: { type: "string", description: "Working directory for pi (usually the project root)" },
        model: {
          type: "string",
          description:
            "Model id. Omit it to use the user's default pi model. Supply provider and model either both or " +
            "neither — pi only honours a paired override.",
        },
        provider: {
          type: "string",
          description:
            "pi provider name (anything in ~/.pi/agent/models.json, or any pi built-in). Omit it to use the " +
            "user's pi default.",
        },
        mode: {
          type: "string", enum: ["sync", "async"],
          description:
            "Defaults to async — treat pi like a subagent: hand it a whole coherent task, get on with your own " +
            "work, poll pi_status when you want to, collect with pi_result. Blocking on sync is what pushes " +
            "people to slice work into pieces small enough to sit and wait for, and slicing measurably makes " +
            "things worse. Use sync only when your very next step depends on the result. Note: the completion " +
            "notification comes from a monitor, which runs in interactive CLI sessions only — in a headless " +
            "run, poll pi_status or use sync.",
        },
        timeout_s: {
          type: "number",
          description:
            "Timeout in seconds; defaults to 1200 (or whatever pi-delegate config.json sets). It is a backstop " +
            "for a wedged dispatch, not a target — raise it rather than shrinking the task to fit.",
        },
        thinking: {
          type: "string",
          enum: THINKING_LEVELS,
          description:
            "Defaults to off: measured, small local models spend their whole budget thinking and never emit a " +
            "single tool call. Strong hosted models do benefit from thinking on hard problems, so pass a level " +
            "explicitly when you want it.",
        },
        tools: {
          type: "string",
          description:
            "Comma-separated tool list; defaults to read,write,edit. Measured: granting bash made the agent roam " +
            "with ls/cat instead of writing anything. Add bash only for a task that genuinely has to run " +
            "commands — a deliberate decision, never a reflex.",
        },
        no_context_files: {
          type: "boolean",
          description:
            "Defaults to true (do not load AGENTS.md / CLAUDE.md). Measured: without it, 43 reads / 0 writes / " +
            "timed out; with it, finished in 93 seconds. Set false when a strong hosted model can digest the " +
            "project context.",
        },
        append_system_prompt: {
          type: "string",
          description: "Text appended to pi's system prompt (pi's --append-system-prompt). Nothing is appended by default.",
        },
        resume_session_id: {
          type: "string",
          description:
            "Continue an earlier dispatch instead of starting fresh: pi keeps the previous turns, so a follow-up " +
            "needs only the new message. Omit it for a new conversation.",
        },
      },
      required: ["cwd"],
    },
  },
  {
    name: "pi_status",
    description:
      "Check where a dispatch stands right now — running or finished, elapsed and remaining time, writes and " +
      "reads so far, tokens spent, and a `spinning` warning when it is rewriting the same file over and over. " +
      "Cheap enough to poll while you get on with something else. " +
      "Two fields answer \"is this alive?\", which the counters alone cannot: `phase: \"thinking\"` means the " +
      "model is mid-reasoning, and `stream_events` rises whenever the stream moves. A long reasoning turn " +
      "produces no tool calls and no finished message, so writes, reads and tokens all legitimately sit still " +
      "for minutes — compare stream_events across two polls rather than reading pi_transcript to find out.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        verbose: {
          type: "boolean",
          description:
            "Defaults to false. The compact form is counts only, because every reply stays in your context for " +
            "the rest of the session — poll it freely. Set true to also get the file list and pi's last message, " +
            "once a poll looks wrong and you want to see what it is actually doing. The `spinning` warning " +
            "appears either way.",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pi_steer",
    description: "Interject to correct a running dispatch. It takes effect right after the current tool call finishes.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, message: { type: "string" } },
      required: ["session_id", "message"],
    },
  },
  {
    name: "pi_abort",
    description: "Abort a dispatch immediately. For a task book dispatch, aborted and failed call for opposite responses: re-dispatch an aborted task unchanged, but rewrite the task book after a failure.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "pi_result",
    description: "Retrieve the verdict (~15 lines) of a finished dispatch. This is how an async dispatch is collected. " +
      "A sync dispatch's session_id stays collectable too, so re-read a verdict here rather than re-dispatching to see it again.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        full: {
          type: "boolean",
          description: `Return the whole final message instead of its first ${LAST_MESSAGE_LIMIT} characters. ` +
            "Use it when the verdict says the message was truncated.",
        },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pi_transcript",
    description:
      "Drill into pi's conversation. Only reach for this when the verdict is not enough. filter=text shows what it " +
      "said, tools shows only tool calls, last_n shows the last n events. Every reply is budgeted and file " +
      "contents are elided down to their size, so this cannot dump what pi wrote back into your context — " +
      "filter=tools is safe to reach for. When a reply says it was truncated, read the file from disk rather " +
      "than pulling more transcript.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        filter: { type: "string", enum: ["text", "tools", "last_n"] },
        n: { type: "number", description: "How many events when filter=last_n; defaults to 20" },
      },
      required: ["session_id"],
    },
  },
  {
    name: "pi_stats",
    description: "Token usage and elapsed time for a dispatch. Only needed when debugging or estimating cost.",
    inputSchema: { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] },
  },
  {
    name: "pi_intercom",
    description:
      "Coordinate independent pi sessions through pi-intercom's local broker. `list` returns your own " +
      "session name (put it in each handoff) and the roster with each session's status. " +
      "`name` sets this session's name. A `receiver_received` receipt confirms plugin receipt only. `send` delivers " +
      "a message; an idle pi session wakes on it. Every inbound message arrives as a notification; a long one " +
      "as a preview. `read` returns a message in full by `id`, or lists the held messages without `id` (use it " +
      "when a notification ends in \"(truncated)\"). " +
      "After a send, a notification also arrives if the target says nothing within the reply deadline. " +
      "`pool` joins a routing pool (generated name when omitted) and returns the line for pi windows to run. " +
      "Off unless the pi-delegate config has intercom.modules and intercom.agent_dir.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "send", "read", "pool", "name"] },
        id: { type: "string", description: "read: message id from the notification (`msg=`); omit to list the held messages" },
        name: { type: "string", description: "name: session name (1–64 letters, digits, dots, underscores or hyphens). pool: pool to join, omit to generate, `default` to leave" },
        to: { type: "string", description: "send: target session name, full id, or id prefix" },
        text: { type: "string", description: "send: plain-text message" },
        replyTo: { type: "string", description: "send: answer a pending `ask` by its message id; omit otherwise" },
        expect_reply_s: { type: "integer", minimum: 0, description: "send: seconds to wait for any message from the target before a notice (default 60; 0 = no notice)" },
      },
      required: ["action"],
    },
  },
];

export function createToolHandlers({
  registry = createRegistry(),
  dispatchFn = realDispatch,
  eventsLogPath: logPath = sessionEventsLogPath(),
  gitDiffStatFn = realGitDiffStat,
  // A config or piDefaults passed in stays fixed (tests). Otherwise each pi_dispatch reads
  // both files again: a model switch rewrites config.json while sessions keep running, and
  // a copy read once at start kept sending the old model until the session restarted.
  config: fixedConfig = null,
  piDefaults: fixedPiDefaults = null,
  loadConfigFn = createConfigReader(),
  loadPiDefaultsFn = loadPiDefaults,
  notifier = null,
  intercom = null,
} = {}) {
  // Every line here reaches the session as a notification, so it is written to be read by
  // a person rather than parsed. It names the project as well as the session_id: if this
  // ever lands in a session that does not own the dispatch (the shared-log fallback in
  // src/events-log.mjs), that session can see at a glance that it is not theirs instead of
  // trying pi_result and getting "Unknown session_id".
  // Returns null on success, or a human-readable reason on failure. It must NEVER throw:
  // announcing a result is not part of producing it, and the old version let a failure to
  // announce destroy the result itself (issues/1). A bad path would make .then throw after
  // the real verdict was already stored, .catch would overwrite that verdict with
  // failedVerdict() — reporting a dispatch that had written its files correctly as
  // `failed`, carrying an mkdir error nothing to do with pi — and then call this same
  // failing function again, throwing a second time with nothing left to catch it.
  function appendEventsLog(verdict, cwd) {
    const files = verdict.write_count === 1 ? "1 file written" : `${verdict.write_count} files written`;
    const line =
      `pi dispatch ${verdict.session_id} ${verdict.status} in ${cwd} — ${files}. ` +
      `Collect it with pi_result session_id=${verdict.session_id}.`;
    // Live channel first and unconditionally: a watcher attached right now should hear
    // about this even if the durable write below fails.
    notifier?.broadcast(line);
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, `${line}\n`);
      return null;
    } catch (error) {
      return `the completion notification could not be written to ${logPath} (${error.message}), so no notification will arrive for this dispatch. Collect it with pi_result instead.`;
    }
  }

  // registry.add reserves the slot before dispatchFn spawns anything (see the note in
  // pi_dispatch), so there is a real window in which entry.handle is null. These three
  // tools used to call `entry.handle.steer(...)` straight out and blew up inside that
  // window with TypeError: Cannot read properties of null — an exception with no clue in
  // it as far as the user is concerned.
  function requireHandle(entry, sessionId) {
    if (entry?.handle) return null;
    return text(
      `The pi child process for ${sessionId} is still starting up (no control handle yet). ` +
      "Try again in a moment; if it stays this way, call pi_result to see whether the spawn itself failed.",
      true,
    );
  }

  // A dispatch this process never saw may still have finished: /reload-plugins empties the
  // in-memory registry while pi carries on (issues/1). The completion line is on disk, so
  // answer from there rather than telling the caller its session_id does not exist.
  function recoverOrExplain(sessionId) {
    const record = findCompletion(sessionId, logPath);
    if (record) return text(formatRecovered(record, logPath));
    return text(unknownSessionMessage(sessionId, registry.ids(), logPath), true);
  }

  function withSession(sessionId, fn) {
    // Steering, aborting and reading a transcript all need the live control handle, which
    // died with the old process — there is nothing to recover for those, only a better
    // explanation than "Currently valid: (none)".
    if (!registry.has(sessionId)) {
      return text(unknownSessionMessage(sessionId, registry.ids(), logPath), true);
    }
    try {
      return fn(registry.get(sessionId));
    } catch (error) {
      return text(String(error.message ?? error), true);
    }
  }

  function failedVerdict(sessionId, error) {
    return {
      status: "failed",
      write_count: 0,
      files_written: [],
      files_read_unrequested: [],
      git_diff_stat: "",
      duration_s: 0,
      tokens: { input: 0, output: 0 },
      session_id: sessionId,
      last_message: `dispatch failed: ${error?.message ?? error}`,
      last_message_truncated: false,
    };
  }

  return {
    async pi_dispatch({
      task_file, prompt, cwd, model, provider, mode = "async", timeout_s,
      thinking, tools, no_context_files, append_system_prompt, resume_session_id,
    }) {
      const hasTaskFile = task_file !== undefined && task_file !== null;
      const hasPrompt = prompt !== undefined && prompt !== null;
      if (hasTaskFile && hasPrompt) {
        return text("Give either task_file or prompt, not both.", true);
      }
      if (!hasTaskFile && !hasPrompt) {
        return text("Give one of task_file (path of a task book) or prompt (the task text).", true);
      }
      if (hasPrompt && (typeof prompt !== "string" || prompt.trim() === "")) {
        return text("prompt must be a non-empty string.", true);
      }
      if (hasTaskFile && !existsSync(task_file)) return text(`Task book does not exist: ${task_file}`, true);
      const config = fixedConfig ?? loadConfigFn();
      const configNotice = !fixedConfig && loadConfigFn.notice ? `Note: ${loadConfigFn.notice}\n` : "";
      const piDefaults = fixedPiDefaults ?? loadPiDefaultsFn();
      // Three-layer resolution: call arguments -> config.json -> pi's own defaults (no
      // flag emitted). When neither layer supplies one, effectiveModel is null, meaning
      // "let pi decide" — a normal state, not an error. The co-pilot guard only has
      // meaning for a model whose id we actually know.
      const effectiveModel = model ?? config.model ?? piDefaults.model;
      const effectiveProvider = provider ?? config.provider ?? piDefaults.provider;
      if (isDrafterModel(effectiveModel, config.drafter_patterns)) {
        return text(
          `${effectiveModel} matches a drafter pattern (${config.drafter_patterns.join(" / ")}). ` +
          "Speculative-decoding co-pilot models return HTTP 500 when called directly — dispatch to the target " +
          "model instead. If this is a false positive, adjust drafter_patterns in the pi-delegate config.json.",
          true,
        );
      }

      // Resuming is what makes a conversation with pi possible: /pi-delegate:discuss needs
      // turn N+1 to remember turn N. pi already owns the hard half — `--session-id` is
      // "use exact project session ID, creating it if missing" — so handing back an id it
      // has seen resumes that session off disk, and buildPiArgs has always passed it.
      //
      // Both guards below exist because the alternative is silent: pi would happily open a
      // BRAND-NEW session for a typo'd id, and the caller would see a well-formed reply
      // from an agent that had forgotten the entire conversation.
      if (resume_session_id !== undefined && resume_session_id !== null) {
        if (!registry.has(resume_session_id)) {
          return text(
            `Cannot resume "${resume_session_id}" — no dispatch with that session_id exists here. ` +
            `Currently valid: ${registry.ids().join(", ") || "(none)"}. ` +
            "Omit resume_session_id to start a new conversation.",
            true,
          );
        }
        // Two pi processes writing one session file is corruption, not concurrency.
        if (!registry.get(resume_session_id).verdict) {
          return text(
            `Cannot resume "${resume_session_id}" — that dispatch is still running. ` +
            "Wait for it (pi_status), steer it instead (pi_steer), or stop it (pi_abort).",
            true,
          );
        }
      }
      const sessionId = resume_session_id ?? randomUUID().slice(0, 8);
      // Reserve the slot, then spawn. The other way round (the old version) meant a
      // throwing `registry.add` (a session_id collision) blew up after the child process
      // was already running, leaving an orphaned pi process nobody could reach — not even
      // pi_abort.
      //
      // The price is a window in which handle is null, and that window is REAL: the
      // `await dispatchFn(...)` below hands control back to the event loop, other tool
      // calls get in during that time, and what they see is the null stored here. (The old
      // comment claimed "there is no await between reserving and spawning, so no other
      // tool can get in" — that was wrong, and it is why pi_steer / pi_abort /
      // pi_transcript threw TypeError inside the window.) Hence requireHandle() runs first
      // in all three.
      const enroll = registry.has(sessionId) ? registry.update : registry.add;
      enroll(sessionId, {
        handle: null, done: null, verdict: null,
        cwd, taskFile: hasTaskFile ? task_file : null, model: effectiveModel, provider: effectiveProvider,
        timeoutS: timeout_s ?? config.timeout_s,
        // Stamped here rather than when the child spawns, so the status line's elapsed
        // time covers the reservation window too. A dispatch that is slow to start is
        // still a dispatch you are waiting on.
        startedAt: Date.now(),
      });

      let handle;
      let done;
      try {
        ({ handle, done } = await dispatchFn({
          ...(hasTaskFile ? { taskFile: task_file } : { prompt }),
          cwd,
          model, provider,
          thinking, tools,
          noContextFiles: no_context_files,
          appendSystemPrompt: append_system_prompt,
          timeoutS: timeout_s ?? config.timeout_s,
          config, piDefaults,
          sessionId,
          // A thunk, not a precomputed string: git diff has to be measured after pi
          // finishes, or a clean working tree always reports (none), which defeats
          // spec §7/§11's "timed out does not mean did nothing".
          gitDiffStat: () => gitDiffStatFn(cwd),
        }));
      } catch (error) {
        const verdict = failedVerdict(sessionId, error);
        registry.update(sessionId, { verdict });
        return text(configNotice + formatVerdict(verdict), true);
      }
      registry.update(sessionId, { handle, done });

      // Settle the dispatch's own outcome FIRST, then try to announce it. Ordering them
      // this way is the fix for issues/1: with announcement inside the same handler, a
      // logging error was indistinguishable from a dispatch error and got promoted into
      // one.
      const settled = done
        .then((verdict) => verdict)
        .catch((error) => failedVerdict(sessionId, error))
        .then((verdict) => {
          const notifyFailed = mode === "async" ? appendEventsLog(verdict, cwd) : null;
          registry.update(sessionId, { verdict, ...(notifyFailed ? { notifyFailed } : {}) });
          return verdict;
        });

      if (mode === "async") {
        const watching = notifier?.watcherCount() ?? 0;
        return text(
          configNotice +
          `Dispatched (async). session_id: ${sessionId}\n` +
          "Get on with your own work. **pi_status is the reliable way to know where this stands** — it is " +
          "cheap, safe to poll, and warns if pi starts rewriting the same file. " +
          `pi_result session_id=${sessionId} collects the verdict.\n` +
          (watching > 0
            ? "A completion notification should also arrive on its own (a watcher is attached), but treat that " +
              "as a convenience rather than the mechanism — poll if you have been waiting a while."
            : "No completion watcher is attached to this session right now, so NO notification will arrive — " +
              "poll pi_status. (Monitors run in interactive CLI sessions only; this is the normal state in a " +
              "headless run.)"),
        );
      }
      return text(configNotice + formatVerdict(await settled));
    },

    // Fields aligned with spec §5: {status, elapsed_s, current_tool, files_touched}.
    async pi_status({ session_id, verbose = false }) {
      if (!registry.has(session_id)) return recoverOrExplain(session_id);
      return withSession(session_id, (entry) => {
        if (entry.verdict) {
          return text(JSON.stringify({
            status: entry.verdict.status,
            elapsed_s: entry.verdict.duration_s,
            current_tool: null,
            // The issue's core complaint: a lost notification looks exactly like "still
            // running". When we KNOW it was lost, say so where the caller already looks.
            ...(entry.notifyFailed ? { notify_failed: entry.notifyFailed } : {}),
            // issues/1: a notification that will never arrive used to be indistinguishable
            // from a dispatch still working. Connection state answers that directly.
            ...(notifier && notifier.watcherCount() === 0 ? { notification_watcher: "none attached — poll, nothing will arrive on its own" } : {}),
            ...(verbose ? { files_touched: collapseRepeats(entry.verdict.files_written) } : { writes: entry.verdict.write_count }),
          }, null, 2));
        }
        const events = entry.handle?.events ?? [];
        const state = entry.handle?.state?.() ?? {};
        const elapsed = state.elapsed_s ?? 0;
        // Enough to answer "is this moving forward or going in circles" without reading the
        // transcript. A bare {status: "running", elapsed_s} cannot: a dispatch rewriting the
        // same scratch file for ten minutes looks exactly like one making steady progress.
        return text(JSON.stringify({
          status: "running",
          elapsed_s: elapsed,
          remaining_s: entry.timeoutS ? Math.max(0, entry.timeoutS - elapsed) : null,
          current_tool: currentTool(events),
          ...progressSummary(events, { verbose }),
        }, null, 2));
      });
    },

    async pi_steer({ session_id, message }) {
      return withSession(session_id, (entry) => {
        const notReady = requireHandle(entry, session_id);
        if (notReady) return notReady;
        // A run that has a verdict, or whose child has ended, cannot take a message. Say so
        // instead of answering "Sent" for a message nobody will read.
        if (entry.verdict) {
          return text(`Cannot steer ${session_id}: the run has already ended (status: ${entry.verdict.status}).`, true);
        }
        if (entry.handle.state?.().running === false) {
          return text(`Cannot steer ${session_id}: the pi child process has already ended.`, true);
        }
        if (entry.handle.steer(message) === false) {
          return text(`Could not send the message to ${session_id}: the pi child process is not accepting input.`, true);
        }
        return text(`Sent: ${message}`);
      });
    },

    async pi_abort({ session_id }) {
      return withSession(session_id, (entry) => {
        const notReady = requireHandle(entry, session_id);
        if (notReady) return notReady;
        entry.handle?.abort();
        if (!entry.taskFile) return text(`Aborted ${session_id}.`);
        return text(`Aborted ${session_id}. Remember: re-dispatch an aborted task unchanged; do not rewrite the task book.`);
      });
    },

    async pi_result({ session_id, full = false }) {
      // There is exactly one error message for an unknown session: the one registry.get
      // throws. An earlier version rewrote it here too ("valid:" vs the registry's
      // "currently valid:"), and the two strings had already drifted apart once —
      // a duplicated implementation like that will drift again sooner or later.
      if (!registry.has(session_id)) return recoverOrExplain(session_id);
      const entry = registry.get(session_id);
      if (entry.verdict) return text(formatVerdict(entry.verdict, { full }));
      try {
        return text(formatVerdict(await entry.done, { full }));
      } catch (error) {
        return text(formatVerdict(failedVerdict(session_id, error)));
      }
    },

    async pi_transcript({ session_id, filter = "text", n = 20 }) {
      return withSession(session_id, (entry) => {
        const notReady = requireHandle(entry, session_id);
        if (notReady) return notReady;
        const events = entry.handle?.events ?? [];
        // All three filters are budgeted. This tool is the one place that used to hand pi's
        // raw output straight back to the caller, which inverts the whole point of
        // delegating: see the header of src/transcript.mjs.
        if (filter === "tools") return text(formatToolCalls(events));
        if (filter === "last_n") return text(formatLastN(events, n));
        // Uses the same parser as verdict.mjs: an earlier version here recognized only
        // array-shaped content, so a string-shaped-content message would show up in the
        // verdict but go missing from the transcript.
        const said = events
          .filter((e) => e.type === "message_end")
          .map((e) => assistantText(e.message))
          .filter((t) => t !== "");
        return text(capped(said.join("\n---\n") || "(no text output)"));
      });
    },

    async pi_intercom({ action, to, text: body, replyTo, expect_reply_s, name, id } = {}) {
      if (!intercom?.enabled) {
        return text("pi_intercom is not configured: set intercom.modules and intercom.agent_dir in the pi-delegate config.", true);
      }
      let result;
      if (action === "list") result = await intercom.list();
      else if (action === "name") result = await intercom.rename({ name });
      else if (action === "send") result = await intercom.send({ to, text: body, replyTo, expect_reply_s });
      else if (action === "read") {
        result = await intercom.read({ id });
        if (result.text !== undefined) return text(result.text);
      } else if (action === "pool") result = await intercom.pool({ name });
      else return text(`Unknown pi_intercom action: ${action}. Use list, name, send, read or pool.`, true);
      return text(JSON.stringify(result, null, 2), result.ok === false);
    },

    async pi_stats({ session_id }) {
      return withSession(session_id, (entry) =>
        text(JSON.stringify(entry.verdict ? { tokens: entry.verdict.tokens, duration_s: entry.verdict.duration_s } : { running: true }, null, 2)),
      );
    },
  };
}

export async function main() {
  // The live notification channel. Failing to listen is survivable — pi_status still
  // answers and pi_result still works, and the reply to an async dispatch now says
  // outright that nothing will arrive on its own — so it must never stop the server from
  // starting. That is the whole lesson of issues/1: the notification is a convenience, and
  // a convenience may not be allowed to take down the mechanism.
  const notifier = createNotifier({ socketPath: eventsSocketPath() });
  try {
    mkdirSync(dirname(eventsSocketPath()), { recursive: true });
    await notifier.listen();
  } catch (error) {
    process.stderr.write(`pi-delegate: completion notifications are unavailable (${error.message}); pi_status still works.\n`);
  }

  // The status line's data, refreshed on every registry mutation. Same standing as the
  // notifier: decoration that may not be allowed to break the mechanism, which is why
  // writeStatus swallows its own failures and the registry swallows this callback's.
  const registry = createRegistry({ onChange: (entries) => writeStatus(entries) });
  // Zero the file immediately. A predecessor that was killed rather than shut down leaves
  // its count behind, and this session inherits its key — so without this, a status line
  // can open reporting dispatches that died with the last process.
  writeStatus([]);

  // The pi-intercom peer. Same standing as the notifier: it reports its own failures as
  // notifications and never stops the server from starting.
  const intercom = createIntercom({ config: loadConfig(), notifier });
  // Not awaited: a slow tsx load or a hung broker must not delay the MCP handshake.
  // send and list report "not connected" until the peer is up.
  void intercom.start().catch((error) => recordFatal("intercom", error));

  const handlers = createToolHandlers({ notifier, registry, intercom });
  const version = JSON.parse(readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version;

  try {
    await serve({
      serverInfo: { name: "pi-delegate", version },
      tools: TOOL_DEFINITIONS,
      callTool: async (name, args) => {
        const handler = handlers[name];
        if (!handler) return text(`Unknown tool: ${name}`, true);
        return handler(args);
      },
    });
  } finally {
    // Release the socket on the way out so the next server (a /reload-plugins restart is
    // the common case) finds the address free rather than having to reclaim it.
    await intercom.close().catch(() => {});
    await notifier.close().catch(() => {});
    // And take the status file with it, so nothing lingers claiming a pi is running.
    clearStatus();
  }
}

// `file://` + argv[1] only happens to work on POSIX, where the path already starts with
// `/` and needs no escaping. On Windows argv[1] is `C:\Users\...\server.mjs`, so the
// template produces `file://C:\Users\...` while import.meta.url is
// `file:///C:/Users/.../server.mjs` — two slashes against three, backslashes against
// forward ones. The comparison is false, main() never runs, and the process exits 0
// having spoken no protocol at all. The client reports that as `CONNECTION_CLOSED`,
// which names the symptom and hides the cause completely.
//
// pathToFileURL does the platform-correct conversion (drive letter, separators, and
// percent-escaping of characters that are legal in a path but not in a URL).
//
// The script path is also compared after resolving symlinks. Node resolves them for
// import.meta.url of the main module but leaves argv[1] as it was typed, so a server
// started through a symlinked directory (variants/core/src is one) compared unequal: the
// same silent exit 0 as above, by another road.
function isMainModule() {
  const script = process.argv[1];
  if (!script) return false;
  if (import.meta.url === pathToFileURL(script).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Before anything else: whatever kills this process from here on gets a line in
  // events.log, which the monitor prints. The server's stderr goes to the plugin host, not
  // to the session, so without this a crash reaches the user as nothing but tools quietly
  // missing from the tool list.
  installFatalLog();
  main().catch((error) => {
    recordFatal("startup", error);
    console.error(error);
    process.exit(1);
  });
}
