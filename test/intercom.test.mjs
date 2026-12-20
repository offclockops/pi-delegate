import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createIntercom, intercomName } from "../src/intercom.mjs";
import { buildChildEnv } from "../src/child-env.mjs";
import { loadConfig, saveConfig } from "../src/config.mjs";
import { existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// A broker client stand-in with the surface src/intercom.mjs uses from pi-intercom's
// IntercomClient: connect, send, listSessions, disconnect, and the message/disconnected events.
class FakeClient extends EventEmitter {
  constructor({ failConnects = 0 } = {}) {
    super();
    this.failConnects = failConnects;
    this.connects = [];
    this.sent = [];
    this.disconnects = 0;
    this.sessions = [];
    this.scopes = [];
  }
  async connect(registration, sessionId) {
    this.scopes.push(process.env.PI_INTERCOM_SCOPE_ID);
    this.connects.push(registration);
    this.connectIds = [...(this.connectIds ?? []), sessionId];
    if (this.failConnects > 0) {
      this.failConnects -= 1;
      throw new Error("broker unavailable");
    }
    this.sessionId = sessionId ?? "own-session-1";
  }
  async send(to, options) {
    this.sent.push({ to, ...options });
    return { id: `msg-${this.sent.length}`, delivered: true, delivery: "socket_delivered" };
  }
  async listSessions() { return this.sessions; }
  async disconnect() { this.disconnects += 1; }
}

// Manual timers: the test decides when time passes.
function fakeTimers() {
  const pending = new Map();
  let next = 1;
  return {
    set(fn, ms) { const id = next++; pending.set(id, { fn, ms }); return id; },
    clear(id) { pending.delete(id); },
    count() { return pending.size; },
    delays() { return [...pending.values()].map((t) => t.ms); },
    async fire(ms) {
      for (const [id, t] of [...pending]) {
        if (t.ms === ms) { pending.delete(id); await t.fn(); }
      }
    },
  };
}

// pool actions change process.env; put it back after every case.
const savedScope = process.env.PI_INTERCOM_SCOPE_ID;
afterEach(() => {
  if (savedScope === undefined) delete process.env.PI_INTERCOM_SCOPE_ID;
  else process.env.PI_INTERCOM_SCOPE_ID = savedScope;
});

const CONFIG = { intercom: { modules: "/x/node_modules", agent_dir: "/x/agent", name: "claude-test", ack_timeout_s: 60 } };

function setup({ config = CONFIG, client = new FakeClient() } = {}) {
  const lines = [];
  const timers = fakeTimers();
  const intercom = createIntercom({
    config,
    notifier: { broadcast: (line) => lines.push(line) },
    clientFactory: async () => client,
    setTimer: timers.set,
    clearTimer: timers.clear,
    log: () => {},
  });
  return { intercom, client, lines, timers };
}

const peer = { id: "01a20ddf-0305-751f-9e72-389275294565", name: "pi-1" };

test("without an intercom config the feature is off and says so", async () => {
  const { intercom } = setup({ config: {} });
  await intercom.start();
  assert.equal(intercom.enabled, false);
  const result = await intercom.send({ to: "pi-1", text: "hi" });
  assert.equal(result.ok, false);
  assert.match(result.error, /not configured/);
});

test("start registers under the configured name", async () => {
  const { intercom, client } = setup();
  await intercom.start();
  assert.equal(client.connects.length, 1);
  assert.equal(client.connects[0].name, "claude-test");
  assert.equal(client.connects[0].status, "unknown");
});

test("the default name survives /reload-plugins: it follows the messaging socket, not the session id", () => {
  const socket = "/tmp/cc-socks/3342162.sock";
  const before = intercomName({}, { CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_SESSION_ID: "a62909da" });
  const after = intercomName({}, { CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_SESSION_ID: "c299557e" });
  assert.match(before, /^claude-[0-9a-f]{8}$/);
  assert.equal(before, after);
  assert.equal(intercomName({}, { CLAUDE_CODE_SESSION_ID: "f970d86b-d430" }), "claude-f970d86b");
  assert.equal(intercomName({ name: "claude-coord" }, { CLAUDE_CODE_SESSION_ID: "f970d86b" }), "claude-coord");
  assert.equal(intercomName({}, {}), "claude-coordinator");
});

test("an inbound message becomes one notification with sender, id and full text", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  client.emit("message", peer, { id: "m1", content: { text: "[V2] ACK\nsecond line" } });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^intercom from pi-1 \(01a20ddf\) msg=m1:\n\[V2\] ACK\nsecond line$/);
});

// Claude Code cuts a monitor event at 500 characters per line and at 3,000 per batch
// (measured on 2.1.353 with Cyrillic text; it counts characters, not bytes).
test("a message above the event cap gives a preview that names how to read all of it", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  const body = "Проверка длинного сообщения. ".repeat(400);
  client.emit("message", peer, { id: "m1", content: { text: body } });
  const [head, ...rest] = lines[0].split("\n");
  assert.match(head, /msg=m1/);
  assert.match(head, new RegExp(`of ${body.length} chars`));
  assert.match(head, /pi_intercom action=read id=m1/);
  assert.ok(body.startsWith(rest.join("\n")));
  assert.ok(lines[0].split("\n").every((l) => l.length <= 500), "a line is above the line cap");
  assert.ok(lines[0].length < 1_000, `the event has ${lines[0].length} chars`);

  const got = await intercom.read({ id: "m1" });
  assert.equal(got.ok, true);
  assert.ok(got.text.endsWith(body), "read did not return the exact text");
  assert.match(got.text, /^intercom from pi-1 \(01a20ddf\) msg=m1/);
});

test("many short lines above the batch cap also give a preview", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  const body = Array.from({ length: 60 }, (_, i) => `строка ${i} ${"ы".repeat(60)}`).join("\n");
  client.emit("message", peer, { id: "m1", content: { text: body } });
  assert.ok(lines[0].length < 1_000);
  assert.ok((await intercom.read({ id: "m1" })).text.endsWith(body));
});

test("the preview starts just above the line cap and the batch cap, not below", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  const event = (text) => { client.emit("message", peer, { id: "m1", content: { text } }); return lines.at(-1); };
  const header = "intercom from pi-1 (01a20ddf) msg=m1:\n";
  const atBatchCap = "ы".repeat(99).concat("\n").repeat(30).slice(0, 3_000 - header.length);

  assert.equal(event("ы".repeat(500)), header + "ы".repeat(500));
  assert.match(event("ы".repeat(501)), /first 400 of 501 chars/);
  assert.equal(event(atBatchCap), header + atBatchCap);
  assert.match(event(`${atBatchCap}ы`), /first 400 of \d+ chars/);
});

test("the note for attachments does not push a long text over the cap", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  const body = "ы".repeat(99).concat("\n").repeat(29);
  client.emit("message", peer, { id: "m1", content: { text: body, attachments: [{ type: "file", name: "a", content: "b" }] } });
  assert.ok(lines[0].length <= 3_000, `the event has ${lines[0].length} chars`);
  assert.match(lines[0], /first 400 of 2900 chars, 1 attachment not shown/);
});

test("read returns attachments, and the event says that there are some", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  client.emit("message", peer, { id: "m1", content: { text: "see file", attachments: [{ type: "file", name: "a.md", content: "тело файла" }] } });
  assert.match(lines[0], /1 attachment.*action=read id=m1/);
  assert.match((await intercom.read({ id: "m1" })).text, /see file\n\n--- file: a\.md\nтело файла$/);
});

// A burst shares one batch, so the cut can hide a whole header with its id.
test("read without an id lists the held messages, newest first", async () => {
  const { intercom, client } = setup();
  await intercom.start();
  client.emit("message", peer, { id: "m1", content: { text: "one" } });
  client.emit("message", peer, { id: "m2", content: { text: "второе" } });
  const got = await intercom.read();
  assert.deepEqual(got.messages.map((m) => [m.id, m.from, m.chars]), [["m2", "pi-1", 6], ["m1", "pi-1", 3]]);
});

test("read keeps the last 100 messages and says so for an unknown id", async () => {
  const { intercom, client } = setup();
  await intercom.start();
  for (let i = 0; i <= 100; i += 1) client.emit("message", peer, { id: `m${i}`, content: { text: "x" } });
  assert.equal((await intercom.read({ id: "m1" })).ok, true);
  const gone = await intercom.read({ id: "m0" });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /last 100.*resend/);
});

test("an inbound ask is marked as one that waits for a replyTo answer", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  client.emit("message", peer, { id: "m3", expectsReply: true, content: { text: "which branch?" } });
  assert.match(lines[0], /msg=m3 ask \(answer with replyTo\):/);
});

test("an inbound reply names the message it answers", async () => {
  const { intercom, client, lines } = setup();
  await intercom.start();
  client.emit("message", peer, { id: "m2", replyTo: "m1", content: { text: "yes" } });
  assert.match(lines[0], /msg=m2 replyTo=m1:/);
});

test("send passes text and replyTo and returns the delivery", async () => {
  const { intercom, client } = setup();
  await intercom.start();
  const result = await intercom.send({ to: "pi-1", text: "task", replyTo: "m9" });
  assert.deepEqual(client.sent[0], { to: "pi-1", text: "task", replyTo: "m9" });
  assert.equal(result.ok, true);
  assert.equal(result.delivery, "socket_delivered");
  assert.equal(result.messageId, "msg-1");
});

test("a send without a reply within the deadline reports once, with the peer status", async () => {
  const { intercom, client, lines, timers } = setup();
  await intercom.start();
  client.sessions = [{ ...peer, status: "idle", cwd: "/w" }];
  await intercom.send({ to: "pi-1", text: "task" });
  assert.deepEqual(timers.delays(), [60_000]);
  await timers.fire(60_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /no message from pi-1 within 60 s after msg=msg-1; its status: idle/);
  assert.equal(timers.count(), 0);
});

test("a message from the target clears its deadline", async () => {
  const { intercom, client, lines, timers } = setup();
  await intercom.start();
  await intercom.send({ to: "pi-1", text: "task" });
  client.emit("message", peer, { id: "m1", content: { text: "[V2] ACK" } });
  assert.equal(timers.count(), 0);
  await timers.fire(60_000);
  assert.equal(lines.length, 1);
});

test("a target named by id prefix is cleared by a message from that id", async () => {
  const { intercom, client, timers } = setup();
  await intercom.start();
  await intercom.send({ to: "01a20ddf", text: "task" });
  client.emit("message", peer, { id: "m1", content: { text: "ok" } });
  assert.equal(timers.count(), 0);
});

test("deadline matching follows the broker: any-case name and a short id prefix", async () => {
  const { intercom, client, timers } = setup();
  await intercom.start();
  await intercom.send({ to: "PI-1", text: "task" });
  await intercom.send({ to: "01a", text: "task" });
  client.emit("message", peer, { id: "m1", content: { text: "ok" } });
  assert.equal(timers.count(), 0);
});

test("a target resolved through the roster is cleared only by that session", async () => {
  const { intercom, client, timers } = setup();
  await intercom.start();
  client.sessions = [{ ...peer, status: "idle" }, { id: "cafe0000-1111", name: "other" }];
  await intercom.send({ to: "pi-1", text: "task" });
  client.emit("message", { id: "cafe0000-1111", name: "other" }, { id: "x", content: { text: "unrelated" } });
  assert.equal(timers.count(), 1);
  client.emit("message", peer, { id: "m1", content: { text: "ok" } });
  assert.equal(timers.count(), 0);
});

test("expect_reply_s 0 arms no deadline, and a per-send value overrides the default", async () => {
  const { intercom, timers } = setup();
  await intercom.start();
  await intercom.send({ to: "pi-1", text: "fyi", expect_reply_s: 0 });
  assert.equal(timers.count(), 0);
  await intercom.send({ to: "pi-1", text: "task", expect_reply_s: 5 });
  assert.deepEqual(timers.delays(), [5_000]);
});

test("a failed send arms no deadline and returns the reason", async () => {
  const { intercom, client, timers } = setup();
  await intercom.start();
  client.send = async () => ({ delivered: false, delivery: "failed", code: "E_REPLY_TARGET", reason: "no pending ask" });
  const result = await intercom.send({ to: "pi-1", text: "x", replyTo: "nope" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "E_REPLY_TARGET");
  assert.equal(timers.count(), 0);
});

test("list marks a pi-subagents child by its subagent- id", async () => {
  const { intercom, client } = setup();
  await intercom.start();
  client.sessions = [{ id: "subagent-worker-run1-1", name: "review the diff", model: "m", status: "idle", cwd: "/w", lastActivity: Date.now() }];
  const result = await intercom.list();
  assert.equal(result.sessions[0].child, true);
});

test("list returns full ids, model, idle time, context, the unnamed flag and the pool", async () => {
  delete process.env.PI_INTERCOM_SCOPE_ID;
  const { intercom, client } = setup();
  await intercom.start();
  client.sessions = [
    { ...peer, status: "thinking", cwd: "/w", model: "m-1", lastActivity: Date.now() - 12_500, contextPct: 41 },
    { id: "ffff0000-1111", name: "subagent-chat-ab", runtimeFallbackAlias: true, status: "idle" },
    { id: client.sessionId, name: "claude-test" },
  ];
  const result = await intercom.list();
  assert.equal(result.self, "claude-test");
  assert.equal(result.pool, "default");
  assert.equal(result.sessions.length, 2);
  assert.deepEqual(result.sessions[0], { id: peer.id, name: "pi-1", model: "m-1", status: "thinking", cwd: "/w", idle_s: 12, contextPct: 41, unnamed: false, child: false });
  assert.deepEqual(result.sessions[1], { id: "ffff0000-1111", name: "subagent-chat-ab", model: null, status: "idle", cwd: null, idle_s: null, contextPct: null, unnamed: true, child: false });
});

test("pool without a name generates one, reconnects under it and returns the join line", async () => {
  delete process.env.PI_INTERCOM_SCOPE_ID;
  const { intercom, client } = setup();
  await intercom.start();
  client.sessions = [{ ...peer, status: "idle" }];
  const result = await intercom.pool({});
  assert.equal(result.ok, true);
  assert.match(result.pool, /^pool-[0-9a-z]{4}$/);
  assert.equal(result.join, `/intercom-pool ${result.pool}`);
  assert.equal(result.self, "claude-test");
  assert.equal(result.sessions.length, 1);
  assert.equal(client.disconnects, 1);
  assert.deepEqual(client.scopes, [undefined, result.pool]);
  assert.deepEqual(client.connectIds, [undefined, "own-session-1"]);
});

test("pool with a name joins it, and `default` leaves it", async () => {
  delete process.env.PI_INTERCOM_SCOPE_ID;
  const { intercom, client } = setup();
  await intercom.start();
  const joined = await intercom.pool({ name: "  team.a_1-x " });
  assert.equal(joined.ok, true);
  assert.equal(joined.pool, "team.a_1-x");
  assert.equal(client.scopes.at(-1), "team.a_1-x");
  const left = await intercom.pool({ name: "default" });
  assert.equal(left.ok, true);
  assert.equal(left.pool, "default");
  assert.equal(left.join, "/intercom-pool default");
  assert.equal(client.scopes.at(-1), undefined);
  assert.equal("PI_INTERCOM_SCOPE_ID" in process.env, false);
  assert.equal(client.disconnects, 2);
});

test("an invalid pool name is refused and touches neither the environment nor the connection", async () => {
  process.env.PI_INTERCOM_SCOPE_ID = "keep";
  const { intercom, client } = setup();
  await intercom.start();
  for (const bad of ["a b", "x/y", "a".repeat(65), "é"]) {
    const result = await intercom.pool({ name: bad });
    assert.equal(result.ok, false);
    assert.match(result.error, /pool name/);
  }
  assert.equal(process.env.PI_INTERCOM_SCOPE_ID, "keep");
  assert.equal(client.connects.length, 1);
  assert.equal(client.disconnects, 0);
});

test("pool reports a failed reconnect and the retry loop continues", async () => {
  const { intercom, client, timers } = setup();
  await intercom.start();
  client.failConnects = 1;
  const result = await intercom.pool({ name: "p1" });
  assert.equal(result.ok, false);
  assert.match(result.error, /broker unavailable/);
  assert.equal(timers.count(), 1);
});

test("pool is off without an intercom config", async () => {
  const { intercom } = setup({ config: {} });
  const result = await intercom.pool({ name: "p1" });
  assert.equal(result.ok, false);
  assert.match(result.error, /not configured/);
  assert.notEqual(process.env.PI_INTERCOM_SCOPE_ID, "p1");
});

test("the pool variable does not reach pi_dispatch children", () => {
  const env = buildChildEnv({ PI_INTERCOM_SCOPE_ID: "pool-x", PATH: "/bin" });
  assert.equal("PI_INTERCOM_SCOPE_ID" in env, false);
  assert.equal(env.PATH, "/bin");
});

test("a lost broker is announced once and the client reconnects with backoff", async () => {
  const client = new FakeClient();
  const { intercom, lines, timers } = setup({ client });
  await intercom.start();
  client.failConnects = 1;
  client.emit("disconnected", new Error("socket closed"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /intercom: lost the broker/);
  assert.deepEqual(timers.delays(), [2_000]);
  await timers.fire(2_000);
  assert.deepEqual(timers.delays(), [4_000]);
  await timers.fire(4_000);
  assert.equal(client.connects.length, 3);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /intercom: reconnected as claude-test/);
});

test("a failed start is reported, not thrown, and retried", async () => {
  const client = new FakeClient({ failConnects: 1 });
  const { intercom, lines, timers } = setup({ client });
  await intercom.start();
  assert.match(lines[0], /intercom: lost the broker|intercom: could not reach the broker/);
  assert.deepEqual(timers.delays(), [2_000]);
  await timers.fire(2_000);
  assert.equal(client.connects.length, 2);
});

test("a reconnect keeps the broker id peers may address", async () => {
  const client = new FakeClient();
  const { intercom, timers } = setup({ client });
  await intercom.start();
  client.emit("disconnected", new Error("socket closed"));
  await timers.fire(2_000);
  assert.deepEqual(client.connectIds, [undefined, "own-session-1"]);
});

test("close during a pending client load leaves no connection behind", async () => {
  const client = new FakeClient();
  let release;
  const lines = [];
  const intercom = createIntercom({
    config: CONFIG, notifier: { broadcast: (l) => lines.push(l) },
    clientFactory: () => new Promise((resolve) => { release = () => resolve(client); }),
    setTimer: () => 0, clearTimer: () => {}, log: () => {},
  });
  const started = intercom.start();
  await intercom.close();
  release();
  await started;
  assert.equal(client.connects.length, 0);
});

test("close clears deadlines and disconnects", async () => {
  const { intercom, client, timers } = setup();
  await intercom.start();
  await intercom.send({ to: "pi-1", text: "task" });
  await intercom.close();
  assert.equal(timers.count(), 0);
  assert.equal(client.disconnects, 1);
  client.emit("disconnected", new Error("closed"));
  assert.equal(timers.count(), 0);
});

test("loadConfig keeps a valid intercom block and drops an invalid one", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-delegate-intercom-"));
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ intercom: { modules: "/m", agent_dir: "/a", ack_timeout_s: 30 } }));
  assert.deepEqual(loadConfig(file).intercom, { modules: "/m", agent_dir: "/a", name: null, ack_timeout_s: 30 });
  writeFileSync(file, JSON.stringify({ intercom: { modules: "/m" } }));
  assert.equal(loadConfig(file).intercom, null);
  writeFileSync(file, JSON.stringify({}));
  assert.equal(loadConfig(file).intercom, null);
  writeFileSync(file, JSON.stringify({ intercom: { modules: "/m", agent_dir: "/a", ack_timeout_s: null } }));
  assert.equal(loadConfig(file).intercom.ack_timeout_s, 60);
});

test("saveConfig keeps a hand-written intercom block, even one that does not validate yet", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-delegate-intercom-"));
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ intercom: { modules: "/m" } }));
  saveConfig({ thinking: "low" }, file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).intercom, { modules: "/m" });
  saveConfig({ intercom: { modules: "/m", agent_dir: "/a" } }, file);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).intercom.agent_dir, "/a");
  writeFileSync(file, JSON.stringify({}));
  saveConfig({ thinking: "low" }, file);
  assert.equal("intercom" in JSON.parse(readFileSync(file, "utf8")), false);
});

// A client that behaves like pi-intercom's IntercomClient where races show: connect waits for
// the test to let registration finish, a second connect on a live socket is refused, and a
// disconnect fails a connect that has not registered yet.
class StrictClient extends FakeClient {
  constructor() { super(); this.socket = false; this.pending = []; }
  connect(registration, sessionId) {
    if (this.socket) return Promise.reject(new Error("Already connected"));
    this.socket = true;
    this.connects.push(registration);
    this.scopes.push(process.env.PI_INTERCOM_SCOPE_ID);
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve: () => { this.sessionId = sessionId ?? "own-session-1"; resolve(); }, reject });
    });
  }
  register() { for (const p of this.pending.splice(0)) p.resolve(); }
  async disconnect() {
    this.disconnects += 1;
    this.socket = false;
    for (const p of this.pending.splice(0)) p.reject(new Error("Connection closed before registration"));
  }
}

// Lets queued promise callbacks run; the strict client registers whatever is waiting each turn.
async function settle(client, rounds = 20) {
  for (let i = 0; i < rounds; i += 1) { client.register?.(); await new Promise((r) => setImmediate(r)); }
}

test("pool during a start that is still loading the client makes one client in the new pool", async () => {
  const client = new StrictClient();
  let release;
  const gate = new Promise((r) => { release = r; });
  let made = 0;
  const lines = [];
  const timers = fakeTimers();
  const intercom = createIntercom({
    config: CONFIG, notifier: { broadcast: (l) => lines.push(l) },
    clientFactory: async () => { made += 1; await gate; return client; },
    setTimer: timers.set, clearTimer: timers.clear, log: () => {},
  });
  void intercom.start();
  const joined = intercom.pool({ name: "pool-abc" });
  release();
  await settle(client);
  const result = await joined;
  assert.equal(made, 1);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(client.scopes.at(-1), "pool-abc");
  assert.equal(timers.count(), 0);
  assert.deepEqual(lines, []);
});

test("two pool calls at once run one after the other and leave no retry behind", async () => {
  const client = new StrictClient();
  const { intercom, lines, timers } = setup({ client });
  const started = intercom.start();
  await settle(client);
  await started;
  const first = intercom.pool({ name: "pool-a" });
  const second = intercom.pool({ name: "pool-b" });
  await settle(client);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.pool, "pool-a");
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.pool, "pool-b");
  assert.deepEqual(client.scopes, [undefined, "pool-a", "pool-b"]);
  assert.equal(timers.count(), 0);
  assert.deepEqual(lines, []);
});

test("pool waits for a retry that is still connecting, and no stale retry is left", async () => {
  const client = new StrictClient();
  const { intercom, lines, timers } = setup({ client });
  const started = intercom.start();
  await settle(client);
  await started;
  // The broker goes away; the retry timer fires and its connect waits for registration.
  client.socket = false;
  client.emit("disconnected", new Error("broker restarted"));
  const retrying = timers.fire(2_000);
  const joined = intercom.pool({ name: "pool-abc" });
  await settle(client);
  await retrying;
  const result = await joined;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(client.scopes.at(-1), "pool-abc");
  assert.equal(timers.count(), 0);
  const listed = await intercom.list();
  assert.equal(listed.ok, true);
  assert.ok(!lines.some((l) => /Already connected/.test(l)), lines.join("\n"));
});

test("pool drops reply deadlines from the old pool and says how many", async () => {
  const { intercom, lines, timers } = setup();
  await intercom.start();
  await intercom.send({ to: "pi-1", text: "hi" });
  assert.equal(timers.count(), 1);
  const result = await intercom.pool({ name: "pool-abc" });
  assert.equal(result.ok, true);
  assert.equal(result.dropped_reply_deadlines, 1);
  assert.match(result.note, /old pool/);
  assert.equal(timers.count(), 0);
  await timers.fire(60_000);
  assert.ok(!lines.some((l) => /no message from/.test(l)));
});

test("close during a pool switch announces no retry", async () => {
  const client = new StrictClient();
  const { intercom, lines, timers } = setup({ client });
  const started = intercom.start();
  await settle(client);
  await started;
  const joined = intercom.pool({ name: "pool-abc" });
  await new Promise((r) => setImmediate(r));
  await intercom.close();
  await joined;
  assert.ok(!lines.some((l) => /retrying/.test(l)), lines.join("\n"));
  assert.equal(timers.count(), 0);
});

function namedPeer(home, session, socket, sessions = []) {
  const socketPath = socket && join(home, socket);
  if (socketPath && !existsSync(socketPath)) writeFileSync(socketPath, "");
  const client = new FakeClient();
  client.sessions = sessions;
  client.updatePresence = ({ name }) => { client.liveName = name; };
  const lines = [];
  const intercom = createIntercom({
    config: { intercom: { ...CONFIG.intercom, name: null } },
    env: { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: session, CLAUDE_CODE_MESSAGING_SOCKET: socketPath },
    notifier: { broadcast: (line) => lines.push(line) },
    clientFactory: async () => client,
  });
  return { intercom, client, lines };
}

test("a name survives a plugin reload and a restart with the same public session id", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const a = namedPeer(home, "first", "socket-a");
  await a.intercom.start();
  const originalId = a.client.sessionId;
  assert.equal((await a.intercom.rename({ name: "writer" })).ok, true);
  assert.equal(a.client.liveName, "writer");
  assert.equal(a.client.sessionId, originalId);
  await a.intercom.close();
  for (const [session, socket] of [["reload", "socket-a"], ["first", "socket-b"], ["reload2", "socket-b"]]) {
    const { intercom } = namedPeer(home, session, socket);
    await intercom.start();
    assert.equal((await intercom.list()).self, "writer");
    await intercom.close();
  }
  for (const other of [namedPeer(home, "other", "other"), namedPeer(mkdtempSync(join(tmpdir(), "peer-")), "first", "socket-a")]) {
    await other.intercom.start();
    assert.notEqual((await other.intercom.list()).self, "writer");
    await other.intercom.close();
  }
});

test("a rename refuses live names and ids, and rolls back a race without saving it", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const { intercom, client } = namedPeer(home, "first", "socket-a", [peer]);
  await intercom.start();
  assert.equal((await intercom.rename({ name: "writer" })).ok, true);
  for (const name of ["PI-1", peer.id, "", "a\nb", "x".repeat(65)]) {
    assert.equal((await intercom.rename({ name })).ok, false);
    assert.equal(client.liveName, "writer");
  }
  let calls = 0;
  client.listSessions = async () => ++calls === 1 ? [] : [peer];
  const result = await intercom.rename({ name: "pi-1" });
  assert.equal(result.ok, false);
  assert.match(result.error, /in use/);
  assert.equal(client.liveName, "writer");
  assert.equal((await intercom.list()).self, "writer");
  await intercom.close();
  const again = namedPeer(home, "first", "socket-b", [{ ...peer, name: "Writer" }]);
  await again.intercom.start();
  assert.notEqual((await again.intercom.list()).self, "writer");
  assert.match(again.lines.join(" "), /writer.*in use/i);
  await again.intercom.close();
});

test("Claude has no activity signal, even from an older peer", async () => {
  const { intercom, client, lines, timers } = setup();
  await intercom.start();
  assert.equal(client.connects[0].status, "unknown");
  client.sessions = [{ ...peer, model: "claude-code", status: "idle", lastActivity: 10 }];
  const [other] = (await intercom.list()).sessions;
  assert.equal(other.status, "unknown");
  assert.equal(other.idle_s, null);
  await intercom.send({ to: peer.name, text: "ready?" });
  await timers.fire(60_000);
  assert.match(lines[0], /status: unknown/);
});

test("receipt follows retention and precedes notification, even for a preview", async () => {
  const { intercom, client, lines } = setup();
  let retained;
  const receipts = [];
  client.sendMessageReceipt = (receipt) => {
    retained = intercom.read({ id: receipt.messageId });
    receipts.push([receipt, lines.length]);
  };
  await intercom.start();
  assert.equal(client.connects[0].acknowledgesReceipts, true);
  const text = "x".repeat(650);
  client.emit("message", peer, { id: "long", content: { text } });
  assert.ok((await retained).text.endsWith(text));
  const [[receipt, before]] = receipts;
  assert.equal(before, 0);
  assert.equal(receipt.messageId, "long");
  assert.equal(receipt.status, "receiver_received");
  assert.ok(Number.isFinite(receipt.timestamp));
  assert.equal(lines.length, 1);
  client.sendMessageReceipt = () => { throw new Error("gone"); };
  client.emit("message", peer, { id: "short", content: { text: "ok" } });
  assert.equal(lines.length, 2);
});

test("send distinguishes a separate receipt, an old receiver and missing proof without resending", async () => {
  const { intercom, client } = setup();
  client.sendMessageReceipt = () => {};
  await intercom.start();
  let sends = 0;
  client.send = async (_, options) => {
    const id = options.messageId ?? `sent-${sends}`;
    const receipt = (messageId) => client.emit("message_receipt", peer, { messageId, status: "receiver_received", timestamp: Date.now() });
    sends++;
    if (sends === 1) receipt(id);
    if (sends === 2) setImmediate(() => receipt(id));
    if (sends === 3) receipt("other");
    if (sends === 4) return { id, delivered: false, delivery: "unknown", code: "E_RECEIPT_TIMEOUT" };
    return { id, delivered: true, delivery: "socket_delivered" };
  };
  const send = () => intercom.send({ to: peer.name, text: "test", expect_reply_s: 0 });
  assert.equal((await send()).receipt, "receiver_received");
  assert.equal((await send()).receipt, "receiver_received");
  assert.equal((await send()).receipt, "unconfirmed");
  const missing = await send();
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "E_RECEIPT_TIMEOUT");
  assert.equal(missing.receipt, "unconfirmed");
  assert.equal(sends, 4);
});

test("a new name set after reload replaces the name for the original session", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  for (const [id, name] of [["original", "before"], ["reload", "after"]]) {
    const { intercom } = namedPeer(home, id, "same-socket");
    await intercom.start();
    assert.equal((await intercom.rename({ name })).saved, true);
    await intercom.close();
  }
  const { intercom } = namedPeer(home, "original", "new-socket");
  await intercom.start();
  assert.equal((await intercom.list()).self, "after");
  await intercom.close();
});

test("a fast reply still clears the deadline while send waits for a receipt", async () => {
  const { intercom, client, timers } = setup();
  client.sendMessageReceipt = () => {};
  await intercom.start();
  client.send = async (_, { messageId }) => {
    setImmediate(() => {
      client.emit("message", peer, { id: "reply", content: { text: "answer" } });
      client.emit("message_receipt", peer, { messageId, status: "receiver_received" });
    });
    return { id: messageId, delivered: true, delivery: "socket_delivered" };
  };
  assert.equal((await intercom.send({ to: peer.name, text: "hello" })).receipt, "receiver_received");
  assert.equal(timers.count(), 0);
});

test("a session without identity keys changes only its live name", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const { intercom } = namedPeer(home);
  await intercom.start();
  assert.deepEqual(await intercom.rename({ name: "temporary" }), { ok: true, self: "temporary", saved: false });
  await intercom.close();
  const next = namedPeer(home);
  await next.intercom.start();
  assert.notEqual(next.intercom.name, "temporary");
  await next.intercom.close();
});

test("a conflicting generated name also warns and leaves the original peer visible", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const original = { ...peer, name: intercomName({}, {}) };
  const { intercom } = namedPeer(home, undefined, undefined, [original]);
  await intercom.start();
  const listed = await intercom.list();
  assert.match(listed.warning, /already in use/);
  assert.notEqual(listed.self, original.name);
  assert.equal(listed.sessions[0].id, original.id);
  await intercom.close();
});

test("a reload waits for the previous registration to leave before warning", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const first = namedPeer(home, "first", "socket");
  await first.intercom.start();
  await first.intercom.rename({ name: "writer" });
  await first.intercom.close();
  const { intercom, client, lines } = namedPeer(home, "reload", "socket");
  let calls = 0;
  client.listSessions = async () => ++calls === 1 ? [{ ...peer, name: "writer" }] : [];
  await intercom.start();
  assert.equal(intercom.name, "writer");
  assert.deepEqual(lines, []);
  await intercom.close();
});

test("a reused socket loses its old name until the public id refreshes the record", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const first = namedPeer(home, "first", "socket");
  await first.intercom.start();
  await first.intercom.rename({ name: "writer" });
  await first.intercom.close();
  const records = join(home, "pi-delegate", "intercom-names");
  for (const file of readdirSync(records)) utimesSync(join(records, file), 1, 1);
  utimesSync(join(home, "socket"), 2, 2);
  const other = namedPeer(home, "other", "socket");
  await other.intercom.start();
  assert.notEqual(other.intercom.name, "writer");
  await other.intercom.close();
  for (const id of ["first", "reload"]) {
    const { intercom } = namedPeer(home, id, "socket");
    await intercom.start();
    assert.equal(intercom.name, "writer");
    await intercom.close();
  }
});

test("a missing socket leaves only the public id for recovery", async () => {
  const home = mkdtempSync(join(tmpdir(), "peer-"));
  const a = namedPeer(home, "first", "socket");
  await a.intercom.start();
  await a.intercom.rename({ name: "writer" });
  await a.intercom.close();
  const b = namedPeer(home, "other", "socket");
  const c = namedPeer(home, "first", "socket");
  unlinkSync(join(home, "socket"));
  await b.intercom.start();
  assert.notEqual(b.intercom.name, "writer");
  await b.intercom.close();
  await c.intercom.start();
  assert.equal(c.intercom.name, "writer");
  await c.intercom.close();
});

test("receipt failures tell the sender to check with the peer before resending", async () => {
  const { intercom, client } = setup();
  await intercom.start();
  for (const code of ["E_RECEIPT_TIMEOUT", "E_RECEIVER_DISCONNECTED"]) {
    client.send = async () => ({ id: "sent", delivered: false, delivery: "unknown", code });
    const result = await intercom.send({ to: peer.name, text: "hello" });
    assert.equal(result.code, code);
    assert.match(result.warning, /may have arrived.*ask the peer before resending/i);
  }
});
