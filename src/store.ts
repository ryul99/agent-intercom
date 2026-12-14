import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export interface AgentSession {
  id: string;
  tool: string;
  label: string;
  pid: number;
  toolPid: number;
  cwd: string;
  startedAt: string;
  endedAt?: string;
}

type StoredSession = AgentSession & { status?: "live" | "ended"; lastSeenAt?: string };

function normalizeSession({ status, lastSeenAt, ...session }: StoredSession): AgentSession {
  if (status === "ended" && !session.endedAt) session.endedAt = lastSeenAt;
  return session;
}

export interface SessionInfo extends AgentSession {
  live: boolean;
}

export interface IntercomMessage {
  id: string;
  from: string;
  fromTool: string;
  fromLabel: string;
  to: string;
  toTool: string;
  toLabel: string;
  body: string;
  createdAt: string;
  replyTo?: string;
}

export interface PageOptions {
  limit?: number;
  cursor?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export class ResolveError extends Error {
  readonly candidates: AgentSession[];

  constructor(message: string, candidates: AgentSession[]) {
    super(message);
    this.name = "ResolveError";
    this.candidates = candidates;
  }
}

export interface StoreOptions {
  home?: string;
  readTtlDays?: number;
  sessionTtlDays?: number;
  tmpTtlDays?: number;
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
}

const SESSION_DIR = "sessions";
const INBOX_DIR = "inbox";
const READ_DIR = "read";
const SENT_DIR = "sent";
const TMP_DIR = "tmp";
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SESSION_TTL_DAYS = 1;
const DEFAULT_READ_TTL_DAYS = 30;
const DEFAULT_TMP_TTL_DAYS = 7;
const MAX_BODY_BYTES = 256 * 1024;

export function toLocalIso(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
  const offset = `${sign}${pad(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad(Math.abs(offsetMinutes) % 60)}`;
  const local = new Date(date.getTime() + date.getTimezoneOffset() * -60_000);
  const base = local.toISOString().slice(0, 19);
  return `${base}${offset}`;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function defaultHome(): string {
  return process.env.INTERCOM_HOME ?? join(homedir(), ".local", "share", "agent-intercom");
}

function newId(now: number): string {
  return `${now.toString(36).padStart(9, "0")}-${randomBytes(6).toString("hex")}`;
}

// Message ids become file paths; reject anything that could escape the box dirs.
function isValidMessageId(id: string): boolean {
  return /^[a-z0-9-]+$/i.test(id);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function removeEmptyDir(path: string): Promise<boolean> {
  try {
    await rmdir(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export class Store {
  readonly home: string;
  private readonly readTtlDays: number;
  private readonly sessionTtlDays: number;
  private readonly tmpTtlDays: number;
  private readonly now: () => number;
  private readonly pidAlive?: (pid: number) => boolean;

  constructor(options: StoreOptions = {}) {
    this.home = options.home ?? defaultHome();
    this.readTtlDays = options.readTtlDays ?? DEFAULT_READ_TTL_DAYS;
    this.sessionTtlDays = options.sessionTtlDays ?? DEFAULT_SESSION_TTL_DAYS;
    this.tmpTtlDays = options.tmpTtlDays ?? DEFAULT_TMP_TTL_DAYS;
    this.now = options.now ?? (() => Date.now());
    this.pidAlive = options.pidAlive;
  }

  private dir(name: string): string {
    return join(this.home, name);
  }

  private boxDir(box: typeof INBOX_DIR | typeof READ_DIR | typeof SENT_DIR, sessionId: string): string {
    return join(this.dir(box), sessionId);
  }

  async init(): Promise<void> {
    for (const name of [SESSION_DIR, INBOX_DIR, READ_DIR, TMP_DIR]) {
      await mkdir(this.dir(name), { recursive: true, mode: 0o700 });
    }
    await this.prune();
  }

  private async atomicWriteJson(path: string, value: unknown): Promise<void> {
    const tmp = join(this.dir(TMP_DIR), `${randomBytes(8).toString("hex")}.tmp`);
    const data = `${JSON.stringify(value, null, 2)}\n`;
    try {
      await writeFile(tmp, data, { mode: 0o600, flush: true });
      await rename(tmp, path);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  private async readJson<T>(path: string): Promise<T | undefined> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
      return undefined;
    }
  }

  async registerSession(input: {
    tool: string;
    label: string;
    pid?: number;
    toolPid?: number;
    cwd?: string;
  }): Promise<AgentSession> {
    await this.init();
    const now = new Date(this.now()).toISOString();
    const session: AgentSession = {
      id: newId(this.now()),
      tool: input.tool,
      label: input.label,
      pid: input.pid ?? process.pid,
      toolPid: input.toolPid ?? process.ppid,
      cwd: input.cwd ?? process.cwd(),
      startedAt: now,
    };
    await mkdir(this.boxDir(INBOX_DIR, session.id), { recursive: true, mode: 0o700 });
    await this.atomicWriteJson(join(this.dir(SESSION_DIR), `${session.id}.json`), session);
    return session;
  }

  private sessionPath(id: string): string {
    return join(this.dir(SESSION_DIR), `${id}.json`);
  }

  async getSession(id: string): Promise<AgentSession | undefined> {
    if (!isValidMessageId(id)) return undefined;
    const session = await this.readJson<StoredSession>(this.sessionPath(id));
    return session?.id === id ? normalizeSession(session) : undefined;
  }

  private isLive(session: AgentSession): boolean {
    if (session.endedAt) return false;
    return (this.pidAlive ?? pidAlive)(session.pid);
  }

  async listSessions(): Promise<SessionInfo[]> {
    let names: string[];
    try {
      names = await readdir(this.dir(SESSION_DIR));
    } catch {
      return [];
    }
    const sessions: SessionInfo[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const session = await this.getSession(name.slice(0, -5));
      if (!session) continue;
      sessions.push({ ...session, live: this.isLive(session) });
    }
    return sessions.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async sessionPage(
    options: PageOptions & { tool?: string; all?: boolean } = {},
  ): Promise<Page<SessionInfo>> {
    const page = await this.readPage<StoredSession>(
      [this.dir(SESSION_DIR)],
      { ...options, limit: options.limit ?? 50 },
      (session) => (!options.tool || session.tool === options.tool)
        && (options.all === true || this.isLive(normalizeSession(session))),
    );
    return {
      ...page,
      items: page.items.map(normalizeSession).map((session) => ({ ...session, live: this.isLive(session) })),
    };
  }

  async setLabel(id: string, label: string): Promise<AgentSession> {
    const trimmed = label.trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
      throw new Error("Label must be 1-64 characters.");
    }
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      throw new Error("Label must not contain control characters.");
    }
    const session = await this.getSession(id);
    if (!session) {
      throw new Error(`Session ${id} not found.`);
    }
    session.label = trimmed;
    await this.atomicWriteJson(this.sessionPath(id), session);
    return session;
  }

  async endSession(id: string): Promise<void> {
    const session = await this.getSession(id);
    if (!session || session.endedAt) return;
    session.endedAt = new Date(this.now()).toISOString();
    await this.atomicWriteJson(this.sessionPath(id), session);
  }

  async resolveTarget(to: string): Promise<AgentSession> {
    const query = to.trim();
    if (!query) {
      throw new ResolveError("Empty target.", []);
    }
    if (/^[a-z0-9]{9}-[a-f0-9]{12}$/.test(query)) {
      const byId = await this.getSession(query);
      if (byId) return byId;
    }
    const sessions = await this.listSessions();
    const labelMatches = sessions.filter((s) => s.label === query);
    if (labelMatches.length === 1) return labelMatches[0];
    if (labelMatches.length > 1) {
      throw new ResolveError(`Label "${query}" matches multiple sessions.`, labelMatches);
    }
    const lower = query.toLowerCase();
    const prefixMatches = sessions.filter(
      (s) => s.id.startsWith(lower) || s.label.toLowerCase().startsWith(lower),
    );
    if (prefixMatches.length === 1) return prefixMatches[0];
    if (prefixMatches.length > 1) {
      throw new ResolveError(`"${query}" is ambiguous.`, prefixMatches);
    }
    const toolMatches = sessions.filter((s) => s.tool === query);
    if (toolMatches.length === 1) return toolMatches[0];
    if (toolMatches.length > 1) {
      throw new ResolveError(
        `Tool "${query}" has ${toolMatches.length} sessions. Pass a session id or label instead.`,
        toolMatches,
      );
    }
    throw new ResolveError(`No session matches "${query}".`, sessions.slice(-5));
  }

  private async listBox(
    box: typeof INBOX_DIR | typeof READ_DIR | typeof SENT_DIR,
    sessionId: string,
  ): Promise<IntercomMessage[]> {
    const dir = this.boxDir(box, sessionId);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const messages: IntercomMessage[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const message = await this.readJson<IntercomMessage>(join(dir, name));
      if (message) messages.push(message);
    }
    return messages.sort((a, b) => a.id.localeCompare(b.id));
  }

  private async readPage<T extends { id: string }>(
    dirs: string[],
    options: PageOptions,
    matches: (item: T) => boolean,
  ): Promise<Page<T>> {
    const limit = options.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("Limit must be an integer between 1 and 200.");
    }
    const cursor = options.cursor;
    if (cursor !== undefined && (!isValidMessageId(cursor) || cursor.length > 64)) {
      throw new Error("Invalid cursor.");
    }

    // Select by filename before reading bodies; duplicate copies share one page slot.
    const paths = new Map<string, string[]>();
    for (const dir of dirs) {
      for (const name of await this.safeReaddir(dir)) {
        if (!name.endsWith(".json")) continue;
        const id = name.slice(0, -5);
        if (cursor !== undefined && id.localeCompare(cursor) >= 0) continue;
        const copies = paths.get(id) ?? [];
        copies.push(join(dir, name));
        paths.set(id, copies);
      }
    }
    const items: T[] = [];
    for (const id of [...paths.keys()].sort((a, b) => b.localeCompare(a))) {
      let item: T | undefined;
      for (const path of paths.get(id)!) {
        item = await this.readJson<T>(path);
        if (item) break;
      }
      if (!item || !matches(item)) continue;
      if (items.length === limit) {
        items.reverse();
        return { items, nextCursor: items[0].id };
      }
      items.push(item);
    }
    return { items: items.reverse(), nextCursor: null };
  }

  async sendMessage(
    from: AgentSession,
    to: AgentSession,
    body: string,
    replyTo?: string,
  ): Promise<IntercomMessage> {
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
      throw new Error(`Body exceeds ${MAX_BODY_BYTES} bytes.`);
    }
    const message: IntercomMessage = {
      id: newId(this.now()),
      from: from.id,
      fromTool: from.tool,
      fromLabel: from.label,
      to: to.id,
      toTool: to.tool,
      toLabel: to.label,
      body,
      createdAt: new Date(this.now()).toISOString(),
      ...(replyTo ? { replyTo } : {}),
    };
    await this.atomicWriteJson(join(this.boxDir(INBOX_DIR, to.id), `${message.id}.json`), message);
    return message;
  }

  async inbox(
    sessionId: string,
    options: PageOptions & { with?: string; unreadOnly?: boolean } = {},
  ): Promise<Page<IntercomMessage>> {
    const unreadOnly = options.unreadOnly ?? true;
    let counterpart: AgentSession | undefined;
    if (options.with) {
      counterpart = await this.resolveTarget(options.with);
    }
    const boxes: (typeof INBOX_DIR | typeof READ_DIR)[] = unreadOnly ? [INBOX_DIR] : [INBOX_DIR, READ_DIR];
    return this.readPage<IntercomMessage>(
      boxes.map((box) => this.boxDir(box, sessionId)),
      options,
      (message) => !counterpart || message.from === counterpart.id,
    );
  }

  async history(
    sessionId: string,
    withTarget: string,
    options: PageOptions = {},
  ): Promise<Page<IntercomMessage>> {
    const counterpart = await this.resolveTarget(withTarget);
    const dirs = [...new Set([sessionId, counterpart.id])].flatMap((id) => [
      this.boxDir(INBOX_DIR, id),
      this.boxDir(READ_DIR, id),
    ]);
    // Older versions kept a sender copy that may outlive the recipient's copy.
    dirs.push(this.boxDir(SENT_DIR, sessionId));
    return this.readPage<IntercomMessage>(
      dirs,
      { ...options, limit: options.limit ?? 50 },
      (message) => (message.from === sessionId && message.to === counterpart.id)
        || (message.from === counterpart.id && message.to === sessionId),
    );
  }

  async getMessages(
    sessionId: string,
    ids: string[],
  ): Promise<{ found: IntercomMessage[]; notFound: string[] }> {
    const seen = new Map<string, IntercomMessage>();
    const wanted = [...new Set(ids)];
    for (const box of [INBOX_DIR, READ_DIR] as const) {
      for (const id of wanted) {
        if (!isValidMessageId(id) || seen.has(id)) continue;
        const message = await this.readJson<IntercomMessage>(
          join(this.boxDir(box, sessionId), `${id}.json`),
        );
        if (message) seen.set(id, message);
      }
    }
    const found: IntercomMessage[] = [];
    const notFound: string[] = [];
    for (const id of wanted) {
      const message = seen.get(id);
      if (message) {
        found.push(message);
      } else {
        notFound.push(id);
      }
    }
    return { found, notFound };
  }

  async markRead(sessionId: string, ids: string[]): Promise<{ marked: string[]; alreadyRead: string[]; notFound: string[] }> {
    const marked: string[] = [];
    const alreadyRead: string[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      if (!isValidMessageId(id)) {
        notFound.push(id);
        continue;
      }
      const source = join(this.boxDir(INBOX_DIR, sessionId), `${id}.json`);
      const target = join(this.boxDir(READ_DIR, sessionId), `${id}.json`);
      if (await pathExists(source) && await this.moveToRead(sessionId, source, target)) {
        marked.push(id);
      } else if (await pathExists(target)) {
        alreadyRead.push(id);
      } else {
        notFound.push(id);
      }
    }
    return { marked, alreadyRead, notFound };
  }

  private async moveToRead(sessionId: string, source: string, target: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      await mkdir(this.boxDir(READ_DIR, sessionId), { recursive: true, mode: 0o700 });
      try {
        await rename(source, target);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!await pathExists(source)) return false;
        // A concurrent prune can remove the empty directory between mkdir and rename.
        if (attempt > 0) throw error;
      }
    }
  }

  async unreadCount(sessionId: string, withTarget?: string): Promise<number> {
    let counterpart: AgentSession | undefined;
    if (withTarget) {
      counterpart = await this.resolveTarget(withTarget);
    }
    const messages = await this.listBox(INBOX_DIR, sessionId);
    if (!counterpart) return messages.length;
    return messages.filter((message) => message.from === counterpart.id).length;
  }

  async waitForMessages(
    sessionId: string,
    options: { timeoutSeconds?: number; with?: string; pollMs?: number; limit?: number } = {},
  ): Promise<{ messages: IntercomMessage[]; timedOut: boolean; nextCursor: string | null }> {
    const timeoutSeconds = Math.min(Math.max(options.timeoutSeconds ?? 30, 1), 600);
    const pollMs = options.pollMs ?? 500;
    let counterpart: AgentSession | undefined;
    if (options.with) {
      counterpart = await this.resolveTarget(options.with);
    }
    const filter = (message: IntercomMessage) =>
      !counterpart || message.from === counterpart.id;
    // Unread already in the inbox counts too: a reply that lands between send
    // and wait must not be missed. mark_read is what clears it.
    const deadline = this.now() + timeoutSeconds * 1000;
    while (true) {
      const page = await this.readPage<IntercomMessage>(
        [this.boxDir(INBOX_DIR, sessionId)],
        { limit: options.limit },
        filter,
      );
      if (page.items.length > 0) {
        return { messages: page.items, timedOut: false, nextCursor: page.nextCursor };
      }
      if (this.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return { messages: [], timedOut: true, nextCursor: null };
  }

  async prune(): Promise<void> {
    const now = this.now();
    const sessionCutoff = now - this.sessionTtlDays * DAY_MS;
    const live = new Set<string>();
    const expired = new Set<string>();
    for (const session of await this.listSessions()) {
      if (session.live) {
        live.add(session.id);
      } else if (!session.endedAt) {
        // A crashed process has no reliable end time. Start its grace period now.
        await this.endSession(session.id);
      } else if (this.sessionTtlDays > 0 && Date.parse(session.endedAt) <= sessionCutoff) {
        expired.add(session.id);
      }
    }

    await this.pruneMailboxes(now, live, expired);
    for (const id of expired) {
      // A delivery after the reference scan makes rmdir fail. Never remove its session.
      if (await removeEmptyDir(this.boxDir(INBOX_DIR, id))) {
        await rm(this.sessionPath(id), { force: true });
      }
    }

    if (this.tmpTtlDays > 0) {
      const cutoff = now - this.tmpTtlDays * DAY_MS;
      for (const name of await this.safeReaddir(this.dir(TMP_DIR))) {
        const path = join(this.dir(TMP_DIR), name);
        try {
          const info = await stat(path);
          if (info.mtimeMs < cutoff) await rm(path);
        } catch {
          // Another process may already have committed the write.
        }
      }
    }
  }

  private async pruneMailboxes(now: number, live: Set<string>, expired: Set<string>): Promise<void> {
    const cutoff = this.readTtlDays > 0 ? now - this.readTtlDays * DAY_MS : undefined;
    // Scan inboxes before read boxes so a concurrent markRead cannot hide a reference.
    for (const box of [INBOX_DIR, READ_DIR, SENT_DIR] as const) {
      if (box === INBOX_DIR && expired.size === 0) continue;
      let dirs;
      try {
        dirs = await readdir(this.dir(box), { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") expired.clear();
        continue;
      }
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const dir = this.boxDir(box, entry.name);
        try {
          const empty = await this.pruneMailbox(dir, box === INBOX_DIR ? undefined : cutoff, expired);
          // Older senders expect their sent directory to exist for the whole session.
          if (empty && (box === READ_DIR || (box === SENT_DIR && !live.has(entry.name)))) {
            await removeEmptyDir(dir);
          }
        } catch {
          // Without a complete scan, an apparently unused session may still be referenced.
          expired.clear();
        }
      }
    }
  }

  private async pruneMailbox(dir: string, cutoff: number | undefined, expired: Set<string>): Promise<boolean> {
    const files = await readdir(dir, { withFileTypes: true });
    let remaining = files.length;
    for (const file of files) {
      if (!file.name.endsWith(".json")) continue;
      if (!file.isFile()) {
        expired.clear();
        continue;
      }
      const path = join(dir, file.name);
      if (cutoff !== undefined && (await stat(path)).mtimeMs < cutoff) {
        await rm(path);
        remaining--;
        continue;
      }
      if (expired.size === 0) continue;
      const message = await this.readJson<IntercomMessage>(path);
      if (!message || typeof message.from !== "string" || typeof message.to !== "string") {
        expired.clear();
        continue;
      }
      expired.delete(message.from);
      expired.delete(message.to);
    }
    return remaining === 0;
  }

  private async safeReaddir(path: string): Promise<string[]> {
    try {
      return await readdir(path);
    } catch {
      return [];
    }
  }
}
