import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { DEFAULT_ORIGIN } from "./config.mjs";
import { configureT3CodeMcp } from "./mcp-install.mjs";

const SERVER = "heyalgo";
// The tool sets in HeyAlgo's public docs. The server answers an unknown name with the full set, so a typo must stop here.
const PROFILES = ["core", "research", "enterprise", "full"];
const APPS = {
  "claude-code": { label: "Claude Code", install: installClaudeCode },
  "claude-desktop": { label: "Claude Desktop", install: installClaudeDesktop },
  codex: { label: "Codex", install: installCodex },
  cursor: { label: "Cursor", install: installCursor },
  "t3-code": { label: "T3 Code", install: installT3Code },
};

export const INSTALL_HELP = `heyalgo install — Add the hosted HeyAlgo MCP server to the AI apps on this computer (no login needed)

Usage:
  npx --yes github:algominds-ai/heyalgo-cli install [options]

Sets up Claude Code, Codex, Cursor and T3 Code when they are installed, and prints the page to open
for Claude Desktop. Your other MCP servers stay as they are, and each changed file gets a dated backup
next to it. You sign in later, inside the app (OAuth). No key is written to any file.

Options:
  --profile <name>       Tool set: core (default), research, enterprise or full.
                         For Claude Desktop this needs a custom connector instead of the directory page
  --client <name>        Only this app; repeat it or use commas (${Object.keys(APPS).join(", ")})
  --dry-run              Show what would happen and change nothing
  --json                 Machine-readable JSON output

Exit code 1 means at least one app could not be set up. Its line says what happened to the file
and, when the file is not as it was, where your backup is.
`;

/** An error whose message is ours, so it is safe to print. Messages from other programs may hold secrets. */
function refuse(message) {
  return Object.assign(new Error(message), { safe: true });
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Runs an app's own command. Its output is only ever inspected, never printed. */
function run({ exec, env, home }, bin, args) {
  return String(exec(bin, args, { cwd: home, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }));
}

function hasCli(ctx, bin) {
  try {
    run(ctx, bin, ["--version"]);
    return true;
  } catch (err) {
    return err?.code !== "ENOENT";
  }
}

/** Reads a settings file, or throws the reason why it must not be touched. `raw` is null when there is no file yet. */
function openSettings(file, root, { allowLinks = true } = {}) {
  const no = (why) => refuse(`Nothing was changed in ${file}: ${why}.`);
  /** With sudo, the saved files would belong to root and the apps could no longer open them. */
  if (process.geteuid && statSync(root).uid !== process.geteuid()) {
    throw no("this home folder belongs to another user. Run this again without sudo");
  }
  if (!existsSync(dirname(file))) return { file, real: file, raw: null, mode: 0o600 };
  const exists = Boolean(lstatSync(file, { throwIfNoEntry: false }));
  let real;
  try {
    real = exists ? realpathSync(file) : join(realpathSync(dirname(file)), basename(file));
  } catch {
    throw no("it is a link that leads nowhere");
  }
  const realRoot = realpathSync(root);
  if (real !== join(realRoot, relative(root, file))) {
    if (!real.startsWith(realRoot + sep)) throw no("it is a link that leads outside your home folder");
    if (!allowLinks) throw no("it is behind a link");
  }
  if (exists && !statSync(real).isFile()) throw no("it is not a normal file");
  if (exists && !(statSync(real).mode & 0o200)) throw no("it is read-only");
  try {
    accessSync(dirname(real), constants.W_OK);
    if (!exists) return { file, real, raw: null, mode: 0o600 };
    accessSync(real, constants.R_OK | constants.W_OK);
  } catch {
    throw no("you have no permission to change it");
  }
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(real));
    return { file, real, raw, mode: statSync(real).mode & 0o777 };
  } catch {
    throw no("it is not valid UTF-8 text");
  }
}

function parseJsonSettings({ file, raw }) {
  let config;
  try {
    config = raw === null ? {} : JSON.parse(raw);
  } catch {
    throw refuse(`Nothing was changed in ${file}: it is not valid JSON.`);
  }
  if (!isObject(config) || (config.mcpServers !== undefined && !isObject(config.mcpServers))) {
    throw refuse(`Nothing was changed in ${file}: its list of MCP servers has an unknown shape.`);
  }
  return config;
}

/** Same value, same text: "1.50e3" and "1500" both give "15e2". */
function decimal(number) {
  const [, sign, whole, fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(number);
  const digits = (whole + fraction).replace(/^0+/, "");
  const short = digits.replace(/0+$/, "");
  return short ? `${sign}${short}e${Number(exponent) - fraction.length + digits.length - short.length}` : `${sign}0`;
}

/** Saving JSON again would silently change such a number, for example a long id. */
function refuseInexactNumbers({ file, raw }) {
  for (const [token] of (raw ?? "").matchAll(/"(?:[^"\\]+|\\.)*"|-?\d[\d.eE+-]*/g)) {
    if (token.startsWith('"')) continue;
    if (!Number.isFinite(Number(token)) || decimal(token) !== decimal(String(Number(token)))) {
      throw refuse(`Nothing was changed in ${file}: it holds a number that would not survive saving (too long or too large).`);
    }
  }
}

const ownEntry = (config) => (Object.hasOwn(config.mcpServers ?? {}, SERVER) ? config.mcpServers[SERVER] : undefined);
const entryUrl = (entry) => entry?.url ?? entry?.transport?.url;

/** Decides about a `heyalgo` entry that is already there. It is never changed. */
function judgeExisting(entry, endpoint, removeHint) {
  if (entry === undefined) return null;
  if (entryUrl(entry) !== endpoint) {
    return {
      status: "needs_action",
      detail: `A heyalgo entry with another address is already there and was left as it is. To replace it, ${removeHint}, then run this again.`,
    };
  }
  if (entry.enabled === false) {
    return { status: "needs_action", detail: "heyalgo is set up but turned off in this app. Turn it on there." };
  }
  return { status: "already_set_up" };
}

/** Copies a file next to itself under a dated name. Never overwrites an older backup. */
export function backupFile(file, now = new Date()) {
  const base = `${file}.heyalgo-backup-${now.toISOString().slice(0, 19).replaceAll(":", "-")}`;
  for (let n = 1; ; n++) {
    const target = n === 1 ? base : `${base}-${n}`;
    try {
      copyFileSync(file, target, constants.COPYFILE_EXCL);
      chmodSync(target, statSync(file).mode & 0o777);
      return target;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
}

function writeAtomic(real, text, mode) {
  const tmp = `${real}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  try {
    mkdirSync(dirname(real), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, mode);
    renameSync(tmp, real);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Backs up, changes, then checks the result. `check` returns "ok", "missing" (our entry is not there), "changed"
 * (it is there, but other servers differ) or "broken" (the file cannot be used).
 * Old content only goes back over exactly what we, or a command that failed, wrote. Anything else may be the work
 * of another program: then the file and the backup both stay, and the message names them.
 */
export function changeSettings(ctx, settings, { text, apply, check, failure }) {
  if (ctx.dryRun) return { status: "would_configure", path: settings.file };
  const { file, real, raw, mode } = settings;
  const backup = raw === null ? null : backupFile(file);
  const now = () => {
    try {
      return readFileSync(real, "utf8");
    } catch (err) {
      return err?.code === "ENOENT" ? null : undefined;
    }
  };
  if (now() !== raw || (backup && readFileSync(backup, "utf8") !== raw)) {
    dropSameBackup(backup, real);
    throw refuse(`Nothing was changed in ${file}: another program saved it at the same moment. Run this again.`);
  }
  let written = text;
  try {
    if (apply) apply();
    else writeAtomic(real, text, mode);
  } catch {
    written ??= now();
  }
  const result = check();
  if (result === "ok") return { status: "configured", path: file, ...(backup ? { backup } : {}) };

  let problem = `${failure} ${file} has changes that this command did not make, so it was left as it is.`;
  if (result === "changed") problem = `heyalgo was added to ${file}, but other servers in it changed at the same moment.`;
  if (result === "broken" && written !== undefined && written !== raw && now() === written) {
    try {
      if (raw === null) rmSync(real);
      else writeAtomic(real, raw, mode);
    } catch {
      problem = `${failure} ${file} is damaged and could not be put back.`;
    }
  }
  if (now() === raw) {
    dropSameBackup(backup, real);
    throw refuse(`${failure} ${file} is as it was before.`);
  }
  const wayBack = backup
    ? `Your old file is saved as ${backup}. Compare the two. To go back to the old one, run: cp "${backup}" "${file}"`
    : "There was no such file before.";
  throw refuse(`${problem} ${wayBack}`);
}

/** Removes a backup only when the file next to it has the very same bytes. */
export function dropSameBackup(backup, real) {
  try {
    if (backup && readFileSync(backup).equals(readFileSync(real))) rmSync(backup);
  } catch {
    // An extra backup does no harm.
  }
}

/** For the apps that keep `mcpServers` in a JSON file: every server from before must still be the same. */
function checkJson({ file, real }, before, endpoint) {
  try {
    const after = parseJsonSettings({ file, raw: existsSync(real) ? readFileSync(real, "utf8") : null });
    if (entryUrl(ownEntry(after)) !== endpoint) return "missing";
    const same = ([name, entry]) => JSON.stringify(after.mcpServers[name]) === JSON.stringify(entry);
    return Object.entries(before.mcpServers ?? {}).every(same) ? "ok" : "changed";
  } catch {
    return "broken";
  }
}

function installClaudeCode(ctx) {
  if (!hasCli(ctx, "claude")) return { status: "not_installed" };
  const root = ctx.env.CLAUDE_CONFIG_DIR || ctx.home;
  const settings = openSettings(join(root, ".claude.json"), root);
  const before = parseJsonSettings(settings);
  // Claude Code rewrites this file while it runs, so its own command makes the change.
  const add = ["mcp", "add", "--transport", "http", "--scope", "user", SERVER, ctx.endpoint];
  const result =
    judgeExisting(ownEntry(before), ctx.endpoint, `run \`claude mcp remove -s user ${SERVER}\``) ??
    refuseInexactNumbers(settings) ??
    changeSettings(ctx, settings, {
      apply: () => run(ctx, "claude", add),
      check: () => checkJson(settings, before, ctx.endpoint),
      failure: `\`claude mcp add\` did not work. To see why, run: claude ${add.slice(0, -1).join(" ")} "${ctx.endpoint}".`,
    });
  if (ctx.dryRun || result.status === "needs_action") return result;

  let out = "";
  try {
    out = run(ctx, "claude", ["mcp", "get", SERVER]);
  } catch {
    // No answer means the sign-in state is unknown.
  }
  const state = /[✔✓]\s*Connected/.test(out) ? "signed_in" : /Needs authentication/i.test(out) ? "signed_out" : "unknown";
  return { ...result, path: settings.file, sign_in: { state, how: `run \`claude mcp login ${SERVER}\`, or type /mcp in Claude Code` } };
}

// Remote servers live in the member's Claude account, not in claude_desktop_config.json, so there is no file to write:
// https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
// HeyAlgo is listed in Claude's directory. Another tool set needs a custom connector, through this documented link:
// https://claude.com/docs/connectors/building/directory-vs-custom#custom-connector-install-link
function installClaudeDesktop({ home, env, endpoint, profileChosen }) {
  const folder =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Claude")
      : process.platform === "win32"
        ? join(env.APPDATA || join(home, "AppData", "Roaming"), "Claude")
        : join(home, ".config", "Claude");
  if (!existsSync(folder)) return { status: "not_installed" };
  const link = profileChosen
    ? `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=HeyAlgo&connectorUrl=${encodeURIComponent(endpoint)}`
    : "https://claude.ai/directory/heyalgo-ai";
  const step = profileChosen
    ? "For the tool set you chose, open this link, click Add, then Connect. It uses up a custom connector, and the Free plan has only one"
    : "Open HeyAlgo's page in the Claude directory and connect it there";
  return {
    status: "needs_action",
    link,
    detail: `Claude keeps online servers in your Claude account, so this command cannot add it or see if it is there. ${step}: ${link}`,
  };
}

/** Codex's own list of servers, or null when it cannot read its settings. */
function codexServers(ctx) {
  try {
    const list = JSON.parse(run(ctx, "codex", ["mcp", "list", "--json"]));
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

function installCodex(ctx) {
  const folder = ctx.env.CODEX_HOME || join(ctx.home, ".codex");
  const file = join(folder, "config.toml");
  const table = `[mcp_servers.${SERVER}]\nurl = "${ctx.endpoint}"\n`;
  if (!hasCli(ctx, "codex")) {
    if (!existsSync(folder)) return { status: "not_installed" };
    return {
      status: "needs_action",
      detail: `The \`codex\` command was not found, so ${file} cannot be checked and was left as it is. Add these two lines at its end: ${table.trim().replace("\n", " and ")}`,
    };
  }
  let servers = codexServers(ctx);
  const settings = openSettings(file, ctx.env.CODEX_HOME || ctx.home);
  if (!servers) throw refuse(`Nothing was changed in ${file}: \`codex mcp list\` did not work, so it cannot be checked. Run that command to see why.`);
  const own = () => servers?.find((server) => server?.name === SERVER);
  // Not `codex mcp add`: that opens a browser and waits for a sign-in. A new table at the end is
  // always its own section, and Codex itself reads the file before and after.
  const old = settings.raw ? `${settings.raw.replace(/\n?$/, "\n")}\n` : "";
  const result =
    judgeExisting(own(), ctx.endpoint, `run \`codex mcp remove ${SERVER}\``) ??
    changeSettings(ctx, settings, {
      text: old + table,
      check: () => {
        servers = codexServers(ctx);
        return entryUrl(own()) === ctx.endpoint ? "ok" : "broken";
      },
      failure: "After the change, `codex mcp list` did not work. Run it to see why.",
    });
  if (ctx.dryRun || result.status === "needs_action") return result;
  const auth = own().auth_status;
  const state = auth === "o_auth" || auth === "oauth" ? "signed_in" : auth === "not_logged_in" ? "signed_out" : "unknown";
  return { ...result, path: file, sign_in: { state, how: `run \`codex mcp login ${SERVER}\`` } };
}

function installJsonApp(ctx, { file, allowLinks, text, apply, how }) {
  if (!existsSync(dirname(file))) return { status: "not_installed" };
  const settings = openSettings(file, ctx.home, { allowLinks });
  const before = parseJsonSettings(settings);
  const result =
    judgeExisting(ownEntry(before), ctx.endpoint, `delete it from ${file}`) ??
    refuseInexactNumbers(settings) ??
    changeSettings(ctx, settings, {
      text: text?.(before, settings.raw),
      apply,
      check: () => checkJson(settings, before, ctx.endpoint),
      failure: "The change could not be saved.",
    });
  if (ctx.dryRun || result.status === "needs_action") return result;
  return { ...result, path: file, sign_in: { state: "unknown", how } };
}

function installCursor(ctx) {
  return installJsonApp(ctx, {
    file: join(ctx.home, ".cursor", "mcp.json"),
    text: (config, raw) => {
      const next = { ...config, mcpServers: { ...config.mcpServers, [SERVER]: { url: ctx.endpoint } } };
      return `${JSON.stringify(next, null, /^([ \t]+)"/m.exec(raw ?? "")?.[1] ?? 2)}\n`;
    },
    how: `open the MCP settings in Cursor and sign in next to ${SERVER}`,
  });
}

function installT3Code(ctx) {
  return installJsonApp(ctx, {
    file: join(ctx.home, ".t3", "userdata", "settings.json"),
    allowLinks: false,
    apply: () => configureT3CodeMcp(ctx.endpoint, ctx.home, { keepMode: true }),
    how: "open T3 Code (Settings -> Tools) and click Sign in",
  });
}

export function installMcp({
  profile,
  clients = Object.keys(APPS),
  dryRun = false,
  home = homedir(),
  env = process.env,
  exec = execFileSync,
} = {}) {
  if (profile !== undefined && !PROFILES.includes(profile)) {
    throw new Error(`Invalid --profile. Use one of: ${PROFILES.join(", ")}.`);
  }
  const unknown = clients.filter((name) => !Object.hasOwn(APPS, name));
  if (unknown.length || !clients.length) {
    throw new Error(`Invalid --client${unknown.length ? ` "${unknown[0]}"` : ""}. Use one or more of: ${Object.keys(APPS).join(", ")}.`);
  }
  const endpoint = `${DEFAULT_ORIGIN}/api/mcp?profile=${profile ?? PROFILES[0]}`;
  const ctx = { endpoint, profileChosen: profile !== undefined, dryRun, home, env, exec };
  const results = Object.keys(APPS)
    .filter((name) => clients.includes(name))
    .map((client) => {
      try {
        return { client, ...APPS[client].install(ctx) };
      } catch (err) {
        const detail = err?.safe ? err.message : `Nothing was changed: the settings file or its folder cannot be used (${err?.code ?? "unknown error"}).`;
        return { client, status: "failed", detail };
      }
    });
  return { ok: results.every((item) => item.status !== "failed"), endpoint: ctx.endpoint, dry_run: dryRun, clients: results };
}

const STATUS_TEXT = {
  configured: ["✓", "configured"],
  already_set_up: ["✓", "already set up"],
  would_configure: ["✓", "would be configured"],
  needs_action: ["→", "needs action"],
  not_installed: ["-", "not installed"],
  failed: ["✗", "failed"],
};
const SIGN_IN_TEXT = {
  signed_in: () => "signed in, says the app's own command",
  signed_out: (how) => `not signed in yet, ${how}`,
  unknown: (how) => `cannot be checked from here, ${how}`,
};

export function renderInstall({ endpoint, dry_run: dryRun, clients }) {
  const lines = clients.map(({ client, status, detail, sign_in: signIn }) => {
    const [mark, text] = STATUS_TEXT[status];
    const more = [detail, signIn && `Sign-in: ${SIGN_IN_TEXT[signIn.state](signIn.how)}.`].filter(Boolean).join(" ");
    return `  ${mark} ${APPS[client].label}: ${text}.${more ? ` ${more}` : ""}`;
  });
  const saved = clients.filter((item) => item.backup).map((item) => `  ${item.backup}`);
  return [
    "",
    `HeyAlgo MCP: ${endpoint}`,
    ...(dryRun ? ["Dry run: nothing was changed."] : []),
    "",
    ...lines,
    ...(saved.length ? ["", "Backups of your old files:", ...saved] : []),
    "",
  ].join("\n");
}
