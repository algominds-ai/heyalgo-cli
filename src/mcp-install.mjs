import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

  mkdirSync(dirname(mcpFile), { recursive: true, mode: 0o700 });
  writeFileSync(mcpFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(mcpFile, 0o600);
  } catch {
    // Windows / restricted filesystems may ignore chmod.
  }
  return { client: "cursor", status: "configured", path: mcpFile };
}

/**
 * Configures Claude Code MCP via `claude mcp add` when the `claude` CLI is available on PATH.
 * Removes any stale `heyalgo` entry first so re-running `heyalgo login` refreshes the token cleanly.
 */
export function configureClaudeCodeMcp(endpoint, token, exec = execFileSync) {
  for (const removeArgs of [
    ["mcp", "remove", "-s", "user", "heyalgo"],
    ["mcp", "remove", "heyalgo"],
  ]) {
    try {
      exec("claude", removeArgs, { stdio: "ignore", timeout: 10_000 });
    } catch {
      // Entry may not exist yet or `claude` may not be installed.
    }
  }

  try {
    exec(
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
 * Configures OpenAI Codex CLI MCP via `codex mcp add` when `codex` is available on PATH.
 * Uses the hosted Streamable HTTP endpoint so Codex can complete 1-click OAuth (`codex mcp login heyalgo`).
 */
export function configureCodexMcp(endpoint, exec = execFileSync) {
  try {
    exec("codex", ["mcp", "remove", "heyalgo"], { stdio: "ignore", timeout: 10_000 });
  } catch {
    // Entry may not exist yet or `codex` may not be installed.
  }

  try {
    exec("codex", ["mcp", "add", "heyalgo", "--url", endpoint], { stdio: "ignore", timeout: 10_000 });
    return { client: "codex", status: "configured", note: "Run `codex mcp login heyalgo` to finish OAuth sign-in." };
  } catch {
    return { client: "codex", status: "skipped" };
  }
}

/**
 * Auto-installs HeyAlgo MCP into detected local AI coding clients.
 */
export function autoConfigureMcpClients(endpoint, token, home = homedir(), exec = execFileSync) {
  return [
    configureClaudeCodeMcp(endpoint, token, exec),
    configureCodexMcp(endpoint, exec),
    configureCursorMcp(endpoint, token, home),
  ];
}
