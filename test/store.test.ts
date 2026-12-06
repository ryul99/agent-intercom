import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, ResolveError } from "../src/store.ts";

function makeStore(options: { readTtlDays?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), "agent-intercom-test-"));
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
  assert.equal(ended?.status, "ended");
  assert.equal(ended?.live, false);
  assert.equal(live?.live, true);
});

test("send and read a message, then mark it read", async () => {
  const { store } = makeStore();
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "claude-code", label: "beta" });

  const sent = await store.sendMessage(from, to, "hello from pi");
  assert.equal(await store.unreadCount(to.id), 1);

  const unread = await store.inbox(to.id);
  assert.equal(unread.length, 1);
  assert.equal(unread[0].body, "hello from pi");
  assert.equal(unread[0].fromLabel, "alpha");
  assert.equal((await store.inbox(to.id)).length, 1, "inbox listing does not consume");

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
});

test("history shows both directions between two sessions", async () => {
  const { store } = makeStore();
  const a = await store.registerSession({ tool: "pi", label: "alpha" });
  const b = await store.registerSession({ tool: "codex", label: "beta" });
  await store.sendMessage(a, b, "question");
  await store.sendMessage(b, a, "answer");

  const history = await store.history(a.id, b.id);
  assert.deepEqual(history.map((m) => m.body), ["question", "answer"]);
});

test("inbox skips corrupt files and prune deletes old read files only", async () => {
  const { home, store } = makeStore({ readTtlDays: 30 });
  const from = await store.registerSession({ tool: "pi", label: "alpha" });
  const to = await store.registerSession({ tool: "codex", label: "beta" });
  const message = await store.sendMessage(from, to, "keep me");

  const inboxDir = join(home, "inbox", to.id);
  writeFileSync(join(inboxDir, "corrupt.json"), "not json{");
  const unread = await store.inbox(to.id);
  assert.equal(unread.length, 1);

  await store.markRead(to.id, [message.id]);
  const readPath = join(home, "read", to.id, `${message.id}.json`);
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(readPath, old, old);

  await store.prune();
  assert.deepEqual(readdirSync(join(home, "read", to.id)), []);
  assert.equal(await store.unreadCount(to.id), 0);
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
