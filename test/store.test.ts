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
