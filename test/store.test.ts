import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, readdirSync, unlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, ResolveError, type StoreOptions } from "../src/store.ts";

const testHomes: string[] = [];

afterEach(() => {
  for (const home of testHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeStore(options: StoreOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), "agent-intercom-test-"));
  testHomes.push(home);
  const store = new Store({ home, ...options });
  return { home, store };
}

test("register and list sessions, then end one", async () => {
  const { store } = makeStore();
  const a = await store.registerSession({ tool: "pi", label: "alpha" });
  const b = await store.registerSession({ tool: "codex", label: "beta" });
  const sessions = await store.listSessions();
  assert.equal(sessions.length, 2);
  assert.ok(sessions.every((s) => s.live));

  await store.endSession(a.id);
  const after = await store.listSessions();
  const ended = after.find((s) => s.id === a.id);
  const live = after.find((s) => s.id === b.id);
  assert.ok(ended?.endedAt);
  assert.equal(ended?.live, false);
  assert.equal(live?.live, true);
});

test("legacy session records retain their end time and remain addressable", async () => {
  const { home, store } = makeStore();
  const session = await store.registerSession({ tool: "pi", label: "old" });
  const lastSeenAt = new Date().toISOString();
  writeFileSync(join(home, "sessions", session.id + ".json"),
    JSON.stringify({ ...session, status: "ended", lastSeenAt }));
  const expected = { ...session, endedAt: lastSeenAt };
  assert.deepEqual(await store.getSession(session.id), expected);
  assert.equal((await store.resolveTarget(session.id)).endedAt, lastSeenAt);
  assert.equal((await store.resolveTarget("old")).endedAt, lastSeenAt);
  assert.deepEqual((await store.sessionPage()).items, []);
  assert.deepEqual((await store.sessionPage({ all: true })).items, [{ ...expected, live: false }]);
  assert.equal(await store.getSession("../outside"), undefined);
});

test("send and read a message, then mark it read", async () => {
  const { store } = makeStore();
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "claude-code", label: "beta" });

  const sent = await store.sendMessage(from, to, "hello from pi");
  assert.equal(await store.unreadCount(to.id), 1);

  const unread = await store.inbox(to.id);
  assert.equal(unread.items.length, 1);
  assert.equal(unread.items[0].body, "hello from pi");
  assert.equal(unread.items[0].fromLabel, "alpha");
  assert.equal(unread.nextCursor, null);
  assert.equal((await store.inbox(to.id)).items.length, 1, "inbox listing does not consume");

  const { marked, notFound } = await store.markRead(to.id, [sent.id]);
  assert.deepEqual(marked, [sent.id]);
  assert.deepEqual(notFound, []);
  assert.equal(await store.unreadCount(to.id), 0);

  const again = await store.markRead(to.id, [sent.id]);
  assert.deepEqual(again.alreadyRead, [sent.id]);
});

test("resolveTarget rejects ambiguous tool names and accepts ids and prefixes", async () => {
  const { store } = makeStore();
  await store.registerSession({ tool: "pi", label: "one" });
  await store.registerSession({ tool: "pi", label: "two" });
  const sessions = await store.listSessions();

  await assert.rejects(store.resolveTarget("pi"), ResolveError);

  const target = await store.resolveTarget(sessions[0].id);
  assert.equal(target.id, sessions[0].id);

  const prefixed = await store.resolveTarget(sessions[0].id.slice(0, 9));
  assert.equal(prefixed.id, sessions[0].id);

  await assert.rejects(store.resolveTarget("no-such-session"), ResolveError);
});

test("waitForMessages returns a message sent during the wait", async () => {
  const { store } = makeStore();
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "codex", label: "beta" });

  setTimeout(() => {
    void store.sendMessage(from, to, "late hello");
  }, 100);

  const result = await store.waitForMessages(to.id, { timeoutSeconds: 2, pollMs: 20 });
  assert.equal(result.timedOut, false);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].body, "late hello");
});

test("waitForMessages returns unread that arrived before the wait without blocking", async () => {
  const { store } = makeStore();
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "codex", label: "beta" });
  await store.sendMessage(from, to, "early reply");

  const started = Date.now();
  const result = await store.waitForMessages(to.id, { timeoutSeconds: 5, pollMs: 20 });
  assert.ok(Date.now() - started < 1000, "should not wait for the timeout");
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.messages.map((m) => m.body), ["early reply"]);
});

test("waitForMessages blocks once existing unread has been marked read", async () => {
  const { store } = makeStore();
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "codex", label: "beta" });
  const handled = await store.sendMessage(from, to, "handled");
  await store.markRead(to.id, [handled.id]);

  const result = await store.waitForMessages(to.id, { timeoutSeconds: 1, pollMs: 20 });
  assert.equal(result.timedOut, true);
  assert.deepEqual(result.messages, []);
});

test("waitForMessages with a sender filter ignores unread from others", async () => {
  const { store } = makeStore();
  const other = await store.registerSession({ tool: "pi", label: "other" });
  const peer = await store.registerSession({ tool: "claude-code", label: "peer" });
  const me = await store.registerSession({ tool: "codex", label: "me" });
  await store.sendMessage(other, me, "unrelated");

  setTimeout(() => {
    void store.sendMessage(peer, me, "the reply");
  }, 100);

  const result = await store.waitForMessages(me.id, { timeoutSeconds: 2, pollMs: 20, with: "peer" });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.messages.map((m) => m.body), ["the reply"]);
});

test("waitForMessages times out without new messages", async () => {
  const { store } = makeStore();
  const to = await store.registerSession({ tool: "codex", label: "beta" });
  const result = await store.waitForMessages(to.id, { timeoutSeconds: 1, pollMs: 20 });
  assert.equal(result.timedOut, true);
  assert.deepEqual(result.messages, []);
  assert.equal(result.nextCursor, null);
});

test("only the recipient stores a message, with a read directory on first use", async () => {
  const { home, store } = makeStore();
  const a = await store.registerSession({ tool: "pi", label: "a" });
  const b = await store.registerSession({ tool: "pi", label: "b" });
  assert.deepEqual(readdirSync(join(home, "inbox", b.id)), []);
  assert.deepEqual(readdirSync(join(home, "read")), []);
  const message = await store.sendMessage(a, b, "hi");
  assert.equal(existsSync(join(home, "sent")), false);
  assert.deepEqual(readdirSync(join(home, "inbox", b.id)), [message.id + ".json"]);
  assert.deepEqual((await store.history(a.id, b.id)).items, [message]);
  await store.markRead(b.id, [message.id]);
  assert.deepEqual(readdirSync(join(home, "read")), [b.id]);
  assert.deepEqual((await store.history(a.id, b.id)).items, [message]);
  assert.deepEqual((await store.history(b.id, a.id)).items, [message]);
});

test("history deduplicates legacy sent copies and retains sender-only history", async () => {
  const { home, store } = makeStore();
  const a = await store.registerSession({ tool: "pi", label: "a" });
  const b = await store.registerSession({ tool: "pi", label: "b" });
  const message = await store.sendMessage(a, b, "old");
  const original = join(home, "inbox", b.id, message.id + ".json");
  const legacy = join(home, "sent", a.id);
  mkdirSync(legacy, { recursive: true });
  copyFileSync(original, join(legacy, message.id + ".json"));
  assert.deepEqual((await store.history(a.id, b.id)).items, [message]);
  unlinkSync(original);
  assert.deepEqual((await store.history(a.id, b.id)).items, [message]);
});

test("history shows both directions between two sessions", async () => {
  const { store } = makeStore();
  const a = await store.registerSession({ tool: "pi", label: "alpha" });
  const b = await store.registerSession({ tool: "codex", label: "beta" });
  await store.sendMessage(a, b, "question");
  await store.sendMessage(b, a, "answer");

  const history = await store.history(a.id, b.id);
  assert.deepEqual(history.items.map((m) => m.body), ["question", "answer"]);
});

const day = 86_400_000;
const week = 7 * day;

test("read and unread mail expire seven days after sending, even in active inboxes", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now });
  const a = await store.registerSession({ tool: "pi", label: "sender" });
  const b = await store.registerSession({ tool: "codex", label: "recipient" });
  const read = await store.sendMessage(a, b, "read later");
  const unread = await store.sendMessage(a, b, "unread");
  now += week - 1;
  await store.markRead(b.id, [read.id]);
  const recent = await store.sendMessage(a, b, "recent");
  await store.prune();
  assert.deepEqual((await store.getMessages(b.id, [read.id, unread.id])).found, [read, unread]);
  now++;
  await store.prune();
  assert.deepEqual((await store.inbox(b.id)).items, [recent]);
  assert.deepEqual((await store.history(a.id, b.id)).items, [recent]);
  assert.equal(existsSync(join(home, "read", b.id)), false);
});

test("prune skips message reads once mailbox ownership accounts for all candidates", async (t) => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now });
  const a = await store.registerSession({ tool: "pi", label: "sender" });
  const b = await store.registerSession({ tool: "pi", label: "recipient" });
  await store.sendMessage(a, b, "expires");
  await store.endSession(b.id);
  now += day;
  const recent = await store.sendMessage(a, b, "retained");
  now += 6 * day;

  const reads = t.mock.method(fs, "readFile");
  syncBuiltinESMExports();
  try {
    await store.prune();
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
  const inbox = join(home, "inbox", b.id);
  assert.deepEqual(readdirSync(inbox), [recent.id + ".json"]);
  assert.ok(await store.getSession(b.id));
  assert.ok(!reads.mock.calls.some(({ arguments: [path] }) => String(path).startsWith(inbox)));
});

test("message IDs and creation timestamps share the same clock reading", async () => {
  let now = Date.now();
  const { store } = makeStore({ now: () => now++ });
  const me = await store.registerSession({ tool: "pi", label: "me" });
  const message = await store.sendMessage(me, me, "timestamp");
  assert.equal(Number.parseInt(message.id.split("-")[0], 36), Date.parse(message.createdAt));
});

test("unrecognized message filenames fall back to createdAt even without expired sessions", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now });
  const me = await store.registerSession({ tool: "pi", label: "me" });
  const message = await store.sendMessage(me, me, "legacy");
  const dir = join(home, "inbox", me.id);
  const path = join(dir, "000000001-legacy.json");
  writeFileSync(path, JSON.stringify({ ...message, id: "000000001-legacy" }));
  unlinkSync(join(dir, message.id + ".json"));
  now += week - 1;
  await store.prune();
  assert.ok(existsSync(path));
  now++;
  await store.prune();
  assert.equal(existsSync(path), false);
});

test("temporary files share the seven-day cutoff", async () => {
  let now = Math.floor(Date.now() / 1000) * 1000;
  const { home, store } = makeStore({ now: () => now });
  await store.init();
  const path = join(home, "tmp", "abandoned.tmp");
  writeFileSync(path, "partial");
  utimesSync(path, new Date(now), new Date(now));
  now += week - 1;
  await store.prune();
  assert.ok(existsSync(path));
  now++;
  await store.prune();
  assert.equal(existsSync(path), false);
});

test("prune removes only expired sessions and keeps live inboxes and legacy senders", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now });
  const live = await store.registerSession({ tool: "pi", label: "live" });
  const ended = await store.registerSession({ tool: "pi", label: "ended" });
  for (const session of [live, ended]) {
    mkdirSync(join(home, "sent", session.id), { recursive: true });
    mkdirSync(join(home, "read", session.id));
  }
  await store.endSession(ended.id);
  now += week - 1;
  await store.prune();
  assert.ok(await store.getSession(ended.id));
  assert.deepEqual(readdirSync(join(home, "read")), []);
  assert.deepEqual(readdirSync(join(home, "sent")), [live.id]);
  now++;
  await store.prune();
  assert.equal(await store.getSession(ended.id), undefined);
  assert.deepEqual(await store.getSession(live.id), live);
  assert.deepEqual(readdirSync(join(home, "inbox")), [live.id]);
});

test("a crash starts the grace period at detection, not registration", async () => {
  let now = Date.now();
  let alive = true;
  const { store } = makeStore({ now: () => now, pidAlive: () => alive });
  const session = await store.registerSession({ tool: "pi", label: "crash" });
  now += 10 * day;
  alive = false;
  await store.prune();
  const detected = new Date(now).toISOString();
  assert.equal((await store.getSession(session.id))?.endedAt, detected);
  now += week - 1;
  await store.prune();
  assert.equal((await store.getSession(session.id))?.endedAt, detected);
  now++;
  await store.prune();
  assert.equal(await store.getSession(session.id), undefined);
});

test("newer messages preserve an ended recipient until the messages expire", async () => {
  let now = Date.now();
  const { store } = makeStore({ now: () => now });
  const a = await store.registerSession({ tool: "pi", label: "sender" });
  const b = await store.registerSession({ tool: "pi", label: "recipient" });
  await store.endSession(b.id);
  now += day;
  const message = await store.sendMessage(a, b, "keep recipient");
  now += 6 * day;
  await store.prune();
  assert.deepEqual((await store.history(a.id, "recipient")).items, [message]);
  await store.markRead(b.id, [message.id]);
  await store.prune();
  assert.deepEqual((await store.history(a.id, "recipient")).items, [message]);
  now += day;
  await store.prune();
  assert.equal(await store.getSession(b.id), undefined);
});

test("retained messages protect the sender but not unrelated expired sessions", async () => {
  let now = Date.now();
  const { store } = makeStore({ now: () => now });
  const sender = await store.registerSession({ tool: "pi", label: "sender" });
  const receiver = await store.registerSession({ tool: "pi", label: "receiver" });
  const other = await store.registerSession({ tool: "pi", label: "other" });
  await store.endSession(sender.id);
  await store.endSession(other.id);
  now += day;
  const message = await store.sendMessage(sender, receiver, "keep sender");
  now += 6 * day;
  await store.prune();
  assert.deepEqual((await store.history(receiver.id, sender.id)).items, [message]);
  assert.equal(await store.getSession(other.id), undefined);
});

test("legacy sent copies protect both participants and expire by original send time", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now });
  const a = await store.registerSession({ tool: "pi", label: "a" });
  const b = await store.registerSession({ tool: "pi", label: "b" });
  await store.endSession(a.id);
  await store.endSession(b.id);
  now += day;
  const message = await store.sendMessage(a, b, "legacy");
  const dir = join(home, "sent", a.id);
  mkdirSync(dir, { recursive: true });
  const copy = join(dir, message.id + ".json");
  writeFileSync(copy, JSON.stringify(message));
  unlinkSync(join(home, "inbox", b.id, message.id + ".json"));
  now += week - 1;
  await store.prune();
  assert.equal((await store.listSessions()).length, 2);
  now++;
  await store.prune();
  assert.deepEqual(await store.listSessions(), []);
  assert.equal(existsSync(dir), false);
});

test("incomplete message references postpone session deletion", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now });
  const a = await store.registerSession({ tool: "pi", label: "a" });
  const b = await store.registerSession({ tool: "pi", label: "b" });
  await store.endSession(a.id);
  now += week;
  const path = join(home, "inbox", b.id, "broken.json");
  for (const data of ["{", "{}"]) {
    writeFileSync(path, data);
    await store.prune();
    assert.ok(await store.getSession(a.id));
  }
  unlinkSync(path);
  await store.prune();
  assert.equal(await store.getSession(a.id), undefined);
});

test("concurrent pruning and reading preserve every delivered message", async () => {
  const { home, store } = makeStore();
  const other = new Store({ home });
  const a = await store.registerSession({ tool: "pi", label: "a" });
  const b = await store.registerSession({ tool: "pi", label: "b" });
  const first = await store.sendMessage(a, b, "first");
  const [, result, second] = await Promise.all([
    other.prune(), store.markRead(b.id, [first.id]), store.sendMessage(a, b, "second"),
  ]);
  assert.deepEqual(result.marked, [first.id]);
  assert.deepEqual((await store.inbox(b.id)).items, [second]);
  assert.deepEqual((await store.getMessages(b.id, [first.id, second.id])).found, [first, second]);
});

test("liveness reflects whether the session pid exists", async () => {
  const { store } = makeStore();
  const { execFileSync } = await import("node:child_process");
  const alive = await store.registerSession({ tool: "pi", label: "alive" });
  const deadChild = execFileSync(process.execPath, ["-e", "process.exit(0)"]);
  void deadChild;
  // Register a session pinned to a pid we know is gone: spawn, wait, then reuse.
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setImmediate(() => {})"]);
  const deadPid = child.pid;
  await new Promise((resolve) => child.on("exit", resolve));
  const dead = await store.registerSession({ tool: "pi", label: "dead", pid: deadPid });

  const sessions = await store.listSessions();
  assert.equal(sessions.find((s) => s.id === alive.id)?.live, true);
  assert.equal(sessions.find((s) => s.id === dead.id)?.live, false);
});

test("toLocalIso renders a local offset and round-trips", async () => {
  const { toLocalIso } = await import("../src/store.ts");
  const rendered = toLocalIso("2026-12-01T00:00:00.000Z");
  assert.match(rendered, /[+-]\d{2}:\d{2}$/);
  assert.equal(Date.parse(rendered), Date.parse("2026-12-01T00:00:00.000Z"));
});

test("setLabel renames the session and rejects invalid labels", async () => {
  const { store } = makeStore();
  const session = await store.registerSession({ tool: "pi", label: "old-name" });
  const updated = await store.setLabel(session.id, "review");
  assert.equal(updated.label, "review");
  const fetched = await store.getSession(session.id);
  assert.equal(fetched?.label, "review");

  await assert.rejects(store.setLabel(session.id, "   "), /1-64/);
  await assert.rejects(store.setLabel(session.id, "bad\nlabel"), /control/);
});

test("getMessages finds messages by id across unread and read boxes", async () => {
  const { store } = makeStore();
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "codex", label: "beta" });

  const first = await store.sendMessage(from, to, "first");
  const second = await store.sendMessage(from, to, "second");
  await store.markRead(to.id, [first.id]);

  const { found, notFound } = await store.getMessages(to.id, [second.id, first.id, "nonexistent-id"]);
  assert.deepEqual(found.map((m) => m.id).sort(), [first.id, second.id].sort());
  assert.deepEqual(notFound, ["nonexistent-id"]);

  // Ids are not unique to this inbox: the sender's copy is not returned.
  const crossCheck = await store.getMessages(from.id, [second.id]);
  assert.equal(crossCheck.found.length, 0);
  assert.deepEqual(crossCheck.notFound, [second.id]);
});

test("getMessages rejects path traversal ids", async () => {
  const { store } = makeStore();
  const to = await store.registerSession({ tool: "pi", label: "beta" });
  const { found, notFound } = await store.getMessages(to.id, ["../../etc/passwd", "..", "a/b"]);
  assert.equal(found.length, 0);
  assert.equal(notFound.length, 3);
});

test("inbox pages apply sender filters before limits and skip corrupt files", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now++ });
  const peer = await store.registerSession({ tool: "pi", label: "peer" });
  const other = await store.registerSession({ tool: "pi", label: "other" });
  const me = await store.registerSession({ tool: "codex", label: "me" });
  const messages = [];
  for (let i = 0; i < 5; i++) {
    messages.push(await store.sendMessage(peer, me, `message ${i}`));
    await store.sendMessage(other, me, "unrelated");
  }
  writeFileSync(join(home, "inbox", me.id, "zz-corrupt.json"), "invalid json");

  const first = await store.inbox(me.id, { with: peer.id, limit: 2 });
  assert.deepEqual(first.items, messages.slice(3));
  assert.equal(first.nextCursor, messages[3].id);
  const second = await store.inbox(me.id, { with: peer.id, limit: 2, cursor: first.nextCursor! });
  assert.deepEqual(second.items, messages.slice(1, 3));
  assert.equal(second.nextCursor, messages[1].id);
  const third = await store.inbox(me.id, { with: peer.id, limit: 2, cursor: second.nextCursor! });
  assert.deepEqual(third.items, messages.slice(0, 1));
  assert.equal(third.nextCursor, null);
  assert.equal(await store.unreadCount(me.id, peer.id), 5);
});

test("inbox cursor survives new messages and deletion of its boundary message", async () => {
  let now = Date.now();
  const { home, store } = makeStore({ now: () => now++ });
  const me = await store.registerSession({ tool: "pi", label: "me" });
  const messages = [];
  for (let i = 0; i < 4; i++) messages.push(await store.sendMessage(me, me, `${i}`));

  const first = await store.inbox(me.id, { limit: 2 });
  assert.deepEqual(first.items, messages.slice(2));
  await store.markRead(me.id, [messages[3].id]);
  unlinkSync(join(home, "inbox", me.id, `${first.nextCursor}.json`));
  await store.sendMessage(me, me, "new arrival");

  const second = await store.inbox(me.id, { limit: 2, cursor: first.nextCursor! });
  assert.deepEqual(second.items, messages.slice(0, 2));
  assert.equal(second.nextCursor, null, "an exactly full last page has no cursor");
  const empty = await store.inbox(me.id, { cursor: messages[0].id });
  assert.deepEqual(empty, { items: [], nextCursor: null });
});

test("inbox merges read and unread copies without duplicate page entries", async () => {
  const { home, store } = makeStore();
  const me = await store.registerSession({ tool: "pi", label: "me" });
  const messages = [];
  for (let i = 0; i < 4; i++) messages.push(await store.sendMessage(me, me, `${i}`));
  messages.sort((a, b) => a.id.localeCompare(b.id));
  await store.markRead(me.id, [messages[0].id, messages[2].id]);
  copyFileSync(
    join(home, "inbox", me.id, `${messages[3].id}.json`),
    join(home, "read", me.id, `${messages[3].id}.json`),
  );

  const first = await store.inbox(me.id, { unreadOnly: false, limit: 2 });
  const second = await store.inbox(me.id, { unreadOnly: false, limit: 2, cursor: first.nextCursor! });
  assert.deepEqual([...second.items, ...first.items], messages);
  assert.equal(second.nextCursor, null);
  assert.deepEqual((await store.inbox(me.id)).items, [messages[1], messages[3]]);
});

test("self history pages beyond 200 messages with timestamp ties", async () => {
  const now = Date.now();
  const { store } = makeStore({ now: () => now });
  const me = await store.registerSession({ tool: "pi", label: "me" });
  const other = await store.registerSession({ tool: "codex", label: "other" });
  const messages = [];
  for (let i = 0; i < 205; i++) messages.push(await store.sendMessage(me, me, `body ${i}`));
  await store.sendMessage(other, me, "not part of self conversation");
  await store.sendMessage(me, other, "also not part of self conversation");
  await store.markRead(me.id, [messages[0].id]);
  messages.sort((a, b) => a.id.localeCompare(b.id));

  const first = await store.history(me.id, me.id, { limit: 200 });
  assert.deepEqual(first.items, messages.slice(5));
  assert.equal(first.nextCursor, messages[5].id);
  const second = await store.history(me.id, me.id, { limit: 200, cursor: first.nextCursor! });
  assert.deepEqual(second.items, messages.slice(0, 5));
  assert.equal(second.nextCursor, null);
});

test("session pages filter tool and liveness before limits and preserve full target resolution", async () => {
  const now = Date.now();
  const { store } = makeStore({ now: () => now });
  const sessions = [];
  for (let i = 0; i < 5; i++) {
    sessions.push(await store.registerSession({ tool: "pi", label: `session-${i}` }));
  }
  await store.registerSession({ tool: "codex", label: "other-tool" });
  await store.endSession(sessions[0].id);
  sessions.sort((a, b) => a.id.localeCompare(b.id));

  const first = await store.sessionPage({ all: true, tool: "pi", limit: 2 });
  assert.deepEqual(first.items.map((s) => s.id), sessions.slice(3).map((s) => s.id));
  const second = await store.sessionPage({ all: true, tool: "pi", limit: 3, cursor: first.nextCursor! });
  assert.deepEqual(second.items.map((s) => s.id), sessions.slice(0, 3).map((s) => s.id));
  assert.equal(second.nextCursor, null);
  const live = await store.sessionPage({ tool: "pi" });
  assert.equal(live.items.length, 4);
  assert.ok(live.items.every((s) => s.live));
  assert.equal((await store.resolveTarget(sessions[0].id)).id, sessions[0].id);
  assert.deepEqual(await store.sessionPage({ tool: "missing" }), { items: [], nextCursor: null });
});

test("wait bounds unread references and its cursor continues the same filtered inbox", async () => {
  let now = Date.now();
  const { store } = makeStore({ now: () => now++ });
  const peer = await store.registerSession({ tool: "pi", label: "peer" });
  const other = await store.registerSession({ tool: "pi", label: "other" });
  const me = await store.registerSession({ tool: "codex", label: "me" });
  const messages = [];
  for (let i = 0; i < 3; i++) messages.push(await store.sendMessage(peer, me, `${i}`));
  await store.sendMessage(other, me, "unrelated");

  const result = await store.waitForMessages(me.id, { with: peer.id, limit: 2 });
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.messages, messages.slice(1));
  assert.equal(result.nextCursor, messages[1].id);
  const rest = await store.inbox(me.id, { with: peer.id, cursor: result.nextCursor! });
  assert.deepEqual(rest.items, messages.slice(0, 1));
  assert.equal(rest.nextCursor, null);
  assert.equal(await store.unreadCount(me.id, peer.id), 3);
});

test("history pages merge incoming, read, and sent messages from the selected conversation", async () => {
  let now = Date.now();
  const { store } = makeStore({ now: () => now++ });
  const me = await store.registerSession({ tool: "pi", label: "me" });
  const peer = await store.registerSession({ tool: "codex", label: "peer" });
  const other = await store.registerSession({ tool: "codex", label: "other" });
  const sent = await store.sendMessage(me, peer, "question");
  const read = await store.sendMessage(peer, me, "answer");
  await store.markRead(me.id, [read.id]);
  const unread = await store.sendMessage(peer, me, "follow-up");
  await store.sendMessage(me, other, "unrelated outgoing");
  await store.sendMessage(other, peer, "unrelated peer inbox");
  await store.sendMessage(peer, peer, "private self message");
  await store.sendMessage(other, me, "unrelated incoming");

  const first = await store.history(me.id, peer.id, { limit: 2 });
  assert.deepEqual(first.items, [read, unread]);
  const second = await store.history(me.id, peer.id, { limit: 2, cursor: first.nextCursor! });
  assert.deepEqual(second.items, [sent]);
  assert.equal(second.nextCursor, null);
});

test("session pages default to 50 entries while target resolution can still find older sessions", async () => {
  let now = Date.now();
  const { store } = makeStore({ now: () => now++ });
  const sessions = [];
  for (let i = 0; i < 51; i++) {
    sessions.push(await store.registerSession({ tool: "pi", label: `session-${i}` }));
  }

  const first = await store.sessionPage();
  assert.deepEqual(first.items.map((s) => s.id), sessions.slice(1).map((s) => s.id));
  assert.equal(first.nextCursor, sessions[1].id);
  const second = await store.sessionPage({ cursor: first.nextCursor! });
  assert.deepEqual(second.items.map((s) => s.id), [sessions[0].id]);
  assert.equal(second.nextCursor, null);
  assert.equal((await store.resolveTarget(sessions[0].label)).id, sessions[0].id);
});

test("pages reject invalid cursors and limits", async () => {
  const { store } = makeStore();
  const me = await store.registerSession({ tool: "pi", label: "me" });
  for (const cursor of ["", "../outside", "a".repeat(65)]) {
    await assert.rejects(store.inbox(me.id, { cursor }), /Invalid cursor/);
    await assert.rejects(store.history(me.id, me.id, { cursor }), /Invalid cursor/);
    await assert.rejects(store.sessionPage({ cursor }), /Invalid cursor/);
  }
  for (const limit of [0, -1, 201, 1.5, NaN]) {
    await assert.rejects(store.inbox(me.id, { limit }), /Limit/);
    await assert.rejects(store.history(me.id, me.id, { limit }), /Limit/);
    await assert.rejects(store.sessionPage({ limit }), /Limit/);
    await assert.rejects(store.waitForMessages(me.id, { limit }), /Limit/);
  }
});
