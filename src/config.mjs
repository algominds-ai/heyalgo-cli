import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_ORIGIN = "https://app.heyalgo.ai";

export function configPath(env = process.env) {
  if (env.HEYALGO_CONFIG_PATH) return env.HEYALGO_CONFIG_PATH;
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "heyalgo", "config.json");
}

export function resolveOrigin(env = process.env) {
  return (env.HEYALGO_ORIGIN || DEFAULT_ORIGIN).replace(/\/+$/, "");
}

export function readConfig(env = process.env) {
  const envKey = env.HEYALGO_API_KEY?.trim() || env.HEYALGO_MCP_KEY?.trim();
  const explicitOrigin = env.HEYALGO_ORIGIN?.trim().replace(/\/+$/, "") || null;
  const file = configPath(env);

  let stored = {};
  if (existsSync(file)) {
    try {
      stored = JSON.parse(readFileSync(file, "utf8")) || {};
    } catch {
      stored = {};
    }
  }

  const origin = explicitOrigin || stored.origin || DEFAULT_ORIGIN;
  const mcpEndpoint = explicitOrigin
    ? `${explicitOrigin}/api/mcp`
    : stored.mcpEndpoint || `${origin}/api/mcp`;

  return {
    accessToken: envKey || stored.accessToken || null,
    mcpEndpoint,
    workspaceId: stored.workspaceId || null,
    keyPrefix: stored.keyPrefix || null,
    origin,
  };
}

export function writeConfig(data, env = process.env) {
  const file = configPath(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows / restricted filesystems may ignore chmod.
  }
  return file;
}

export function clearConfig(env = process.env) {
  const file = configPath(env);
  if (existsSync(file)) rmSync(file, { force: true });
}
