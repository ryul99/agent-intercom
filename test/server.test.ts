import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("send returns a compact receipt while inbox and history retain the full body", { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "agent-intercom-server-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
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
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, "--home", home],
  });
  t.after(() => client.close());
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

  const session = await call("whoami");
  const body = 'First line\n  Indented line with "quotes" and 한글';
  const receipt = await call("send", { to: session.id, body });
  assert.equal(typeof receipt.sent.id, "string");
  assert.ok(receipt.sent.id.length > 0);
  assert.deepEqual(receipt, { sent: { id: receipt.sent.id, to: session.id } });

  const inbox = await call("inbox", { ids: [receipt.sent.id] });
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].id, receipt.sent.id);
  assert.equal(inbox.messages[0].to, session.id);
  assert.equal(inbox.messages[0].body, body);

  const history = await call("history", { with: session.id });
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].body, body);
});
