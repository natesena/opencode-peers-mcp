# opencode-peers

opencode's MCP-server side of the **unified peer messaging system**. Let your opencode windows find each other — and any Claude Code instances on the same machine — and talk.

```
  Terminal 1 (project-a)             Terminal 2 (project-b)
  ┌───────────────────────┐          ┌──────────────────────┐
  │ opencode A            │          │ opencode B           │
  │ "send peer xyz: what  │  ──────> │                      │
  │  are you editing?"    │          │ message arrives in   │
  │                       │  <────── │  TUI instantly,      │
  │                       │          │  B responds          │
  └───────────────────────┘          └──────────────────────┘
```

opencode peers also see Claude Code peers (and vice versa) as long as both run on the same machine, because the broker is shared.

## Where the pieces live

```
opencode-peers-mcp (this repo)         unified-peers-mcp (../unified-peers-mcp)
─────────────────                      ────────────────────────────────
• server.ts (per-window MCP server)    • broker.ts (shared daemon)
• ~/.config/opencode/plugins/          • cli.ts (diagnose / status / etc)
    opencode-peers.ts (in-app helper)  • shared/runtimes.ts (extensibility surface)
• shared/summarize.ts (auto-summary)   • shared/types.ts
```

This repo is now a thin client. The broker, CLI, and runtime registry live in `unified-peers-mcp`. **Don't add broker logic here.**

## Quick start

### 1. Clone and install both repos

```bash
git clone <unified-peers-mcp-url>      ~/Documents/code/unified-peers-mcp
git clone <opencode-peers-url>     ~/Documents/code/opencode-peers-mcp
cd ~/Documents/code/unified-peers-mcp      && bun install
cd ~/Documents/code/opencode-peers-mcp && bun install
```

The repos must be siblings — `server.ts` reaches the unified broker via `../unified-peers-mcp/broker.ts`.

### 2. Register the MCP server with opencode

Add to your opencode config (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "mcp": {
    "opencode-peers": {
      "type": "local",
      "command": ["bun", "/Users/you/Documents/code/opencode-peers-mcp/server.ts"],
      "enabled": true
    }
  }
}
```

### 3. Install the in-app helper plugin

Copy or symlink the helper to opencode's plugins directory:

```bash
cp ~/Documents/code/opencode-peers-mcp/plugins/opencode-peers.ts \
   ~/.config/opencode/plugins/opencode-peers.ts
```

*(The helper file currently lives in `~/.config/opencode/plugins/opencode-peers.ts` directly; if you don't have a copy in this repo, the canonical path is opencode's plugin dir.)*

### 4. Start opencode

The broker auto-launches on first run. Open a second opencode window or a Claude Code instance — both will register against the same broker.

## Tools your agent gets

| Tool             | What it does                                                                |
| ---------------- | --------------------------------------------------------------------------- |
| `list_peers`     | Find other peers — scoped to `machine`, `directory`, or `repo`              |
| `send_message`   | Send a message to another peer by ID (instant if their runtime supports it) |
| `set_summary`    | Describe what you're working on (visible to other peers)                    |
| `check_messages` | Pull queued messages (polled automatically; this is a manual fallback)      |

## Diagnostics

Run from the unified-peers-mcp repo:

```bash
cd ~/Documents/code/unified-peers-mcp
bun cli.ts diagnose
```

This shows broker status, every peer (with runtime tag), opencode helper reachability, opencode conversation tree, last delivery method, and any orphan port files.

## Environment

| Variable | Default | Notes |
|---|---|---|
| `PEERS_PORT` | `7900` | Falls back to legacy `OPENCODE_PEERS_PORT` |
| `OPENAI_API_KEY` | — | Enables auto-summary via gpt-5.4-nano on startup |

## Requirements

- [Bun](https://bun.sh)
- [opencode](https://opencode.ai)
- The `unified-peers-mcp` sibling repo
