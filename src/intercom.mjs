import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { sessionIdFrom, sessionKeyFrom } from "./events-log.mjs";

// Claude as a peer on pi-intercom's local broker, for one coordinator session that drives
// several independent pi windows.
//
// The MCP server already lives exactly as long as the Claude session and already has a way
// to push a line into it (the notifier → bin/pi-watch monitor). Holding the broker client
// here gives inbound messages the same road, instead of a separate watcher that expires or
// outlives its session and keeps the name while its output goes nowhere.
//
// The client itself is pi-intercom's own IntercomClient, loaded from the installed pi
// package set (`intercom.modules`): no second implementation of the wire protocol, and no
// npm dependency for this plugin. Like the notifier, none of this may take the server down:
// every failure becomes a line, never an exception out of this module.

const RETRY_FIRST_MS = 2_000;
const RETRY_MAX_MS = 30_000;
const DEFAULT_ACK_TIMEOUT_S = 60;
// The broker already waited for promised proof. Allow the following event
// a short grace period because socket-only peers send no receipt.
const RECEIPT_GRACE_MS = 100;

// Claude Code cuts a monitor event at 500 characters per line and at 3,000 per batch of lines
// within 200 ms, then adds "...(truncated)" (measured on 2.1.353; not documented). A message
// above either limit goes out as a preview; `read` returns all of it.
const EVENT_LINE_MAX = 500;
const EVENT_MAX = 3_000;
const PREVIEW_CHARS = 400;
const HELD_MESSAGES = 100;

// The default name must survive /reload-plugins: pi windows keep sending to it. The MCP
// server gets a fresh CLAUDE_CODE_SESSION_ID on every reload (src/events-log.mjs), so the
// name comes from the same reload-stable session key the notifier uses.
export function intercomName(settings = {}, env = process.env) {
  if (settings.name) return settings.name;
  const key = String(sessionKeyFrom(env) ?? "").replace(/^cc/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8);
  return key ? `claude-${key}` : "claude-coordinator";
}

// The default factory: pi-intercom ships TypeScript, so register tsx's ESM loader from the
// same node_modules first. `PI_CODING_AGENT_DIR` picks the broker the pi windows use
// (pi-intercom/broker/paths.ts reads it).
let tsxRegistered = false;

export async function loadIntercomClient(settings) {
  process.env.PI_CODING_AGENT_DIR = settings.agent_dir;
  if (!tsxRegistered) {
    const tsx = await import(pathToFileURL(join(settings.modules, "tsx/dist/esm/api/index.mjs")).href);
    tsx.register();
    tsxRegistered = true;
  }
  const { IntercomClient } = await import(pathToFileURL(join(settings.modules, "pi-intercom/broker/client.ts")).href);
  return new IntercomClient();
}

const short = (id) => String(id ?? "").slice(0, 8);

// pi-intercom reads its pool (routing scope) from this variable when a client connects.
const POOL_VAR = "PI_INTERCOM_SCOPE_ID";
const VALID_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const currentPool = () => (process.env[POOL_VAR] ?? "").trim() || "default";
const generatedPool = () => `pool-${Array.from({ length: 4 }, () => Math.floor(Math.random() * 36).toString(36)).join("")}`;

class NameInUse extends Error {}

// A reload can change the public id, a restart can change the socket. Both
// keys point to one name so a rename after reload also updates the original id.
function sessionNames(env) {
  const dir = join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "pi-delegate", "intercom-names");
  const hash = (key) => key && createHash("sha256").update(key).digest("hex");
  const session = hash(sessionIdFrom(env));
  const socket = env.CLAUDE_CODE_MESSAGING_SOCKET?.trim();
  const socketId = socket && hash(sessionKeyFrom(env));
  let owner = session || socketId;

  function modified(path) {
    try { return statSync(path, { bigint: true }).mtimeNs; }
    catch { return undefined; }
  }

  function read(file) {
    try { return readFileSync(join(dir, file), "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  function write(file, value) {
    // A fresh socket needs a fresh binding even when the public id still matches.
    if (file !== socketId && read(file) === value) return;
    const tmp = join(dir, randomUUID());
    writeFileSync(tmp, value, { mode: 0o600, flag: "wx" });
    renameSync(tmp, join(dir, file));
  }

  return {
    load() {
      for (const id of [session, socketId]) {
        if (!id) continue;
        // A PID in a socket path can recur after the previous session exits.
        if (id === socketId) {
          const created = modified(socket);
          const saved = modified(join(dir, id));
          if (created === undefined || saved === undefined || created > saved) continue;
        }
        const key = read(id);
        if (!key || !/^[a-f0-9]{64}$/.test(key)) continue;
        const name = read(`${key}.name`);
        if (name && VALID_NAME.test(name)) {
          owner = key;
          return name;
        }
      }
    },
    save(name) {
      const useSocket = socketId && modified(socket) !== undefined;
      if (!session && !useSocket) return false;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (session) write(session, owner);
      if (useSocket) write(socketId, owner);
      write(`${owner}.name`, name);
      return true;
    },
  };
}

const peerState = (s) => s.model === "claude-code" ? "unknown" : s.status ?? "unknown";

export function createIntercom({
  config,
  notifier,
  clientFactory = loadIntercomClient,
  env = process.env,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer = (t) => clearTimeout(t),
  log = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const settings = config?.intercom ?? null;
  const enabled = Boolean(settings?.modules && settings?.agent_dir);
  const names = enabled ? sessionNames(env) : null;
  const fallback = enabled ? intercomName({}, env) : null;
  let name = enabled ? intercomName(settings, env) : null;
  let nameWarning;
  const defaultAckS = Number.isInteger(settings?.ack_timeout_s) ? settings.ack_timeout_s : DEFAULT_ACK_TIMEOUT_S;
  const announce = (line) => { try { notifier?.broadcast(line); } catch { /* a notification may not break the mechanism */ } };

  let client = null;
  let connected = false;
  let closed = false;
  let retryTimer = null;
  let retryMs = RETRY_FIRST_MS;
  let lostAnnounced = false;
  // One pending deadline per send: { to, messageId, seconds, timer }.
  const deadlines = new Set();
  const receipts = new Map();

  // The last inbound messages by id, oldest first: { header, sender, body }.
  const held = new Map();

  // The broker's own target rules (pi-intercom broker.ts): a name matches without regard to
  // case, an id matches in full or by prefix.
  function matchesTarget(target, session) {
    const t = String(target ?? "").toLowerCase();
    if (!t) return false;
    return t === String(session?.name ?? "").toLowerCase() || String(session?.id ?? "").toLowerCase().startsWith(t);
  }

  function onMessage(from, message) {
    for (const d of [...deadlines]) {
      const hit = d.targetId ? d.targetId === from?.id : matchesTarget(d.to, from);
      if (hit) { clearTimer(d.timer); deadlines.delete(d); }
    }
    const sender = from?.name || short(from?.id) || "unknown";
    const reply = message?.replyTo ? ` replyTo=${message.replyTo}` : "";
    const ask = message?.expectsReply ? " ask (answer with replyTo)" : "";
    const header = `intercom from ${sender} (${short(from?.id)}) msg=${message?.id}${reply}${ask}`;
    const text = message?.content?.text ?? "";
    const attachments = message?.content?.attachments ?? [];
    const body = [text, ...attachments.map((a) => `--- ${a.type}: ${a.name}\n${a.content}`)].join("\n\n");
    held.delete(message?.id);
    held.set(message?.id, { header, sender, body });
    if (held.size > HELD_MESSAGES) held.delete(held.keys().next().value);
    try {
      client.sendMessageReceipt?.({ messageId: message.id, status: "receiver_received", timestamp: Date.now() });
    } catch { /* Lost proof must not suppress a message already held here. */ }

    const whole = `${header}:\n${text}`;
    const fits = whole.length <= EVENT_MAX && whole.split("\n").every((line) => line.length <= EVENT_LINE_MAX);
    if (fits && !attachments.length) return announce(whole);
    const shown = text.slice(0, PREVIEW_CHARS);
    const notes = [
      ...(shown === text ? [] : [`first ${shown.length} of ${text.length} chars`]),
      ...(attachments.length ? [`${attachments.length} attachment${attachments.length > 1 ? "s" : ""} not shown`] : []),
    ];
    // The note stands before the text, so a cut takes text and not the note.
    announce(`${header} (${notes.join(", ")}; pi_intercom action=read id=${message?.id} returns all of it):\n${shown}`);
  }

  function scheduleRetry() {
    if (closed || retryTimer) return;
    const delay = retryMs;
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    retryTimer = setTimer(async () => { retryTimer = null; await connect(); }, delay);
  }

  function onDisconnected(error) {
    if (closed) return;
    connected = false;
    if (!lostAnnounced) {
      lostAnnounced = true;
      announce(`intercom: lost the broker (${error?.message ?? "disconnected"}); reconnecting. A broker restart loses its mailbox, so peers may need to resend.`);
    }
    scheduleRetry();
  }

  let lastSessionId;
  let connecting = null;

  // One attempt at a time, the client load included, so start, a retry and pool never make a
  // second client or connect twice. Resolves to the error when the attempt failed (a retry is
  // then scheduled), else undefined.
  function connect() {
    if (closed) return Promise.resolve();
    connecting ??= attemptConnect().finally(() => { connecting = null; });
    return connecting;
  }

  async function attemptConnect() {
    try {
      if (!client) {
        const made = await clientFactory(settings);
        if (closed) return;
        client = made;
        client.on("message", onMessage);
        client.on("message_receipt", (_from, receipt) => {
          if (receipt.status === "receiver_received") receipts.get(receipt.messageId)?.(receipt.status);
        });
        client.on("disconnected", onDisconnected);
        client.on("error", () => {});
      }
      const now = Date.now();
      // Reuse the earlier broker id, so peers that address this session by id keep working.
      await client.connect({
        cwd: process.cwd(), model: "claude-code", pid: process.pid, startedAt: now, lastActivity: now,
        name, status: "unknown", acknowledgesReceipts: typeof client.sendMessageReceipt === "function",
      }, lastSessionId);
      if (closed) { await client.disconnect().catch(() => {}); return; }
      lastSessionId = client.sessionId ?? lastSessionId;
      try {
        const saved = names.load();
        const wanted = saved ?? settings.name ?? name;
        const alternative = wanted === fallback ? `claude-${short(randomUUID())}` : fallback;
        // During a reload the previous server may still hold the saved name.
        for (let attempt = 0; ; attempt++) {
          try {
            await setName(wanted, Boolean(saved), alternative);
            break;
          } catch (error) {
            if (!saved || !(error instanceof NameInUse) || attempt === 2) throw error;
            await delay(200);
            if (closed || !client.sessionId) return;
          }
        }
      } catch (error) {
        nameWarning = error.message;
        announce(`intercom: ${nameWarning}. Connected as ${name}.`);
      }
      if (closed || !client.sessionId) return;
      connected = true;
      retryMs = RETRY_FIRST_MS;
      if (lostAnnounced) {
        lostAnnounced = false;
        announce(`intercom: reconnected as ${name}.`);
      }
    } catch (error) {
      connected = false;
      if (closed) return error;
      if (!lostAnnounced) {
        lostAnnounced = true;
        const line = `intercom: could not reach the broker (${error?.message ?? error}); retrying.`;
        log(`pi-delegate: ${line}`);
        announce(line);
      }
      scheduleRetry();
      return error;
    }
  }

  async function peerStatus(to) {
    try {
      const sessions = await client.listSessions();
      const match = sessions.find((s) => matchesTarget(to, s));
      return match ? peerState(match) : "not in the roster";
    } catch {
      return "unknown (roster unavailable)";
    }
  }

  const roster = (sessions) => sessions
    .filter((s) => s.id !== client.sessionId)
    .map((s) => ({
      id: String(s.id ?? ""),
      name: s.name ?? null,
      model: s.model ?? null,
      status: peerState(s),
      cwd: s.cwd ?? null,
      idle_s: s.model !== "claude-code" && Number.isFinite(s.lastActivity)
        ? Math.max(0, Math.floor((Date.now() - s.lastActivity) / 1000)) : null,
      contextPct: Number.isFinite(s.contextPct) ? s.contextPct : null,
      unnamed: s.runtimeFallbackAlias === true,
      // pi-subagents registers a delegated child under a `subagent-` id (pi-intercom ui/handover-picker.ts).
      child: String(s.id ?? "").startsWith("subagent-"),
    }));

  async function list() {
    if (!enabled) return notConfigured;
    if (!connected) return notConnected();
    try {
      const sessions = roster(await client.listSessions());
      return { ok: true, self: name, pool: currentPool(), sessions, ...(nameWarning ? { warning: nameWarning } : {}) };
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  // The broker reserves ids, but accepts duplicate display names. Check both
  // sides of a presence change and keep the original id for pending replies.
  async function setName(wanted, persist, previous = name) {
    const check = async () => {
      const sessions = await client.listSessions();
      if (sessions.some((s) => s.id !== client.sessionId &&
          [s.id, s.name].some((v) => v?.toLowerCase() === wanted.toLowerCase()))) {
        throw new NameInUse(`name ${wanted} is already in use in this pool`);
      }
    };
    try {
      await check();
      if (wanted !== name) {
        client.updatePresence({ name: wanted });
        name = wanted;
        await check();
      }
      const saved = persist && names.save(wanted);
      nameWarning = undefined;
      return { ok: true, self: name, saved };
    } catch (error) {
      if (name !== previous) {
        name = previous;
        client.updatePresence({ name });
      }
      throw error;
    }
  }

  async function rename({ name: requested } = {}) {
    if (!enabled) return notConfigured;
    const wanted = typeof requested === "string" ? requested.trim() : "";
    if (!VALID_NAME.test(wanted)) return { ok: false, error: "name needs 1-64 characters from A-Z a-z 0-9 . _ -" };
    await connecting;
    if (!connected || closed) return notConnected();
    try {
      return await setName(wanted, true);
    } catch (error) {
      return { ok: false, self: name, error: error.message };
    }
  }

  // Name changes and pool switches share a single connection.
  let switching = Promise.resolve();
  function serialize(operation) {
    const run = switching.then(operation);
    switching = run.catch(() => {});
    return run;
  }

  // Join a pool: pi-intercom reads the scope at connect time, so switch the variable, drop the
  // connection and connect again under the same broker id.
  async function switchPool({ name: requested } = {}) {
    if (!enabled) return notConfigured;
    const wanted = String(requested ?? "").trim() || generatedPool();
    if (wanted !== "default" && !VALID_NAME.test(wanted)) {
      return { ok: false, error: "pool name must be 1-64 characters from A-Z a-z 0-9 . _ - (or `default` to leave the pool)." };
    }
    // An attempt in flight registers in the old pool; let it settle first.
    await connecting?.catch(() => {});
    if (closed) return notConnected();
    if (wanted === "default") delete process.env[POOL_VAR];
    else process.env[POOL_VAR] = wanted;
    // A reply to a message sent before the switch goes to the old pool, where the broker holds it.
    const dropped = deadlines.size;
    for (const d of deadlines) clearTimer(d.timer);
    deadlines.clear();
    connected = false;
    if (client) await client.disconnect().catch(() => {});
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    const failure = await connect();
    if (failure) return { ok: false, error: `could not join pool ${wanted}: ${failure?.message ?? failure}; retrying.` };
    if (!connected) return notConnected();
    const out = await list();
    if (!out.ok) return out;
    return {
      ...out,
      join: `/intercom-pool ${out.pool}`,
      ...(dropped ? { dropped_reply_deadlines: dropped, note: "replies to messages sent before the switch are held in the old pool" } : {}),
    };
  }

  async function armDeadline(to, messageId, expect_reply_s) {
    const seconds = Number.isInteger(expect_reply_s) && expect_reply_s >= 0 ? expect_reply_s : defaultAckS;
    if (seconds > 0) {
      // Pin the deadline to the one session the broker would pick, when the roster says.
      let targetId = null;
      try {
        const hits = (await client.listSessions()).filter((x) => matchesTarget(to, x));
        if (hits.length === 1) targetId = hits[0].id;
      } catch { /* fall back to matching by the target text */ }
      const d = { to, targetId, messageId, seconds, timer: null };
      d.timer = setTimer(async () => {
        if (!deadlines.delete(d)) return;
        announce(`intercom: no message from ${to} within ${seconds} s after msg=${d.messageId}; its status: ${await peerStatus(to)}.`);
      }, seconds * 1000);
      deadlines.add(d);
      return seconds;
    }
  }

  const notConfigured = { ok: false, error: "pi_intercom is not configured: set intercom.modules and intercom.agent_dir in the pi-delegate config." };
  const notConnected = () => ({ ok: false, error: `not connected to the intercom broker as ${name}; it is reconnecting.` });

  return {
    enabled,
    get name() { return name; },

    async start() {
      if (!enabled) return;
      await connect();
    },

    async send({ to, text, replyTo, expect_reply_s } = {}) {
      if (!enabled) return notConfigured;
      if (!to || !text) return { ok: false, error: "send needs `to` and `text`." };
      if (!connected) return notConnected();
      // The broker writes delivery success first, then the receipt event.
      // Install the waiter before send: both frames can arrive in one read.
      const messageId = typeof client.sendMessageReceipt === "function" ? randomUUID() : null;
      const proof = Promise.withResolvers();
      if (messageId) receipts.set(messageId, proof.resolve);
      let result;
      let replyDeadline;
      let receipt = "unconfirmed";
      try {
        result = await client.send(to, { text, ...(messageId ? { messageId } : {}), ...(replyTo ? { replyTo } : {}) });
        if (result.delivered) replyDeadline = await armDeadline(to, result.id, expect_reply_s);
        if (messageId && result.delivery === "socket_delivered") {
          const timer = setTimeout(() => proof.resolve("unconfirmed"), RECEIPT_GRACE_MS);
          receipt = await proof.promise;
          clearTimeout(timer);
        }
      } catch (error) {
        return { ok: false, receipt, error: error?.message ?? String(error) };
      } finally {
        receipts.delete(messageId);
      }
      return {
        ok: Boolean(result?.delivered),
        messageId: result?.id ?? null,
        delivery: result?.delivery ?? null,
        receipt,
        ...(replyDeadline ? { reply_deadline_s: replyDeadline } : {}),
        ...(result?.code ? { code: result.code } : {}),
        ...(["E_RECEIPT_TIMEOUT", "E_RECEIVER_DISCONNECTED"].includes(result?.code)
          ? { warning: "The message may have arrived. Ask the peer before resending." } : {}),
        ...(result?.reason ? { reason: result.reason } : {}),
      };
    },

    list,

    // Works while the broker is away: the messages are already here.
    async read({ id } = {}) {
      if (!enabled) return notConfigured;
      if (!id) {
        return { ok: true, messages: [...held].reverse().map(([key, m]) => ({ id: key, from: m.sender, chars: m.body.length })) };
      }
      const m = held.get(id);
      if (!m) {
        return { ok: false, error: `no message ${id}: this server holds the last ${HELD_MESSAGES} since it started, and /reload-plugins restarts it. Ask the sender to resend.` };
      }
      return { ok: true, text: `${m.header}:\n${m.body}` };
    },

    rename: (args) => serialize(() => rename(args)),
    pool: (args) => serialize(() => switchPool(args)),

    async close() {
      closed = true;
      if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
      for (const d of deadlines) clearTimer(d.timer);
      deadlines.clear();
      if (client) await client.disconnect().catch(() => {});
    },
  };
}
