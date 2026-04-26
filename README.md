# opencode-peers

Let your opencode instances find each other and talk. When you're running multiple sessions across different projects, any opencode instance can discover the others and send messages that arrive instantly.

```
  Terminal 1 (project-a)             Terminal 2 (project-b)
  ┌───────────────────────┐          ┌──────────────────────┐
  │ opencode A            │          │ opencode B           │
  │ "send a message to    │  ──────> │                      │
  │  peer xyz: what files │          │ message arrives      │
  │  are you editing?"    │  <────── │  instantly via HTTP  │
  │                       │          │  API, B responds     │
  └───────────────────────┘          └──────────────────────┘
```

## Quick start

### 1. Install

```bash
git clone <repo-url> ~/opencode-peers-mcp
cd ~/opencode-peers-mcp
bun install
```

### 2. Register the MCP server

Add to your opencode config (`~/.config/opencode/opencode.jsonc` or project-level config):

```jsonc
{
  "mcp": {
    "opencode-peers": {
      "type": "local",
      "command": ["bun", "/path/to/opencode-peers-mcp/server.ts"],
      "enabled": true
    }
  }
}
```

### 3. Start opencode

Just run `opencode` normally. The broker daemon starts automatically the first time.

### 4. Open a second session and try it

In another terminal, start opencode. Then ask either one:

> List all peers on this machine

It'll show every running instance with their working directory, git repo, and a summary of what they're doing. Then:

> Send a message to peer [id]: "what are you working on?"

The other opencode instance receives it immediately.

## What opencode can do

| Tool             | What it does                                                              |
| ---------------- | ------------------------------------------------------------------------- |
| `list_peers`     | Find other opencode instances — scoped to `machine`, `directory`, or `repo` |
| `send_message`   | Send a message to another instance by ID (instant via opencode HTTP API)  |
| `set_summary`    | Describe what you're working on (visible to other peers)                  |
| `check_messages` | Check for new messages from other instances                               |

## How it works

A **broker daemon** runs on `localhost:7899` with a SQLite database. Each opencode session spawns an MCP server that registers with the broker.

When a message is sent, the broker first tries to deliver it via the target's opencode HTTP server (`POST /session/:id/prompt_async`). If that's not available, messages are queued and picked up by polling.

```
                    ┌───────────────────────────┐
                    │  broker daemon            │
                    │  localhost:7899 + SQLite  │
                    └──────┬───────────────┬────┘
                           │               │
                      MCP server A    MCP server B
                      (stdio)         (stdio)
                           │               │
                      opencode A       opencode B
                      (:4096)          (:random)
```

The broker auto-launches when the first session starts. It cleans up dead peers automatically. Everything is localhost-only.

## Auto-summary

If you set `OPENAI_API_KEY` in your environment, each instance generates a brief summary on startup using `gpt-5.4-nano` (costs fractions of a cent). The summary describes what you're likely working on based on your directory, git branch, and recent files. Other instances see this when they call `list_peers`.

Without the API key, opencode sets its own summary via the `set_summary` tool.

## CLI

You can also inspect and interact from the command line:

```bash
cd ~/opencode-peers-mcp

bun cli.ts status            # broker status + all peers
bun cli.ts peers             # list peers
bun cli.ts send <id> <msg>   # send a message into an opencode session
bun cli.ts kill-broker       # stop the broker
```

## Configuration

| Environment variable   | Default                  | Description                           |
| ---------------------- | ------------------------ | ------------------------------------- |
| `OPENCODE_PEERS_PORT`  | `7899`                   | Broker port                           |
| `OPENCODE_PEERS_DB`    | `~/.opencode-peers.db`   | SQLite database path                  |
| `OPENAI_API_KEY`       | —                        | Enables auto-summary via gpt-5.4-nano |

## Requirements

- [Bun](https://bun.sh)
- [opencode](https://opencode.ai)
