---
description: Use Bun instead of Node.js, npm, pnpm, or vite.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

# opencode-peers

opencode's MCP-server side of the **unified peer messaging system** — a thin client that registers itself against the shared broker (in `../unified-peers-mcp`) with `runtime: "opencode"`.

## Architecture

- `server.ts` — MCP stdio server, one per opencode window. Connects to the unified-peers-mcp broker, exposes the `list_peers` / `send_message` / `set_summary` / `check_messages` tools, and polls the broker every ~1s for incoming messages.
- `shared/summarize.ts` — Auto-summary generation via `gpt-5.4-nano` (used by `server.ts` only).
- `~/.config/opencode/plugins/opencode-peers.ts` — In-app helper plugin loaded inside opencode itself. Exposes a local HTTP `/message` endpoint that the unified-peers-mcp broker calls when an `opencode` peer is the recipient. The helper pushes the text into opencode via `client.tui.appendPrompt` + `client.tui.submitPrompt`.

The broker, the runtime registry, the diagnostic CLI, and shared types all live in the sibling `unified-peers-mcp` repo. **Do not duplicate broker logic here.** If something needs to change broker-side, change it there.

## Running

```bash
# Add to opencode.jsonc:
# "opencode-peers": {
#   "type": "local",
#   "command": ["bun", "/path/to/opencode-peers-mcp/server.ts"],
#   "enabled": true
# }

# Diagnostics (run from the unified-peers-mcp repo, not here):
cd ../unified-peers-mcp && bun cli.ts diagnose
```

## Environment

| Variable | Default | Notes |
|---|---|---|
| `PEERS_PORT` | `7900` | Falls back to legacy `OPENCODE_PEERS_PORT` |

## When changing the in-app helper plugin

The plugin file lives at `~/.config/opencode/plugins/opencode-peers.ts`. After editing it, the user must restart opencode for changes to load — the plugin is loaded once at opencode startup. Mention this when shipping plugin changes.

## Bun

- `bun <file>` instead of `node <file>` / `ts-node <file>`
- `bun install` instead of npm/yarn/pnpm
- `Bun.serve()`, `bun:sqlite`, `Bun.file` — don't use express / better-sqlite3 / node:fs
- Bun auto-loads `.env`
