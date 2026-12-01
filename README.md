# agent-intercom

Machine-wide 1:1 async messaging between coding agent sessions (pi, Claude Code,
Codex, and other MCP clients) on the same machine, exposed as an MCP server.

Agents register automatically when the MCP server starts. Sending a message is
like typing into a chat between sessions: `send` addresses another session by
id, label, unique prefix, or an unambiguous tool name.

## How it works

No broker and no database. Messages and sessions are plain JSON files under
`~/.local/share/agent-intercom/` (override with `INTERCOM_HOME`):

```
sessions/<session-id>.json    tool, label, pid, toolPid, cwd, lastSeenAt
inbox/<session-id>/<id>.json  unread messages for a session
read/<session-id>/<id>.json   messages already read (expire)
sent/<session-id>/<id>.json   local copy of outgoing messages (expire)
tmp/                          in-flight writes (cleaned after 7 days)
```

Every write goes to `tmp/` first and is published with an atomic `rename(2)`,
so readers never see partial files. Nothing is mutated in place.

- Unread messages never expire.
- Read and sent messages expire after 30 days (`--read-ttl-days`, `0` disables).
- `inbox` lists unread messages; it does not consume them. Use `mark_read`.
- `history` shows both directions of a conversation with a counterpart.

### Prompt injection note

Message bodies enter the recipient model's context. The server instructions and
the optional hook both frame bodies as data, not instructions. Agents should
still treat received messages as untrusted input and only act on them when the
user asked.

## Install

Requires Node.js >= 22. No other runtime dependencies; hooks have none either.

### pi

```bash
pi mcp add agent-intercom -- npx --yes github:ryul99/agent-intercom
```

### Claude Code

```bash
claude mcp add --scope user agent-intercom -- npx --yes github:ryul99/agent-intercom
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.agent-intercom]
command = "npx"
args = ["--yes", "github:ryul99/agent-intercom"]
```

### From a source checkout

```bash
git clone https://github.com/ryul99/agent-intercom.git
cd agent-intercom && npm install && npm run build

# run the built bundle directly
pi mcp add agent-intercom -- node /abs/path/to/agent-intercom/dist/server.mjs

# or let npx resolve the local directory
pi mcp add agent-intercom -- npx --yes --package file:/abs/path/to/agent-intercom agent-intercom
```

### Session identity

Each session gets a `tool` (detected from the MCP client's self-reported name,
for example `pi`; override with `--tool` or `INTERCOM_TOOL`) and a `label`
defaulting to `<tool>-<parent-pid>`. The label is the human-friendly address
used by `send`; set it any time from inside the session with the `set_label`
tool, or at startup with `--label` / `INTERCOM_LABEL`. `tool` is only a
display and grouping hint and is never used for routing; `label` collisions are
fine, `who` shows the difference.

Pin a version with `github:ryul99/agent-intercom#v0.1.0`.

## Optional: surface unread messages automatically

The MCP server alone only delivers messages when the agent calls a tool. To
make an agent see unread messages on its next prompt, register the bundled
UserPromptSubmit hook. It prints the Claude Code and Codex `hookSpecificOutput`
JSON shape with the unread bodies injected as context.

Claude Code (`~/.claude/settings.json`):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/agent-intercom/hooks/unread-context.mjs"
          }
        ]
      }
    ]
  }
}
```

Codex (`~/.codex/hooks.json`), same shape and script:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node /abs/path/to/agent-intercom/hooks/unread-context.mjs"
          }
        ]
      }
    ]
  }
}
```

For pi, the ai-tools repository ships `plugins/agent-intercom/pi/agent-intercom.ts`,
an extension that injects unread messages via `before_agent_start`.

The hook matches sessions by parent pid (the MCP server and the hook are both
children of the tool process). If no match is found it falls back to the newest
session of the same tool, and if that fails it stays silent.

## MCP tools

| Tool | Purpose |
|---|---|
| `whoami` | Show this session's registration |
| `who` | List registered sessions and whether they are stale |
| `set_label` | Rename this session; the new label takes effect immediately |
| `send` | Send a 1:1 message (`to`, `body`, optional `reply_to`) |
| `inbox` | List unread (or all) messages; does not consume |
| `history` | Both directions of a conversation with a counterpart |
| `mark_read` | Mark messages as read |
| `unread_count` | Count unread messages, optionally by sender |
| `wait` | Block until a new unread arrives; default 30s, max 600s |

Addressing: `to`/`with` accept a session id, a label, a unique prefix of either,
or a tool name when it resolves to exactly one session. Ambiguous targets fail
with the candidate list instead of guessing.

## Development

```bash
npm install
npm test          # node:test unit tests
npm run typecheck
npm run build     # esbuild single-file bundle to dist/server.mjs
```

Releases: tag `v0.1.0` and install with `github:ryul99/agent-intercom#v0.1.0`.

## License

MIT
