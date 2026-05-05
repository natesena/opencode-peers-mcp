/**
 * opencode-peers — opencode's MCP-server side of the unified peer messaging system.
 *
 * This package contains:
 *   - server.ts  — MCP server (spawned by opencode, one per window)
 *
 * It connects to the broker daemon in ../unified-peers-mcp, registering itself
 * with `runtime: "opencode"`. The broker, CLI, and all runtime-agnostic logic
 * live there.
 *
 * The companion in-app helper plugin lives at ~/.config/opencode/plugins/opencode-peers.ts.
 */

export {};
