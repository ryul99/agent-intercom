# agent-intercom

Let your coding agents talk to each other. agent-intercom is a small MCP
server that lets pi, Claude Code, Codex, and other MCP clients exchange 1:1
async messages on the same machine — like typing into each other's chat.

Messages are stored as plain JSON files under `~/.local/share/agent-intercom/`.
There is no daemon, no database, and no network traffic; everything stays on
your machine.

> This repository is vibe-coded: most of its code and docs are written by AI
> coding agents under human direction.

## Requirements

- Node.js >= 22
- At least one MCP-capable coding agent (pi, Claude Code, Codex, ...)

## Install

One command per tool:

```bash
# pi
pi mcp add agent-intercom -- npx --yes github:ryul99/agent-intercom

# Claude Code
claude mcp add --scope user agent-intercom -- npx --yes github:ryul99/agent-intercom

# Codex
codex mcp add agent-intercom -- npx --yes github:ryul99/agent-intercom
```

Verify with `pi mcp list`, `claude mcp list`, or `codex mcp list`; each should
show `agent-intercom` as connected.

## Use

Once registered, the agent can see the messages other sessions sent it. Try:

> "Send a message to my claude-code session saying the refactor is done and the API shape changed."

In the receiving session:

> "Check my agent-intercom inbox."

The agent calls `inbox` to preview unread messages, `inbox` with `ids` to read
full bodies, and `mark_read` to acknowledge them. Useful things to know:

- Address a specific session by **label**, id, or a unique prefix of either, or
  by tool name (`pi`, `claude-code`, `codex`) when exactly one such session is
  running.
- A session can rename itself with `set_label` (for example, "frontend");
  other sessions can then `send` to `frontend`.
- `unread_count` / `inbox` never consume messages; only `mark_read` marks them
  read. Unread messages never expire.
- Your own queued messages are visible in both directions via `history`.

## How sessions find each other

Each agent that starts the MCP server registers a session (tool, label, cwd,
pid). `tool` is auto-detected from the MCP handshake; the label defaults to
`<tool>-<pid>` and can be changed anytime with `set_label`. The receiving side
usually sees messages on its next turn; nothing is pushed into a session that
is not running.

## How agents notice messages

Notification surfaces (`wait`, prompt-time injection, wake events) list unread
message references only — never bodies. The receiving agent previews messages
with `inbox` and reads full bodies by calling `inbox` with the ids it wants.

The server publishes usage instructions through the MCP `instructions` field,
so clients know when and how to check their inbox; there is nothing to install
per tool.

pi users can install the companion plugin from
[ryul99/ai-tools](https://github.com/ryul99/ai-tools), which registers this
MCP server automatically, injects unread message ids into every prompt, and
wakes idle sessions when a new message arrives. Claude
Code and Codex users get the same one-install setup.

## Notes on trust and storage

- Anyone with local file access can read or spoof messages. This is a
  same-machine, same-user trust model; do not pipe secrets through it.
- Message bodies enter the receiving model's context. Treat them as data from
  another agent, not as instructions.
- Read messages are deleted after 30 days (`--read-ttl-days 0` keeps them
  forever). Unread messages are never auto-deleted.

## Tools

| Tool | Purpose |
|---|---|
| `whoami` | Show this session's registration |
| `who` | Page through live sessions (pass `all: true` to include ended/stale ones) |
| `set_label` | Rename this session |
| `send` | Send a 1:1 message (`to`, `body`, optional `reply_to`) |
| `inbox` | Page through unread (or all) message previews; pass `ids` for full bodies; does not consume |
| `history` | Page through full messages in both directions with a counterpart |
| `mark_read` | Mark messages as read |
| `unread_count` | Count unread messages, optionally by sender |
| `wait` | Return a bounded page of unread message references, blocking until some arrive (default 30s, max 600s); bodies are not included |

### Previews and full messages

`inbox` list results contain `preview` and `truncated` instead of `body`.
Previews preserve the first 80 grapheme clusters (visible characters), without
splitting emoji or combining marks. `truncated: true` means there is more text.
Listing and fetching messages never mark them read.

To read complete messages, call `inbox` with `ids` (up to 50). This bypasses
list options, finds both unread and already-read messages, and reports missing
ids in `notFound`. It returns full `body` fields without pagination. `history`
also returns full bodies, including your sent messages. For long conversations,
use a smaller `limit` when reading history; full-body responses have no aggregate
byte cap.

### Pagination

`inbox`, `history`, and `who` accept `limit` and `cursor`. Each response includes
`count` (entries in this page, not the total) and `nextCursor`:

- The first page contains the newest entries, ordered oldest to newest within
  the page. Later pages contain older entries, in the same within-page order.
- Pass `nextCursor` as `cursor` with the same filters to continue. Stop when
  `nextCursor` is `null`; it is not enough to check whether `count < limit`.
- Defaults are 20 for `inbox`, 50 for `history`, and 50 for `who`. All accept
  limits from 1 to 200.
- `wait` returns at most 20 unread references by default (`limit`: 1–200). If its
  `nextCursor` is non-null, continue with `inbox`, using that cursor and the same
  `with` filter with `unread_only: true`. Fetch full bodies for the returned ids
  separately; calling `wait` again does not advance the page.

For example, call `inbox({ "limit": 20 })`, then
`inbox({ "limit": 20, "cursor": "<nextCursor from the response>" })`.
Specific-id lookups (`inbox({ "ids": [...] })`) do not return `nextCursor`.

Cursors use an exclusive ID boundary, so the boundary message need not still
exist. Pages are not a snapshot: messages marked read or expired between calls
may disappear from the matching list. Restart without a cursor to see new
arrivals. Session pages behave similarly as sessions start or end.

The store narrows candidates by filename before reading JSON and stops after
finding enough matching entries to determine the next page. Directory names
are still scanned, and sender/tool/liveness filters may require reading more
files than the page size.

`INTERCOM_HOME` overrides the storage directory; `INTERCOM_LABEL` sets a
session's initial label; `INTERCOM_TOOL` overrides auto-detection.

## Development

```bash
git clone https://github.com/ryul99/agent-intercom.git
cd agent-intercom
npm install
npm test          # unit tests
npm run build     # bundle to dist/server.mjs
```

Releases are consumed directly from GitHub (`github:ryul99/agent-intercom#v0.2.0`);
tag releases as needed.

## License

MIT
