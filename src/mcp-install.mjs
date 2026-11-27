import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Safely merges the HeyAlgo MCP server into Cursor's `~/.cursor/mcp.json` if Cursor is installed.
 */
export function configureCursorMcp(endpoint, token, home = homedir()) {
  const cursorDir = join(home, ".cursor");
  if (!existsSync(cursorDir)) return { client: "cursor", status: "skipped" };

  const mcpFile = join(cursorDir, "mcp.json");
  let config = {};
  if (existsSync(mcpFile)) {
    try {
      config = JSON.parse(readFileSync(mcpFile, "utf8")) || {};
    } catch {
      return { client: "cursor", status: "error", reason: "Existing ~/.cursor/mcp.json is invalid JSON" };
    }
  }

  const next = {
    ...config,
    mcpServers: {
      ...(config.mcpServers || {}),
      heyalgo: {
        url: endpoint,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  };

  mkdirSync(dirname(mcpFile), { recursive: true });
  writeFileSync(mcpFile, `${JSON.stringify(next, null, 2)}\n`);
  return { client: "cursor", status: "configured", path: mcpFile };
}

/**
 * Configures Claude Code MCP via `claude mcp add` when the `claude` CLI is available on PATH.
 */
export function configureClaudeCodeMcp(endpoint, token) {
  try {
    execFileSync(
      "claude",
      [
        "mcp",
        "add",
        "--transport",
        "http",
        "--scope",
        "user",
        "heyalgo",
        endpoint,
        "--header",
        `Authorization: Bearer ${token}`,
      ],
      { stdio: "ignore", timeout: 10_000 },
    );
    return { client: "claude-code", status: "configured" };
  } catch {
    return { client: "claude-code", status: "skipped" };
  }
}

/**
 * Auto-installs HeyAlgo MCP into detected local AI coding clients.
 */
export function autoConfigureMcpClients(endpoint, token, home = homedir()) {
  return [configureClaudeCodeMcp(endpoint, token), configureCursorMcp(endpoint, token, home)];
}
