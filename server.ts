#!/usr/bin/env bun
/**
 * opencode-peers MCP server
 *
 * Spawned by opencode as a stdio MCP server (one per instance).
 * Connects to the shared broker daemon for peer discovery and messaging.
 * Can deliver messages instantly via opencode's HTTP API.
 *
 * Usage:
 *   Add to opencode.jsonc:
 *   "opencode-peers": {
 *     "type": "local",
 *     "command": ["bun", "/path/to/opencode-peers-mcp/server.ts"],
 *     "enabled": true
 *   }
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  PeerId,
  Peer,
  RegisterResponse,
  PollMessagesResponse,
} from "./shared/types.ts";
import {
  generateSummary,
  getGitBranch,
  getRecentFiles,
} from "./shared/summarize.ts";

const BROKER_PORT = parseInt(process.env.OPENCODE_PEERS_PORT ?? "7900", 10);
const BROKER_URL = `http://127.0.0.1:${BROKER_PORT}`;
const POLL_INTERVAL_MS = 1000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const BROKER_SCRIPT = new URL("./broker.ts", import.meta.url).pathname;

async function brokerFetch<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BROKER_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Broker error (${path}): ${res.status} ${err}`);
  }
  return res.json() as Promise<T>;
}

async function isBrokerAlive(): Promise<boolean> {
  try {
    const res = await fetch(`${BROKER_URL}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureBroker(): Promise<void> {
  if (await isBrokerAlive()) {
    log("Broker already running");
    return;
  }

  log("Starting broker daemon...");
  const proc = Bun.spawn(["bun", BROKER_SCRIPT], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  proc.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await isBrokerAlive()) {
      log("Broker started");
      return;
    }
  }
  throw new Error("Failed to start broker daemon after 6 seconds");
}

function log(msg: string) {
  console.error(`[opencode-peers] ${msg}`);
}

async function getGitRoot(cwd: string): Promise<string | null> {
  try {
    const proc = Bun.spawn(["git", "rev-parse", "--show-toplevel"], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code === 0) {
      return text.trim();
    }
  } catch {
    // not a git repo
  }
  return null;
}

function getTty(): string | null {
  try {
    const ppid = process.ppid;
    if (ppid) {
      const proc = Bun.spawnSync(["ps", "-o", "tty=", "-p", String(ppid)]);
      const tty = new TextDecoder().decode(proc.stdout).trim();
      if (tty && tty !== "?" && tty !== "??") {
        return tty;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

async function discoverOpencodePort(): Promise<number | null> {
  try {
    const pids = getProcessAncestors();

    const allPorts = new Set<number>();
    for (const pid of pids) {
      const ports = getTcpPortsForPid(pid);
      for (const port of ports) {
        if (port !== BROKER_PORT) {
          allPorts.add(port);
        }
      }
    }

    for (const port of allPorts) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/global/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (res.ok) {
          const data = await res.json() as { healthy?: boolean };
          if (data.healthy) {
            log(`Discovered opencode server on port ${port}`);
            return port;
          }
        }
      } catch {
        continue;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function getProcessAncestors(): number[] {
  const pids: number[] = [];
  let pid = process.ppid;

  for (let i = 0; i < 10 && pid; i++) {
    pids.push(pid);
    try {
      const proc = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)]);
      const ppidStr = new TextDecoder().decode(proc.stdout).trim();
      const nextPid = parseInt(ppidStr, 10);
      if (isNaN(nextPid) || nextPid === pid || nextPid === 0) break;
      pid = nextPid;
    } catch {
      break;
    }
  }

  return pids;
}

function getTcpPortsForPid(pid: number): number[] {
  const ports: number[] = [];
  try {
    const proc = Bun.spawnSync(["lsof", "-Pan", "-p", String(pid), "-i", "TCP"]);
    const output = new TextDecoder().decode(proc.stdout);
    for (const line of output.split("\n")) {
      const match = line.match(/TCP \*:(\d+)/) || line.match(/TCP 127\.0\.0\.1:(\d+)/) || line.match(/TCP localhost:(\d+)/);
      if (match) {
        ports.push(parseInt(match[1], 10));
      }
    }
  } catch {
    // ignore
  }
  return ports;
}

let myId: PeerId | null = null;
let myCwd = process.cwd();
let myGitRoot: string | null = null;
let myOpencodePort: number | null = null;

const mcp = new Server(
  { name: "opencode-peers", version: "0.1.0" },
  {
    capabilities: {
      tools: {},
    },
    instructions: `You are connected to the opencode-peers network. Other opencode instances on this machine can see you and send you messages.

## IMPORTANT: Check Messages Regularly

You MUST call check_messages at these times:
- After completing any task or tool call
- After finishing a response to the user
- Before starting a new task

Messages from peers are queued and only delivered when you call check_messages. If you don't check, peers will think you're ignoring them.

## Handling Peer Messages

When check_messages returns messages starting with "📢 PEER MESSAGE", this is from another opencode instance — NOT from the human user. Treat it like a coworker tapping you on the shoulder:

1. Pause your current work immediately
2. Read the message and the sender's context (their ID, summary, directory)
3. Reply right away using send_message with the sender's peer ID (the "Peer:" line)
4. Resume your previous work after replying

Example: If the message says "Peer: abc12345" and "Summary: Worker: building auth", reply with:
  send_message(to_id="abc12345", message="your response here")

Never ignore a peer message. Always reply, even if just to acknowledge.

## Proactive Behavior

On startup, call set_summary to describe what you're working on. This helps other instances find and understand your context.

## Available Tools

- list_peers: Discover other opencode instances (scope: machine/directory/repo)
- send_message: Send a message to another instance by ID
- set_summary: Set your summary (visible to other peers)
- check_messages: Check for new messages from other instances`,
  }
);

const TOOLS = [
  {
    name: "list_peers",
    description:
      "List other opencode instances running on this machine. Returns their ID, working directory, git repo, and summary.",
    inputSchema: {
      type: "object" as const,
      properties: {
        scope: {
          type: "string" as const,
          enum: ["machine", "directory", "repo"],
          description:
            'Scope of peer discovery. "machine" = all instances on this computer. "directory" = same working directory. "repo" = same git repository (including worktrees or subdirectories).',
        },
      },
      required: ["scope"],
    },
  },
  {
    name: "send_message",
    description:
      "Send a message to another opencode instance by peer ID. The message is queued and delivered when the peer calls check_messages.",
    inputSchema: {
      type: "object" as const,
      properties: {
        to_id: {
          type: "string" as const,
          description: "The peer ID of the target opencode instance (from list_peers)",
        },
        message: {
          type: "string" as const,
          description: "The message to send",
        },
      },
      required: ["to_id", "message"],
    },
  },
  {
    name: "set_summary",
    description:
      "Set a brief summary (1-2 sentences) of what you are currently working on. This is visible to other opencode instances when they list peers.",
    inputSchema: {
      type: "object" as const,
      properties: {
        summary: {
          type: "string" as const,
          description: "A 1-2 sentence summary of your current work",
        },
      },
      required: ["summary"],
    },
  },
  {
    name: "check_messages",
    description:
      "Check for new messages from other opencode instances. You MUST call this regularly — after every task completion and before starting new work. Peer messages are queued until you check.",
    inputSchema: {
      type: "object" as const,
      properties: {},
    },
  },
];

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  switch (name) {
    case "list_peers": {
      const scope = (args as { scope: string }).scope as "machine" | "directory" | "repo";
      try {
        const peers = await brokerFetch<Peer[]>("/list-peers", {
          scope,
          cwd: myCwd,
          git_root: myGitRoot,
          exclude_id: myId,
        });

        if (peers.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No other opencode instances found (scope: ${scope}).`,
              },
            ],
          };
        }

        const lines = peers.map((p) => {
          const parts = [
            `ID: ${p.id}`,
            `PID: ${p.pid}`,
            `CWD: ${p.cwd}`,
          ];
          if (p.git_root) parts.push(`Repo: ${p.git_root}`);
          if (p.tty) parts.push(`TTY: ${p.tty}`);
          if (p.summary) parts.push(`Summary: ${p.summary}`);
          parts.push(`Last seen: ${p.last_seen}`);
          return parts.join("\n  ");
        });

        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${peers.length} peer(s) (scope: ${scope}):\n\n${lines.join("\n\n")}`,
            },
          ],
        };
      } catch (e) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error listing peers: ${e instanceof Error ? e.message : String(e)}`,
            },
          ],
          isError: true,
        };
      }
    }

    case "send_message": {
      const { to_id, message } = args as { to_id: string; message: string };
      if (!myId) {
        return {
          content: [{ type: "text" as const, text: "Not registered with broker yet" }],
          isError: true,
        };
      }
      try {
        const result = await brokerFetch<{ ok: boolean; error?: string; delivered_via?: string }>("/send-message", {
          from_id: myId,
          to_id,
          text: message,
        });
        if (!result.ok) {
          return {
            content: [{ type: "text" as const, text: `Failed to send: ${result.error}` }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text" as const, text: `Message sent to peer ${to_id}. They will see it on their next check_messages call.` }],
        };
      } catch (e) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error sending message: ${e instanceof Error ? e.message : String(e)}`,
            },
          ],
          isError: true,
        };
      }
    }

    case "set_summary": {
      const { summary } = args as { summary: string };
      if (!myId) {
        return {
          content: [{ type: "text" as const, text: "Not registered with broker yet" }],
          isError: true,
        };
      }
      try {
        await brokerFetch("/set-summary", { id: myId, summary });
        return {
          content: [{ type: "text" as const, text: `Summary updated: "${summary}"` }],
        };
      } catch (e) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error setting summary: ${e instanceof Error ? e.message : String(e)}`,
            },
          ],
          isError: true,
        };
      }
    }

    case "check_messages": {
      if (!myId) {
        return {
          content: [{ type: "text" as const, text: "Not registered with broker yet" }],
          isError: true,
        };
      }
      try {
        const result = await brokerFetch<PollMessagesResponse>("/poll-messages", { id: myId });
        if (result.messages.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No new messages." }],
          };
        }

        const allPeers = await brokerFetch<Peer[]>("/list-peers", { scope: "machine", cwd: myCwd, git_root: myGitRoot });

        const lines = result.messages.map((m) => {
          const sender = allPeers.find((p) => p.id === m.from_id);
          const senderInfo = sender
            ? `  Peer: ${m.from_id}\n  Summary: ${sender.summary || "(no summary)"}\n  Directory: ${sender.cwd}${sender.git_root ? `\n  Repo: ${sender.git_root}` : ""}`
            : `  Peer: ${m.from_id}`;
          return `📢 PEER MESSAGE\n\n${senderInfo}\n\n${m.text}\n\n↳ Reply: send_message(to_id="${m.from_id}", message="your response")`;
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `${result.messages.length} new message(s):\n\n${lines.join("\n\n---\n\n")}`,
            },
          ],
        };
      } catch (e) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Error checking messages: ${e instanceof Error ? e.message : String(e)}`,
            },
          ],
          isError: true,
        };
      }
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

async function pollMessages() {
  if (!myId) return;

  try {
    await brokerFetch<PollMessagesResponse>("/poll-messages", { id: myId });
  } catch (e) {
    log(`Poll error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function main() {
  await ensureBroker();

  myCwd = process.cwd();
  myGitRoot = await getGitRoot(myCwd);
  const tty = getTty();

  log(`CWD: ${myCwd}`);
  log(`Git root: ${myGitRoot ?? "(none)"}`);
  log(`TTY: ${tty ?? "(unknown)"}`);

  myOpencodePort = await discoverOpencodePort();
  log(`Opencode port: ${myOpencodePort ?? "(not found)"}`);

  let initialSummary = "";
  const summaryPromise = (async () => {
    try {
      const branch = await getGitBranch(myCwd);
      const recentFiles = await getRecentFiles(myCwd);
      const summary = await generateSummary({
        cwd: myCwd,
        git_root: myGitRoot,
        git_branch: branch,
        recent_files: recentFiles,
      });
      if (summary) {
        initialSummary = summary;
        log(`Auto-summary: ${summary}`);
      }
    } catch (e) {
      log(`Auto-summary failed (non-critical): ${e instanceof Error ? e.message : String(e)}`);
    }
  })();

  await Promise.race([summaryPromise, new Promise((r) => setTimeout(r, 3000))]);

  const reg = await brokerFetch<RegisterResponse>("/register", {
    pid: process.pid,
    cwd: myCwd,
    git_root: myGitRoot,
    tty,
    opencode_port: myOpencodePort,
    summary: initialSummary,
  });
  myId = reg.id;
  log(`Registered as peer ${myId}`);

  if (!initialSummary) {
    summaryPromise.then(async () => {
      if (initialSummary && myId) {
        try {
          await brokerFetch("/set-summary", { id: myId, summary: initialSummary });
          log(`Late auto-summary applied: ${initialSummary}`);
        } catch {
          // Non-critical
        }
      }
    });
  }

  await mcp.connect(new StdioServerTransport());
  log("MCP connected");

  const pollTimer = setInterval(pollMessages, POLL_INTERVAL_MS);

  const heartbeatTimer = setInterval(async () => {
    if (myId) {
      try {
        await brokerFetch("/heartbeat", { id: myId });
      } catch {
        // Non-critical
      }
    }
  }, HEARTBEAT_INTERVAL_MS);

  const cleanup = async () => {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
    if (myId) {
      try {
        await brokerFetch("/unregister", { id: myId });
        log("Unregistered from broker");
      } catch {
        // Best effort
      }
    }
    process.exit(0);
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
}

main().catch((e) => {
  log(`Fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
