import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Store } from "../src/store.ts";

async function startServer(t: TestContext, options: {
  args?: string[];
  prepare?: (home: string) => Promise<void>;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "agent-intercom-server-test-"));
  await options.prepare?.(home);
  const serverPath = join(home, "server.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../src/server.ts", import.meta.url))],
    outfile: serverPath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
  });

  const client = new Client({ name: "intercom-test", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, "--home", home, ...(options.args ?? [])],
  });
  await client.connect(transport);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true);
    assert.ok(Array.isArray(result.content));
    assert.equal(result.content.length, 1);
    const block = result.content[0];
    assert.equal(block.type, "text");
    assert.equal(typeof block.text, "string");
    const payload = JSON.parse(block.text);
    assert.equal(block.text, JSON.stringify(payload));
    return payload;
  }

  return { call, client, store: new Store({ home }) };
}

test("send returns a compact receipt, inbox lists previews, and id fetch and history retain full bodies", async (t) => {
  const { call } = await startServer(t);
  const session = await call("whoami");
  const body = 'First line\n  Indented line with "quotes" and 한글';
  const receipt = await call("send", { to: session.id, body });
  assert.equal(typeof receipt.sent.id, "string");
  assert.ok(receipt.sent.id.length > 0);
  assert.deepEqual(receipt, { sent: { id: receipt.sent.id, to: session.id } });

  const list = await call("inbox");
  assert.equal(list.messages[0].preview, body);
  assert.equal(list.messages[0].truncated, false);
  assert.equal(list.messages[0].body, undefined);
  assert.equal(list.messages[0].from, session.id);
  assert.equal(list.count, 1);
  assert.equal(list.nextCursor, null);

  await call("mark_read", { ids: [receipt.sent.id] });
  assert.deepEqual(await call("inbox"), { messages: [], count: 0, nextCursor: null });
  const inbox = await call("inbox", {
    ids: [receipt.sent.id, "missing"],
    with: "ignored-filter",
    unread_only: true,
    cursor: receipt.sent.id,
    limit: 1,
  });
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].id, receipt.sent.id);
  assert.equal(inbox.messages[0].to, session.id);
  assert.equal(inbox.messages[0].body, body);
  assert.deepEqual(inbox.notFound, ["missing"]);
  assert.equal(inbox.nextCursor, undefined);
  assert.equal((await call("inbox", { unread_only: false })).messages[0].preview, body);

  const history = await call("history", { with: session.id });
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].body, body);
  assert.equal(history.nextCursor, null);
});

test("inbox previews count graphemes without splitting Korean, combining marks, or emoji", async (t) => {
  const { call } = await startServer(t);
  const session = await call("whoami");
  const cases = [
    { body: "a".repeat(79), preview: "a".repeat(79), truncated: false },
    { body: "a".repeat(80), preview: "a".repeat(80), truncated: false },
    { body: "a".repeat(81), preview: "a".repeat(80), truncated: true },
    { body: "한".repeat(81), preview: "한".repeat(80), truncated: true },
    { body: "가👨‍👩‍👧‍👦e\u0301🇰🇷👍🏽".repeat(16), preview: "가👨‍👩‍👧‍👦e\u0301🇰🇷👍🏽".repeat(16), truncated: false },
    { body: "가👨‍👩‍👧‍👦e\u0301🇰🇷👍🏽".repeat(16) + "끝", preview: "가👨‍👩‍👧‍👦e\u0301🇰🇷👍🏽".repeat(16), truncated: true },
  ];
  for (const expected of cases) {
    const receipt = await call("send", { to: session.id, body: expected.body });
    const list = await call("inbox");
    const message = list.messages.find((m: { id: string }) => m.id === receipt.sent.id);
    assert.equal(message.preview, expected.preview);
    assert.equal(message.truncated, expected.truncated);
    assert.equal(message.body, undefined);
    const full = await call("inbox", { ids: [receipt.sent.id] });
    assert.equal(full.messages[0].body, expected.body);
  }
});

test("message tools expose bounded pages and wait cursors continue through inbox", async (t) => {
  const { call, client } = await startServer(t);
  const session = await call("whoami");
  const ids: string[] = [];
  for (let i = 0; i < 55; i++) {
    const receipt = await call("send", { to: session.id, body: `message ${i}` });
    ids.push(receipt.sent.id);
  }
  ids.sort((a, b) => a.localeCompare(b));
  const messageIds = (page: { messages: { id: string }[] }) => page.messages.map((m) => m.id);

  const first = await call("inbox");
  assert.equal(first.count, 20);
  assert.deepEqual(messageIds(first), ids.slice(-20));
  const second = await call("inbox", { cursor: first.nextCursor });
  assert.deepEqual(messageIds(second), ids.slice(15, 35));
  const third = await call("inbox", { cursor: second.nextCursor });
  assert.deepEqual(messageIds(third), ids.slice(0, 15));
  assert.equal(third.nextCursor, null);

  const history = await call("history", { with: session.id });
  assert.equal(history.count, 50);
  assert.deepEqual(messageIds(history), ids.slice(5));
  assert.ok(history.messages.every((m: { body: string }) => m.body.startsWith("message ")));
  const older = await call("history", { with: session.id, cursor: history.nextCursor });
  assert.deepEqual(messageIds(older), ids.slice(0, 5));
  assert.equal(older.nextCursor, null);

  const wait = await call("wait", { with: session.id });
  assert.equal(wait.timedOut, false);
  assert.deepEqual(messageIds(wait), ids.slice(-20));
  assert.ok(wait.messages.every((m: Record<string, unknown>) => !("body" in m) && !("preview" in m)));
  const remaining = await call("inbox", { with: session.id, cursor: wait.nextCursor, limit: 200 });
  assert.deepEqual(messageIds(remaining), ids.slice(0, 35));
  assert.equal(remaining.nextCursor, null);
  assert.equal((await call("unread_count")).unread, 55);

  for (const [name, args] of [
    ["inbox", { cursor: "../outside" }],
    ["history", { with: session.id, limit: 201 }],
    ["who", { limit: 0 }],
    ["wait", { limit: 201 }],
  ] as const) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true);
  }
});

test("tool calls leave session files untouched until the label or lifecycle changes", async (t) => {
  const { call, store } = await startServer(t);
  const session = await call("whoami");
  assert.equal(session.status, "live");
  assert.equal(session.lastSeenAt, undefined);
  assert.equal(session.endedAt, undefined);
  const path = join(store.home, "sessions", session.id + ".json");
  const record = JSON.parse(await readFile(path, "utf8"));
  assert.equal(record.status, undefined);
  assert.equal(record.lastSeenAt, undefined);
  await utimes(path, 1, 1);
  await call("whoami");
  await call("who");
  await call("send", { to: session.id, body: "hi" });
  await call("inbox");
  assert.equal((await stat(path)).mtimeMs, 1000);
  await call("set_label", { label: "changed" });
  assert.equal((await call("whoami")).label, "changed");
  await store.endSession(session.id);
  const ended = (await call("who", { all: true })).sessions.find((s: { id: string }) => s.id === session.id);
  assert.equal(ended.status, "ended");
  assert.equal(ended.live, false);
  assert.ok(Date.parse(ended.endedAt));
  assert.equal(ended.lastSeenAt, undefined);
});

test("closing the MCP connection records a normal end without waiting for prune", async (t) => {
  const { call, client, store } = await startServer(t);
  const { id } = await call("whoami");
  await client.close();
  assert.ok((await store.getSession(id))?.endedAt);
});

test("session TTL zero retains expired sessions at server startup", async (t) => {
  const { call } = await startServer(t, {
    args: ["--session-ttl-days", "0"],
    prepare: async (home) => {
      const past = new Store({ home, now: () => 1 });
      const session = await past.registerSession({ tool: "past", label: "past" });
      await past.endSession(session.id);
    },
  });
  const page = await call("who", { all: true, tool: "past" });
  assert.equal(page.count, 1);
  assert.equal(page.sessions[0].status, "ended");
});

test("who pages the filtered session list including ended sessions when requested", async (t) => {
  const { call, store } = await startServer(t);
  const sessions = [];
  for (let i = 0; i < 4; i++) {
    sessions.push(await store.registerSession({ tool: "peer", label: `peer-${i}` }));
  }
  await store.endSession(sessions[0].id);
  sessions.sort((a, b) => a.id.localeCompare(b.id));

  const first = await call("who", { tool: "peer", all: true, limit: 2 });
  assert.equal(first.count, 2);
  assert.deepEqual(first.sessions.map((s: { id: string }) => s.id), sessions.slice(2).map((s) => s.id));
  const second = await call("who", { tool: "peer", all: true, limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.sessions.map((s: { id: string }) => s.id), sessions.slice(0, 2).map((s) => s.id));
  assert.equal(second.nextCursor, null);
  const live = await call("who", { tool: "peer" });
  assert.equal(live.count, 3);
  assert.ok(live.sessions.every((s: { live: boolean }) => s.live));
});
