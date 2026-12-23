import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp";
export const DEFAULT_EXA_MCP_TOOLS = [
  "web_search_exa",
  "web_fetch_exa",
  "web_search_advanced_exa",
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMissingBinaryError(err) {
  return Boolean(err && typeof err === "object" && err.code === "ENOENT");
}

function sanitizeExecError(err, secret = null) {
  const parts = [];
  const stderr = err?.stderr?.toString?.() || "";
  const stdout = err?.stdout?.toString?.() || "";
  if (stderr.trim()) parts.push(stderr.trim());
  else if (stdout.trim()) parts.push(stdout.trim());
  else parts.push(err instanceof Error ? err.message : String(err || "Command failed"));
  let msg = parts.join(" ");
  if (secret) {
    msg = msg.split(secret).join("[REDACTED]");
  }
  return msg.replace(/\s+/g, " ").trim().slice(0, 200);
}

function configureCursorServer(serverName, entry, home = homedir(), { preserveExisting = false } = {}) {
  const cursorDir = join(home, ".cursor");
  if (!existsSync(cursorDir)) return { client: "cursor", status: "skipped" };

  const mcpFile = join(cursorDir, "mcp.json");
  let config = {};
  if (existsSync(mcpFile)) {
    try {
      const parsed = JSON.parse(readFileSync(mcpFile, "utf8"));
      if (!isPlainObject(parsed)) {
        return { client: "cursor", status: "error", reason: "Existing ~/.cursor/mcp.json must be a JSON object" };
      }
      if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
        return { client: "cursor", status: "error", reason: "Existing ~/.cursor/mcp.json has a non-object mcpServers field" };
      }
      config = parsed;
    } catch {
      return { client: "cursor", status: "error", reason: "Existing ~/.cursor/mcp.json is invalid JSON" };
    }
  }

  if (preserveExisting && config.mcpServers && Object.hasOwn(config.mcpServers, serverName)) {
    return {
      client: "cursor",
      status: "skipped",
      path: mcpFile,
      note: `MCP server "${serverName}" is already configured in ${mcpFile}; edit or remove it manually to replace.`,
    };
  }

  const next = {
    ...config,
    mcpServers: {
      ...(config.mcpServers || {}),
      [serverName]: entry,
    },
  };

  const targetFile = existsSync(mcpFile) ? realpathSync(mcpFile) : mcpFile;
  const tmpFile = `${targetFile}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
    writeFileSync(tmpFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpFile, 0o600);
      } catch (err) {
        if (!err || (err.code !== "EOPNOTSUPP" && err.code !== "ENOSYS")) {
          throw err;
        }
      }
    }
    renameSync(tmpFile, targetFile);
    return { client: "cursor", status: "configured", path: mcpFile };
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    return { client: "cursor", status: "error", reason: sanitizeExecError(err) };
  }
}

function isAlreadyExistsError(err) {
  const text = [
    err?.stderr?.toString?.() || "",
    err?.stdout?.toString?.() || "",
    err?.message || "",
  ].join(" ");
  return /already exists|duplicate/i.test(text);
}

function configureClaudeCodeServer(
  serverName,
  endpoint,
  { header = null, secret = null, removeUnscoped = false, strictErrors = false } = {},
  exec = execFileSync,
) {
  // For non-strict HeyAlgo login refreshes, preserve prior remove-then-add behavior.
  // For strict Exa installs, never destructively delete an existing entry before confirming add succeeds.
  if (!strictErrors) {
    const removeAttempts = removeUnscoped
      ? [
          ["mcp", "remove", "-s", "user", serverName],
          ["mcp", "remove", serverName],
        ]
      : [["mcp", "remove", "-s", "user", serverName]];

    for (const removeArgs of removeAttempts) {
      try {
        exec("claude", removeArgs, { stdio: "ignore", timeout: 10_000 });
      } catch {
        // Entry may not exist yet or `claude` may not be installed.
      }
    }
  }

  const addArgs = ["mcp", "add", "--transport", "http", "--scope", "user", serverName, endpoint];
  if (header) addArgs.push("--header", header);

  const execOpts = strictErrors
    ? { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10_000 }
    : { stdio: "ignore", timeout: 10_000 };

  try {
    exec("claude", addArgs, execOpts);
    return { client: "claude-code", status: "configured" };
  } catch (err) {
    if (!strictErrors || isMissingBinaryError(err)) {
      return { client: "claude-code", status: "skipped" };
    }
    if (isAlreadyExistsError(err)) {
      return {
        client: "claude-code",
        status: "skipped",
        note: `MCP server "${serverName}" is already configured; remove it manually to replace.`,
      };
    }
    return { client: "claude-code", status: "error", reason: sanitizeExecError(err, secret) };
  }
}

function configureCodexServer(
  serverName,
  endpoint,
  { note = null, strictErrors = false } = {},
  exec = execFileSync,
) {
  if (!strictErrors) {
    try {
      exec("codex", ["mcp", "remove", serverName], { stdio: "ignore", timeout: 10_000 });
    } catch {
      // Entry may not exist yet or `codex` may not be installed.
    }
  }

  const execOpts = strictErrors
    ? { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10_000 }
    : { stdio: "ignore", timeout: 10_000 };

  try {
    exec("codex", ["mcp", "add", serverName, "--url", endpoint], execOpts);
    return note ? { client: "codex", status: "configured", note } : { client: "codex", status: "configured" };
  } catch (err) {
    if (!strictErrors || isMissingBinaryError(err)) {
      return { client: "codex", status: "skipped" };
    }
    if (isAlreadyExistsError(err)) {
      return {
        client: "codex",
        status: "skipped",
        note: `MCP server "${serverName}" is already configured; remove it manually to replace.`,
      };
    }
    return { client: "codex", status: "error", reason: sanitizeExecError(err) };
  }
}

/**
 * Safely merges the HeyAlgo MCP server into Cursor's `~/.cursor/mcp.json` if Cursor is installed.
 */
export function configureCursorMcp(endpoint, token, home = homedir()) {
  return configureCursorServer(
    "heyalgo",
    { url: endpoint, headers: { Authorization: `Bearer ${token}` } },
    home,
  );
}

/**
 * Configures Claude Code MCP via `claude mcp add` when the `claude` CLI is available on PATH.
 */
export function configureClaudeCodeMcp(endpoint, token, exec = execFileSync) {
  return configureClaudeCodeServer(
    "heyalgo",
    endpoint,
    { header: `Authorization: Bearer ${token}`, secret: token, removeUnscoped: true, strictErrors: false },
    exec,
  );
}

/**
 * Configures OpenAI Codex CLI MCP via `codex mcp add` when `codex` is available on PATH.
 */
export function configureCodexMcp(endpoint, exec = execFileSync) {
  return configureCodexServer(
    "heyalgo",
    endpoint,
    { note: "Run `codex mcp login heyalgo` to finish OAuth sign-in.", strictErrors: false },
    exec,
  );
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

/**
 * Builds an Exa hosted MCP URL with optional comma-separated tool filtering.
 */
export function buildExaMcpUrl(tools = DEFAULT_EXA_MCP_TOOLS) {
  const list = (Array.isArray(tools) ? tools : String(tools || "").split(","))
    .map((t) => String(t).trim())
    .filter(Boolean);
  if (!list.length) return EXA_MCP_ENDPOINT;
  return `${EXA_MCP_ENDPOINT}?tools=${list.map(encodeURIComponent).join(",")}`;
}

/**
 * Safely merges Exa's hosted MCP server into Cursor's `~/.cursor/mcp.json` if Cursor is installed.
 */
export function configureCursorExaMcp(endpoint, apiKey = null, home = homedir()) {
  const entry = apiKey ? { url: endpoint, headers: { "x-api-key": apiKey } } : { url: endpoint };
  return configureCursorServer("exa", entry, home, { preserveExisting: true });
}

/**
 * Configures Exa's hosted MCP server in Claude Code (user scope only; never removes project-local configs).
 * When keyed auth is requested, passes the `${EXA_API_KEY}` env reference rather than a literal secret on argv.
 */
export function configureClaudeCodeExaMcp(endpoint, apiKey = null, exec = execFileSync) {
  const result = configureClaudeCodeServer(
    "exa",
    endpoint,
    {
      header: apiKey ? "x-api-key: ${EXA_API_KEY}" : null,
      secret: apiKey,
      removeUnscoped: false,
      strictErrors: true,
    },
    exec,
  );
  if (apiKey && result.status === "configured") {
    return {
      ...result,
      note: "Uses ${EXA_API_KEY} env reference (export EXA_API_KEY in Claude Code's launch environment; no literal secret passed on argv).",
    };
  }
  return result;
}

/**
 * Configures Exa's hosted MCP server in OpenAI Codex CLI via `codex mcp add`.
 */
export function configureCodexExaMcp(endpoint, exec = execFileSync, apiKey = null) {
  const note = apiKey
    ? "Codex CLI does not inject custom headers; Exa MCP was added without x-api-key."
    : null;
  return configureCodexServer("exa", endpoint, { note, strictErrors: true }, exec);
}

/**
 * Auto-installs Exa's hosted MCP server into detected local AI coding clients.
 */
export function autoConfigureExaMcpClients({
  tools = DEFAULT_EXA_MCP_TOOLS,
  apiKey = null,
  home = homedir(),
  exec = execFileSync,
} = {}) {
  const endpoint = buildExaMcpUrl(tools);
  return {
    endpoint,
    clients: [
      configureClaudeCodeExaMcp(endpoint, apiKey, exec),
      configureCodexExaMcp(endpoint, exec, apiKey),
      configureCursorExaMcp(endpoint, apiKey, home),
    ],
  };
}
