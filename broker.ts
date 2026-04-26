#!/usr/bin/env bun
/**
 * opencode-peers broker daemon
 *
 * A singleton HTTP server on localhost:7899 backed by SQLite.
 * Tracks all registered opencode peers and routes messages between them.
 * Can deliver messages via opencode's HTTP API for instant delivery.
 *
 * Auto-launched by the MCP server if not already running.
 * Run directly: bun broker.ts
 */

import { Database } from "bun:sqlite";
import type {
  RegisterRequest,
  RegisterResponse,
  RegisterPluginRequest,
  HeartbeatRequest,
  SetSummaryRequest,
  ListPeersRequest,
  SendMessageRequest,
  PollMessagesRequest,
  PollMessagesResponse,
  Peer,
  Message,
} from "./shared/types.ts";

const PORT = parseInt(process.env.OPENCODE_PEERS_PORT ?? "7900", 10);
const DB_PATH = process.env.OPENCODE_PEERS_DB ?? `${process.env.HOME}/.opencode-peers.db`;

const db = new Database(DB_PATH);
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA busy_timeout = 3000");

db.run(`
  CREATE TABLE IF NOT EXISTS peers (
    id TEXT PRIMARY KEY,
    pid INTEGER NOT NULL,
    cwd TEXT NOT NULL,
    git_root TEXT,
    tty TEXT,
    opencode_port INTEGER,
    plugin_port INTEGER,
    summary TEXT NOT NULL DEFAULT '',
    registered_at TEXT NOT NULL,
    last_seen TEXT NOT NULL
  )
`);

try {
  db.run("ALTER TABLE peers ADD COLUMN plugin_port INTEGER");
} catch {
  // Column already exists
}

db.run(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    text TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (from_id) REFERENCES peers(id),
    FOREIGN KEY (to_id) REFERENCES peers(id)
  )
`);

function cleanStalePeers() {
  const peers = db.query("SELECT id, pid FROM peers").all() as { id: string; pid: number }[];
  for (const peer of peers) {
    try {
      process.kill(peer.pid, 0);
    } catch {
      db.run("DELETE FROM peers WHERE id = ?", [peer.id]);
      db.run("DELETE FROM messages WHERE to_id = ? AND delivered = 0", [peer.id]);
    }
  }
}

cleanStalePeers();
setInterval(cleanStalePeers, 30_000);

const insertPeer = db.prepare(`
  INSERT INTO peers (id, pid, cwd, git_root, tty, opencode_port, plugin_port, summary, registered_at, last_seen)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const updatePluginPort = db.prepare(`
  UPDATE peers SET plugin_port = ? WHERE id = ?
`);

const selectPeerByPid = db.prepare(`
  SELECT id FROM peers WHERE pid = ?
`);

const updateLastSeen = db.prepare(`
  UPDATE peers SET last_seen = ? WHERE id = ?
`);

const updateSummary = db.prepare(`
  UPDATE peers SET summary = ? WHERE id = ?
`);

const deletePeer = db.prepare(`
  DELETE FROM peers WHERE id = ?
`);

const selectAllPeers = db.prepare(`
  SELECT * FROM peers
`);

const selectPeersByDirectory = db.prepare(`
  SELECT * FROM peers WHERE cwd = ?
`);

const selectPeersByGitRoot = db.prepare(`
  SELECT * FROM peers WHERE git_root = ?
`);

const insertMessage = db.prepare(`
  INSERT INTO messages (from_id, to_id, text, sent_at, delivered)
  VALUES (?, ?, ?, ?, 0)
`);

const selectUndelivered = db.prepare(`
  SELECT * FROM messages WHERE to_id = ? AND delivered = 0 ORDER BY sent_at ASC
`);

const markDelivered = db.prepare(`
  UPDATE messages SET delivered = 1 WHERE id = ?
`);

function generateId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

function formatPeerMessage(fromId: string, text: string): string {
  let cwd = "";
  try {
    const sender = db.query("SELECT cwd FROM peers WHERE id = ?").get(fromId) as { cwd: string } | null;
    if (sender) cwd = sender.cwd.split("/").pop() ?? "?";
  } catch {
    // Non-critical
  }
  return `📧 FROM: ${fromId}\n${text}`;
}

async function tryDeliverViaPlugin(toId: string, fromId: string, text: string): Promise<boolean> {
  let peer: { plugin_port: number | null } | null = null;
  try {
    peer = db.query("SELECT plugin_port FROM peers WHERE id = ?").get(toId) as { plugin_port: number | null } | null;
  } catch {
    return false;
  }
  if (!peer?.plugin_port) return false;

  let fromSummary = "";
  let fromCwd = "";
  let fromGitRoot: string | null = null;
  try {
    const sender = db.query("SELECT summary, cwd, git_root FROM peers WHERE id = ?").get(fromId) as { summary: string; cwd: string; git_root: string | null } | null;
    if (sender) {
      fromSummary = sender.summary || "";
      fromCwd = sender.cwd;
      fromGitRoot = sender.git_root;
    }
  } catch {
    // Non-critical
  }

  try {
    const res = await fetch(`http://127.0.0.1:${peer.plugin_port}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        from_id: fromId,
        text,
        from_summary: fromSummary,
        from_cwd: fromCwd,
        from_git_root: fromGitRoot,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function tryDeliverViaOpencode(toId: string, fromId: string, text: string): Promise<boolean> {
  let peer: { opencode_port: number | null } | null = null;
  try {
    peer = db.query("SELECT opencode_port FROM peers WHERE id = ?").get(toId) as { opencode_port: number | null } | null;
  } catch {
    return false;
  }
  if (!peer?.opencode_port) return false;

  const formatted = formatPeerMessage(fromId, text);

  try {
    const sessionsRes = await fetch(`http://127.0.0.1:${peer.opencode_port}/session`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!sessionsRes.ok) return false;

    const sessions = await sessionsRes.json() as Array<{ id: string }>;
    if (sessions.length === 0) return false;

    const latestSession = sessions[sessions.length - 1];

    const msgRes = await fetch(`http://127.0.0.1:${peer.opencode_port}/session/${latestSession.id}/prompt_async`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        parts: [{ type: "text", text: formatted }],
      }),
      signal: AbortSignal.timeout(5000),
    });

    return msgRes.ok;
  } catch {
    return false;
  }
}

const pendingPlugins = new Map<number, number>();

function handleRegister(body: RegisterRequest): RegisterResponse {
  const id = generateId();
  const now = new Date().toISOString();

  const existing = db.query("SELECT id FROM peers WHERE pid = ?").get(body.pid) as { id: string } | null;
  if (existing) {
    deletePeer.run(existing.id);
  }

  let pluginPort = body.plugin_port ?? null;
  if (!pluginPort) {
    const pendingPort = pendingPlugins.get(body.pid);
    if (pendingPort) {
      pluginPort = pendingPort;
      pendingPlugins.delete(body.pid);
    }
  }

  insertPeer.run(id, body.pid, body.cwd, body.git_root, body.tty, body.opencode_port ?? null, pluginPort, body.summary, now, now);
  return { id };
}

function handleRegisterPlugin(body: RegisterPluginRequest): void {
  const existing = selectPeerByPid.all(body.opencode_pid) as { id: string }[];
  if (existing.length > 0) {
    for (const peer of existing) {
      updatePluginPort.run(body.plugin_port, peer.id);
    }
  } else {
    pendingPlugins.set(body.opencode_pid, body.plugin_port);
  }
}

function handleHeartbeat(body: HeartbeatRequest): void {
  updateLastSeen.run(new Date().toISOString(), body.id);
}

function handleSetSummary(body: SetSummaryRequest): void {
  updateSummary.run(body.summary, body.id);
}

function handleListPeers(body: ListPeersRequest): Peer[] {
  let peers: Peer[];

  switch (body.scope) {
    case "machine":
      peers = selectAllPeers.all() as Peer[];
      break;
    case "directory":
      peers = selectPeersByDirectory.all(body.cwd) as Peer[];
      break;
    case "repo":
      if (body.git_root) {
        peers = selectPeersByGitRoot.all(body.git_root) as Peer[];
      } else {
        peers = selectPeersByDirectory.all(body.cwd) as Peer[];
      }
      break;
    default:
      peers = selectAllPeers.all() as Peer[];
  }

  if (body.exclude_id) {
    peers = peers.filter((p) => p.id !== body.exclude_id);
  }

  return peers.filter((p) => {
    try {
      process.kill(p.pid, 0);
      return true;
    } catch {
      deletePeer.run(p.id);
      return false;
    }
  });
}

async function handleSendMessage(body: SendMessageRequest): Promise<{ ok: boolean; error?: string; delivered_via?: string }> {
  let target: { id: string } | null = null;
  try {
    target = db.query("SELECT id FROM peers WHERE id = ?").get(body.to_id) as { id: string } | null;
  } catch {
    return { ok: false, error: `Peer lookup failed` };
  }
  if (!target) {
    return { ok: false, error: `Peer ${body.to_id} not found` };
  }

  const delivered = await tryDeliverViaPlugin(body.to_id, body.from_id, body.text);

  if (delivered) {
    try {
      insertMessage.run(body.from_id, body.to_id, body.text, new Date().toISOString(), 1);
    } catch {
      // Non-critical
    }
    return { ok: true, delivered_via: "plugin" };
  }

  const deliveredLegacy = await tryDeliverViaOpencode(body.to_id, body.from_id, body.text);

  try {
    if (deliveredLegacy) {
      insertMessage.run(body.from_id, body.to_id, body.text, new Date().toISOString(), 1);
      return { ok: true, delivered_via: "opencode" };
    }

    insertMessage.run(body.from_id, body.to_id, body.text, new Date().toISOString(), 0);
    return { ok: true, delivered_via: "poll" };
  } catch {
    return { ok: true, delivered_via: "unknown" };
  }
}

function handlePollMessages(body: PollMessagesRequest): PollMessagesResponse {
  const messages = selectUndelivered.all(body.id) as Message[];

  for (const msg of messages) {
    markDelivered.run(msg.id);
  }

  return { messages };
}

function handleUnregister(body: { id: string }): void {
  deletePeer.run(body.id);
}

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method !== "POST") {
      if (path === "/health") {
        return Response.json({ status: "ok", peers: (selectAllPeers.all() as Peer[]).length });
      }
      return new Response("opencode-peers broker", { status: 200 });
    }

    try {
      const body = await req.json();

      switch (path) {
        case "/register":
          return Response.json(handleRegister(body as RegisterRequest));
        case "/register-plugin":
          handleRegisterPlugin(body as RegisterPluginRequest);
          return Response.json({ ok: true });
        case "/heartbeat":
          handleHeartbeat(body as HeartbeatRequest);
          return Response.json({ ok: true });
        case "/set-summary":
          handleSetSummary(body as SetSummaryRequest);
          return Response.json({ ok: true });
        case "/list-peers":
          return Response.json(handleListPeers(body as ListPeersRequest));
        case "/send-message":
          return Response.json(await handleSendMessage(body as SendMessageRequest));
        case "/poll-messages":
          return Response.json(handlePollMessages(body as PollMessagesRequest));
        case "/unregister":
          handleUnregister(body as { id: string });
          return Response.json({ ok: true });
        default:
          return Response.json({ error: "not found" }, { status: 404 });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return Response.json({ error: msg }, { status: 500 });
    }
  },
});

console.error(`[opencode-peers broker] listening on 127.0.0.1:${PORT} (db: ${DB_PATH})`);
