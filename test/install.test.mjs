import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { backupFile, changeSettings, dropSameBackup } from "../src/install.mjs";

const BIN = fileURLToPath(new URL("../bin/heyalgo.mjs", import.meta.url));
const URL_CORE = "https://app.heyalgo.ai/api/mcp?profile=core";
const SECRET = "tok_member_secret_1234567890";
const DIRECTORY_PAGE = "https://claude.ai/directory/heyalgo-ai";
const CUSTOM_LINK =
  "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=HeyAlgo&connectorUrl=https%3A%2F%2Fapp.heyalgo.ai%2Fapi%2Fmcp%3Fprofile%3Dcore";

// Stands in for the real `claude`: same file, same commands, same status words as the public docs.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, "claude " + args.join(" ") + "\\n");
const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json");
const mode = process.env.FAKE_CLAUDE || "";
if (args[0] === "--version") console.log("9.9.9 (Claude Code)");
else if (args[1] === "add") {
  if (mode === "refuse") { console.error("refused ${SECRET}"); process.exit(1); }
  if (mode === "break") { fs.writeFileSync(file, "{half"); process.exit(1); }
  if (mode === "lock") { fs.writeFileSync(file, "{half"); fs.chmodSync(path.dirname(file), 0o500); process.exit(1); }
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const [name, url] = args.slice(-2);
  config.mcpServers = { ...config.mcpServers, [name]: { type: "http", url } };
  if (mode === "lose") config.mcpServers = { [name]: { type: "http", url } };
  if (mode === "race") { config.mcpServers.linear.url = "https://new.example"; config.mcpServers.added = { url: "https://a.example" }; }
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
} else if (args[1] === "get") {
  console.log(args[2] + ":\\n  Scope: User config\\n  Status: " + (process.env.FAKE_CLAUDE_STATUS || "! Needs authentication"));
  console.log("  Headers: Authorization: Bearer ${SECRET}");
}
`;

// Stands in for the real `codex`: reads config.toml and refuses a file it cannot parse.
const FAKE_CODEX = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, "codex " + args.join(" ") + "\\n");
if (args[0] === "--version") { console.log("codex-cli 9.9.9"); process.exit(0); }
if (args.join(" ") !== "mcp list --json") process.exit(64);
const file = path.join(process.env.CODEX_HOME || path.join(process.env.HOME, ".codex"), "config.toml");
const servers = {};
if (process.env.FAKE_CODEX && fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("mcp_servers.heyalgo")) {
  if (process.env.FAKE_CODEX === "race") fs.appendFileSync(file, '\\n[projects."/work"]\\ntrust_level = "trusted"\\n');
  process.exit(1);
}
let current = null, inline = false;
for (const line of (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").split("\\n")) {
  const text = line.trim();
  const table = /^\\[([^\\]]+)\\]$/.exec(text), pair = /^([\\w-]+)\\s*=\\s*(\\S.*)$/.exec(text);
  if (!text || text.startsWith("#")) continue;
  if (table) {
    const name = /^mcp_servers\\.([\\w-]+)$/.exec(table[1])?.[1];
    if (name && (inline || servers[name])) { console.error("duplicate key"); process.exit(1); }
    current = name ? (servers[name] = { enabled: true }) : null;
  } else if (pair) {
    if (pair[1] === "mcp_servers") inline = true;
    if (current) current[pair[1]] = JSON.parse(pair[2]);
  } else { console.error("cannot parse: " + text); process.exit(1); }
}
console.log(JSON.stringify(Object.entries(servers).map(([name, s]) => ({
  name, enabled: s.enabled, transport: { type: "streamable_http", url: s.url },
  auth_status: process.env.FAKE_CODEX_AUTH || "not_logged_in",
}))));
`;

let root;
before(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "heyalgo-install-test-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A throwaway home folder plus a PATH that holds only the fakes named in `clis`. */
function makeHome({ clis = ["claude", "codex"], files = {}, dirs = [] } = {}) {
  const base = mkdtempSync(join(root, "case-"));
  const home = join(base, "home");
  const bin = join(base, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  for (const cli of clis) writeFileSync(join(bin, cli), cli === "claude" ? FAKE_CLAUDE : FAKE_CODEX, { mode: 0o755 });
  for (const dir of dirs) mkdirSync(join(home, dir), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content, { mode: 0o600 });
  }
  const log = join(base, "calls.log");
  writeFileSync(log, "");
  const install = (args = [], env = {}) => {
    const res = spawnSync(process.execPath, [BIN, "install", ...args], {
      encoding: "utf8",
      env: { HOME: home, PATH: bin, FAKE_LOG: log, ...env },
    });
    assert.ok(!`${res.stdout}${res.stderr}`.includes(SECRET), "a token was printed");
    return res;
  };
  return {
    base,
    home,
    install,
    json: (args = [], env = {}) => {
      const res = install(["--json", ...args], env);
      const data = JSON.parse(res.stdout);
      return { code: res.status, data, by: Object.fromEntries(data.clients.map((c) => [c.client, c])) };
    },
    read: (path) => readFileSync(join(home, path), "utf8"),
    calls: () => readFileSync(log, "utf8"),
    path: (path) => join(home, path),
  };
}

/** Every file below a folder with its content, permissions and time of last change. */
function snapshot(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return [[relative(base, path), "dir"], ...snapshot(path, base)];
    const st = lstatSync(path);
    return [[relative(base, path), item.isFile() ? readFileSync(path, "utf8") : "link", st.mode, st.mtimeMs]];
  });
}
const backups = (home) => snapshot(home).map(([path]) => path).filter((path) => path.includes(".heyalgo-backup-"));

const DESKTOP_DIR = process.platform === "darwin" ? "Library/Application Support/Claude" : ".config/Claude";
const ALL_DIRS = [".cursor", ".codex", ".t3/userdata", DESKTOP_DIR];
const EXISTING = {
  ".claude.json": JSON.stringify({ numStartups: 7, mcpServers: { linear: { type: "http", url: "https://l.example", headers: { Authorization: `Bearer ${SECRET}` } } } }, null, 2),
  ".codex/config.toml": `# my settings\nmodel = "x"\n\n[mcp_servers.linear]\nurl = "https://l.example"\n\n[tools]\ntoken = "${SECRET}"`,
  ".cursor/mcp.json": `{\n    "note": "mine",\n    "mcpServers": {\n        "linear": {\n            "url": "https://l.example",\n            "headers": {\n                "k": "${SECRET}"\n            }\n        }\n    }\n}\n`,
  ".t3/userdata/settings.json": JSON.stringify({ theme: "dark", mcpServers: { linear: { enabled: true } } }),
};

describe("heyalgo install", { skip: process.platform === "win32" }, () => {
  test("fresh home: sets up every app that is there, without a HeyAlgo login", () => {
    const h = makeHome({ dirs: ALL_DIRS });
    const res = h.install();
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(h.read(".claude.json")).mcpServers.heyalgo, { type: "http", url: URL_CORE });
    assert.equal(h.read(".codex/config.toml"), `[mcp_servers.heyalgo]\nurl = "${URL_CORE}"\n`);
    assert.deepEqual(JSON.parse(h.read(".cursor/mcp.json")), { mcpServers: { heyalgo: { url: URL_CORE } } });
    assert.equal(JSON.parse(h.read(".t3/userdata/settings.json")).mcpServers.heyalgo.transport.url, URL_CORE);
    assert.equal(statSync(h.path(".cursor/mcp.json")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(h.path(DESKTOP_DIR)), [], "Claude Desktop files are never written");
    assert.deepEqual(backups(h.home), []);

    const lines = res.stdout.split("\n");
    const line = (name) => lines.filter((l) => l.includes(`${name}:`)).join("\n");
    assert.match(line("Claude Code"), /configured\. Sign-in: not signed in yet.*claude mcp login heyalgo/);
    assert.match(line("Codex"), /configured\. Sign-in: not signed in yet.*codex mcp login heyalgo/);
    assert.match(line("Cursor"), /configured\. Sign-in: cannot be checked from here/);
    assert.match(line("T3 Code"), /configured\. Sign-in: cannot be checked from here/);
    assert.match(line("Claude Desktop"), /needs action/);
    assert.ok(line("Claude Desktop").includes(DIRECTORY_PAGE));
    assert.doesNotMatch(res.stdout, /connected/i);
    assert.doesNotMatch(h.calls(), /codex mcp add/, "`codex mcp add` opens a browser");
  });

  test("existing servers, unknown keys, comments and permissions stay; the backup restores the old file", () => {
    const h = makeHome({ files: EXISTING });
    chmodSync(h.path(".cursor/mcp.json"), 0o640);
    const { code, by } = h.json();
    assert.equal(code, 0);
    assert.equal(h.read(".codex/config.toml"), `${EXISTING[".codex/config.toml"]}\n\n[mcp_servers.heyalgo]\nurl = "${URL_CORE}"\n`);
    for (const [path, client] of [[".claude.json", "claude-code"], [".cursor/mcp.json", "cursor"], [".t3/userdata/settings.json", "t3-code"]]) {
      const { heyalgo, ...others } = JSON.parse(h.read(path)).mcpServers;
      const old = JSON.parse(EXISTING[path]);
      assert.ok(heyalgo, path);
      assert.deepEqual({ ...JSON.parse(h.read(path)), mcpServers: others }, old);
      assert.equal(by[client].status, "configured");
    }
    assert.match(h.read(".cursor/mcp.json"), /^ {4}"note": "mine"/m, "indentation is kept");
    assert.equal(statSync(h.path(".cursor/mcp.json")).mode & 0o777, 0o640);

    for (const [client, path] of [["claude-code", ".claude.json"], ["codex", ".codex/config.toml"], ["cursor", ".cursor/mcp.json"], ["t3-code", ".t3/userdata/settings.json"]]) {
      const { backup } = by[client];
      assert.equal(dirname(backup), dirname(h.path(path)));
      assert.match(backup, /\.heyalgo-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/);
      assert.equal(statSync(backup).mode & 0o777, client === "cursor" ? 0o640 : 0o600);
      copyFileSync(backup, h.path(path));
      assert.equal(h.read(path), EXISTING[path]);
    }
    assert.equal(backups(h.home).length, 4);
  });

  test("second run changes nothing and makes no second backup", () => {
    const h = makeHome({ files: EXISTING });
    assert.equal(h.install().status, 0);
    const first = snapshot(h.home);
    const { code, by } = h.json();
    assert.equal(code, 0);
    for (const client of ["claude-code", "codex", "cursor", "t3-code"]) assert.equal(by[client].status, "already_set_up", client);
    assert.deepEqual(snapshot(h.home), first);
  });

  test("an older backup is never overwritten, even within the same second", () => {
    const h = makeHome({ files: { "a.json": "one" } });
    const now = new Date("2026-12-29T10:11:12Z");
    const first = backupFile(h.path("a.json"), now);
    writeFileSync(h.path("a.json"), "two");
    const second = backupFile(h.path("a.json"), now);
    assert.equal(first, h.path("a.json.heyalgo-backup-2026-12-29T10-11-12"));
    assert.notEqual(second, first);
    assert.equal(readFileSync(first, "utf8"), "one");
    assert.equal(readFileSync(second, "utf8"), "two");
  });

  test("invalid files stay untouched, exit code is 1, and the other apps are still set up", () => {
    const broken = { ".claude.json": "{oops", ".codex/config.toml": `token = "${SECRET}"\nthis is not toml`, ".t3/userdata/settings.json": '{"mcpServers": []}' };
    const h = makeHome({ files: { ...broken, ".cursor/mcp.json": "{}" } });
    const { code, data, by } = h.json();
    assert.equal(code, 1);
    assert.equal(data.ok, false);
    for (const client of ["claude-code", "codex", "t3-code"]) assert.equal(by[client].status, "failed", client);
    assert.match(by["claude-code"].detail, /not valid JSON/);
    assert.match(by.codex.detail, /`codex mcp list` did not work/);
    for (const [path, content] of Object.entries(broken)) assert.equal(h.read(path), content);
    assert.equal(by.cursor.status, "configured");
    assert.deepEqual(backups(h.home).map((p) => dirname(p)), [".cursor"]);
    assert.doesNotMatch(h.calls(), /claude mcp add/);
    const text = h.install(["--client", "claude-code"]);
    assert.equal(text.status, 1);
    assert.match(text.stdout, /Claude Code: failed\. Nothing was changed in .*\.claude\.json: it is not valid JSON/);
  });

  test("apps that are not installed are reported and nothing is created", () => {
    const h = makeHome({ clis: [] });
    const { code, by } = h.json();
    assert.equal(code, 0);
    assert.deepEqual(Object.values(by).map((c) => c.status), Array(5).fill("not_installed"));
    assert.deepEqual(snapshot(h.home), []);

    const noCli = makeHome({ clis: [], files: { ".codex/config.toml": "model = 1\n" } });
    const codex = noCli.json(["--client", "codex"]).by.codex;
    assert.equal(codex.status, "needs_action");
    assert.match(codex.detail, /\[mcp_servers\.heyalgo\]/);
    assert.equal(noCli.read(".codex/config.toml"), "model = 1\n");
  });

  test("dry run reports the plan and changes nothing", () => {
    const h = makeHome({ files: { ...EXISTING, ".cursor/mcp.json": "{oops" }, dirs: ALL_DIRS });
    const start = snapshot(h.home);
    const { code, data, by } = h.json(["--dry-run"]);
    assert.equal(code, 1, "a broken file is also a failure in a dry run");
    assert.equal(data.dry_run, true);
    for (const client of ["claude-code", "codex", "t3-code"]) assert.equal(by[client].status, "would_configure", client);
    assert.equal(by["claude-desktop"].status, "needs_action");
    assert.equal(by.cursor.status, "failed");
    assert.match(h.install(["--dry-run"]).stdout, /Dry run: nothing was changed/);
    assert.deepEqual(snapshot(h.home), start);
    assert.doesNotMatch(h.calls(), /mcp (add|get)/);
  });

  test("a link out of the home folder is refused; a link inside it is followed and kept", () => {
    const h = makeHome({ files: { "dotfiles/mcp.json": '{"mcpServers":{}}' }, dirs: ALL_DIRS });
    const outside = join(h.base, "outside.json");
    writeFileSync(outside, "{}");
    symlinkSync(outside, h.path(".cursor/mcp.json"));
    symlinkSync(outside, h.path(".claude.json"));
    symlinkSync(join(h.base, "gone.toml"), h.path(".codex/config.toml"));
    symlinkSync(h.path("dotfiles/mcp.json"), h.path(".t3/userdata/settings.json"));
    const { code, by } = h.json();
    assert.equal(code, 1);
    for (const client of ["cursor", "claude-code", "codex", "t3-code"]) assert.equal(by[client].status, "failed", client);
    assert.match(by.cursor.detail, /outside your home folder/);
    assert.equal(readFileSync(outside, "utf8"), "{}");
    assert.equal(existsSync(join(h.base, "gone.toml")), false);
    assert.deepEqual(readdirSync(h.base).sort(), ["bin", "calls.log", "home", "outside.json"]);

    rmSync(h.path(".cursor/mcp.json"));
    symlinkSync(h.path("dotfiles/mcp.json"), h.path(".cursor/mcp.json"));
    assert.equal(h.json(["--client", "cursor"]).by.cursor.status, "configured");
    assert.ok(lstatSync(h.path(".cursor/mcp.json")).isSymbolicLink());
    assert.equal(JSON.parse(h.read("dotfiles/mcp.json")).mcpServers.heyalgo.url, URL_CORE);

    const linkedDir = makeHome();
    mkdirSync(join(linkedDir.base, "elsewhere"));
    symlinkSync(join(linkedDir.base, "elsewhere"), linkedDir.path(".cursor"));
    assert.equal(linkedDir.json(["--client", "cursor"]).by.cursor.status, "failed");
    assert.deepEqual(readdirSync(join(linkedDir.base, "elsewhere")), []);
  });

  test("read-only files stay untouched", () => {
    const h = makeHome({ files: EXISTING });
    for (const path of Object.keys(EXISTING)) chmodSync(h.path(path), 0o400);
    const start = snapshot(h.home);
    const { code, by } = h.json();
    assert.equal(code, 1);
    for (const client of ["claude-code", "codex", "cursor", "t3-code"]) {
      assert.equal(by[client].status, "failed", client);
      assert.match(by[client].detail, /read-only/);
    }
    assert.deepEqual(snapshot(h.home), start);
  });

  test("sudo is refused before anything is written, with and without old settings", () => {
    const asRoot = { NODE_OPTIONS: "--import=data:text/javascript,process.geteuid=()=>0" };
    for (const h of [makeHome({ files: EXISTING }), makeHome({ dirs: ALL_DIRS })]) {
      const start = snapshot(h.home);
      const { code, by } = h.json([], asRoot);
      assert.equal(code, 1);
      for (const client of ["claude-code", "codex", "cursor", "t3-code"]) {
        assert.equal(by[client].status, "failed", client);
        assert.match(by[client].detail, /without sudo/);
      }
      assert.deepEqual(snapshot(h.home), start);
    }
  });

  test("--profile and --client choose what is written; wrong values change nothing", () => {
    const h = makeHome({ dirs: ALL_DIRS });
    const picked = h.json(["--profile", "research", "--client", "cursor,codex", "--client", "cursor"]);
    assert.deepEqual(picked.data.clients.map((c) => c.client), ["codex", "cursor"]);
    assert.equal(picked.data.endpoint, "https://app.heyalgo.ai/api/mcp?profile=research");
    assert.match(h.read(".codex/config.toml"), /profile=research"/);
    assert.equal(existsSync(h.path(".claude.json")), false);

    const start = snapshot(h.home);
    for (const args of [["--client", "netscape"], ["--profile", 'x"&token=1'], ["--profile"], ["--client", ","], ["cursor"], ["--tier", "x"]]) {
      const res = h.install(args);
      assert.equal(res.status, 1, args.join(" "));
      assert.match(res.stderr, /^Error: /);
    }
    assert.match(h.install(["--client", "netscape"]).stderr, /claude-code, claude-desktop, codex, cursor, t3-code/);
    assert.deepEqual(snapshot(h.home), start);
  });

  test("a heyalgo entry with another address or turned off is left alone", () => {
    const entry = { url: "https://app.heyalgo.ai/api/mcp", headers: { Authorization: `Bearer ${SECRET}` } };
    const h = makeHome({
      files: {
        ".claude.json": JSON.stringify({ mcpServers: { heyalgo: { type: "http", ...entry } } }),
        ".codex/config.toml": `[mcp_servers.heyalgo]\nurl = "${URL_CORE}"\nenabled = false\n`,
        ".cursor/mcp.json": JSON.stringify({ mcpServers: { heyalgo: entry } }),
      },
    });
    const start = snapshot(h.home);
    const { code, by } = h.json();
    assert.equal(code, 0);
    assert.match(by["claude-code"].detail, /another address.*claude mcp remove -s user heyalgo/);
    assert.match(by.cursor.detail, /another address/);
    assert.match(by.codex.detail, /turned off/);
    for (const client of ["claude-code", "codex", "cursor"]) assert.equal(by[client].status, "needs_action", client);
    assert.deepEqual(snapshot(h.home), start);
  });

  test("sign-in state is only what the app's own command says", () => {
    const h = makeHome();
    const signIn = (env) => {
      const { by } = h.json([], env);
      return [by["claude-code"].sign_in.state, by.codex.sign_in.state];
    };
    assert.deepEqual(signIn({}), ["signed_out", "signed_out"]);
    assert.deepEqual(signIn({ FAKE_CLAUDE_STATUS: "✔ Connected", FAKE_CODEX_AUTH: "o_auth" }), ["signed_in", "signed_in"]);
    assert.deepEqual(signIn({ FAKE_CLAUDE_STATUS: "✘ Failed to connect", FAKE_CODEX_AUTH: "unknown" }), ["unknown", "unknown"]);
  });

  test("when an app's own command fails or damages the file, the old file is back and the run fails", () => {
    for (const mode of ["refuse", "break"]) {
      const h = makeHome({ files: { ".claude.json": EXISTING[".claude.json"] } });
      const { code, by } = h.json(["--client", "claude-code"], { FAKE_CLAUDE: mode });
      assert.equal(code, 1, mode);
      assert.equal(by["claude-code"].status, "failed", mode);
      assert.equal(h.read(".claude.json"), EXISTING[".claude.json"], mode);
      assert.deepEqual(backups(h.home), [], mode);
    }
    const inline = 'mcp_servers = { linear = { url = "https://l.example" } }\n';
    for (const [toml, env] of [[inline, {}], ['model = "x"\n', { FAKE_CODEX: "flaky" }]]) {
      const h = makeHome({ files: { ".codex/config.toml": toml } });
      const { code, by } = h.json(["--client", "codex"], env);
      assert.equal(code, 1);
      assert.equal(by.codex.status, "failed");
      assert.match(by.codex.detail, /is as it was before/);
      assert.equal(h.read(".codex/config.toml"), toml);
      assert.deepEqual(backups(h.home), []);
    }
    const fresh = makeHome({ dirs: [".codex"] });
    assert.equal(fresh.json(["--client", "codex"], { FAKE_CODEX: "flaky" }).code, 1);
    assert.deepEqual(readdirSync(fresh.path(".codex")), []);
  });

  /** The failed line must name both files and the way back, and must not claim that nothing changed. */
  function assertBothNamed(h, detail, path, old) {
    const [backup, ...more] = backups(h.home);
    assert.deepEqual(more, []);
    assert.equal(h.read(backup), old);
    assert.ok(detail.includes(h.path(path)) && detail.includes(h.path(backup)), detail);
    assert.ok(detail.includes(`cp "${h.path(backup)}" "${h.path(path)}"`), detail);
    assert.doesNotMatch(detail, /as it was before|unchanged|nothing was changed/i);
  }

  test("a change that another program saves during a failed Codex check is kept, and both files are named", () => {
    const h = makeHome({ files: { ".codex/config.toml": 'model = "x"\n' } });
    const { code, by } = h.json(["--client", "codex"], { FAKE_CODEX: "race" });
    assert.equal(code, 1);
    assert.equal(by.codex.status, "failed");
    assert.match(h.read(".codex/config.toml"), /\[projects\."\/work"\]\ntrust_level = "trusted"/);
    assertBothNamed(h, by.codex.detail, ".codex/config.toml", 'model = "x"\n');

    const fresh = makeHome({ dirs: [".codex"] });
    const detail = fresh.json(["--client", "codex"], { FAKE_CODEX: "race" }).by.codex.detail;
    assert.match(fresh.read(".codex/config.toml"), /trust_level/, "a new file with someone else's data is not deleted");
    assert.doesNotMatch(detail, /as it was before/);
  });

  test("a file that another program saves between our read and our write is not overwritten", () => {
    for (const raw of ["old", null]) {
      const h = makeHome({ files: { "a.json": "newer" } });
      const file = h.path("a.json");
      const change = () => changeSettings({}, { file, real: file, raw, mode: 0o600 }, { text: "ours", check: () => "ok", failure: "" });
      assert.throws(change, /Nothing was changed in .*a\.json: another program saved it at the same moment/);
      assert.equal(h.read("a.json"), "newer");
      assert.deepEqual(backups(h.home), []);
    }
  });

  test("a backup is only deleted when the file has the same bytes", () => {
    const h = makeHome({ files: { "a.json": "one" } });
    const backup = backupFile(h.path("a.json"));
    writeFileSync(h.path("a.json"), "two");
    dropSameBackup(backup, h.path("a.json"));
    assert.equal(readFileSync(backup, "utf8"), "one");
    writeFileSync(h.path("a.json"), "one");
    dropSameBackup(backup, h.path("a.json"));
    assert.equal(existsSync(backup), false);
  });

  test("a server that another session edits while `claude mcp add` runs is kept, and both files are named", () => {
    for (const mode of ["race", "lose"]) {
      const h = makeHome({ files: { ".claude.json": EXISTING[".claude.json"] } });
      const { code, by } = h.json(["--client", "claude-code"], { FAKE_CLAUDE: mode });
      assert.equal(code, 1, mode);
      assert.equal(by["claude-code"].status, "failed", mode);
      const servers = JSON.parse(h.read(".claude.json")).mcpServers;
      if (mode === "race") assert.deepEqual([servers.linear.url, servers.added.url], ["https://new.example", "https://a.example"]);
      assert.equal(servers.heyalgo.url, URL_CORE);
      assertBothNamed(h, by["claude-code"].detail, ".claude.json", EXISTING[".claude.json"]);
    }
  });

  test("when the old file cannot be put back, the message names the backup and does not say unchanged", () => {
    const h = makeHome({ files: { ".claude.json": EXISTING[".claude.json"] } });
    const res = h.install(["--client", "claude-code"], { FAKE_CLAUDE: "lock" });
    chmodSync(h.home, 0o700);
    assert.equal(res.status, 1);
    assert.equal(h.read(".claude.json"), "{half");
    assert.match(res.stdout, /could not be put back/);
    assertBothNamed(h, res.stdout, ".claude.json", EXISTING[".claude.json"]);
    assert.doesNotMatch(h.install(["--help"]).stdout, /Its file is unchanged/);
  });

  test("Claude Desktop gets the directory page; the custom link comes only with --profile", () => {
    const h = makeHome({ dirs: [DESKTOP_DIR] });
    const desktop = (args) => h.json(["--client", "claude-desktop", ...args]).by["claude-desktop"];
    assert.equal(desktop([]).link, DIRECTORY_PAGE);
    assert.ok(desktop([]).detail.includes(DIRECTORY_PAGE));
    assert.doesNotMatch(desktop([]).detail, /custom connector/);
    assert.equal(desktop(["--profile", "core"]).link, CUSTOM_LINK);
    assert.match(desktop(["--profile", "core"]).detail, /uses up a custom connector/);
  });

  test("--profile takes only the public tool sets and lists them", () => {
    const h = makeHome({ dirs: ALL_DIRS });
    for (const profile of ["core", "research", "enterprise", "full"]) {
      assert.equal(h.json(["--dry-run", "--profile", profile]).data.endpoint, `https://app.heyalgo.ai/api/mcp?profile=${profile}`);
    }
    for (const profile of ["reserch", "vnext", "agent", "CORE", "constructor", ""]) {
      const res = h.install([`--profile=${profile}`]);
      assert.equal(res.status, 1, profile);
      assert.match(res.stderr, /^Error: Invalid --profile.*core, research, enterprise, full/, profile);
    }
  });

  test("a JSON file with a number that JavaScript would change is refused with nothing changed", () => {
    const wrap = (number) => `{"n": ${number}, "text": "12345678901234567890 \\" 1e999", "mcpServers": {}}`;
    for (const number of ["12345678901234567890", "9007199254740993", "1e999", "-0", "0.12345678901234567890123", "1e-400"]) {
      const files = { ".cursor/mcp.json": wrap(number), ".t3/userdata/settings.json": wrap(number), ".claude.json": wrap(number) };
      const h = makeHome({ clis: ["claude"], files });
      const start = snapshot(h.home);
      for (const args of number === "1e999" ? [["--dry-run"], []] : [[]]) {
        const { code, by } = h.json(args);
        assert.equal(code, 1, number);
        for (const client of ["cursor", "t3-code", "claude-code"]) {
          assert.equal(by[client].status, "failed", `${client} ${number}`);
          assert.match(by[client].detail, /Nothing was changed.*a number/);
        }
      }
      assert.deepEqual(snapshot(h.home), start);
    }
    const fine = "[0, 0.0, -1.50, 1E3, 1e21, 1.7976931348623157e308, 9007199254740992, 0.1, 0.30000000000000004, 1767000000000, 5e-324]";
    const h = makeHome({ files: { ".cursor/mcp.json": wrap(fine) } });
    assert.equal(h.json(["--client", "cursor"]).by.cursor.status, "configured");
    assert.deepEqual(JSON.parse(h.read(".cursor/mcp.json")).n, JSON.parse(fine));
  });

  test("the T3 Code file keeps its permissions", () => {
    const h = makeHome({ files: { ".t3/userdata/settings.json": "{}" } });
    for (const mode of [0o644, 0o600]) {
      writeFileSync(h.path(".t3/userdata/settings.json"), "{}");
      chmodSync(h.path(".t3/userdata/settings.json"), mode);
      assert.equal(h.json(["--client", "t3-code"]).by["t3-code"].status, "configured");
      assert.equal(statSync(h.path(".t3/userdata/settings.json")).mode & 0o777, mode);
    }
  });

  test("help and README show the command that runs from GitHub", () => {
    const github = "npx --yes github:algominds-ai/heyalgo-cli install";
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const main = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8", env: { HOME: root, PATH: "" } }).stdout;
    for (const [name, text] of [["README", readme], ["main help", main], ["install help", makeHome().install(["--help"]).stdout]]) {
      assert.ok(text.includes(github), name);
      assert.ok(!text.includes("npx heyalgo install"), name);
    }
  });

  test("printed commands use one form that runs without installing", () => {
    const files = ["README.md", "templates", "src", "sql", "evals"].flatMap((name) => {
      const path = fileURLToPath(new URL(`../${name}`, import.meta.url));
      return statSync(path).isDirectory()
        ? readdirSync(path, { recursive: true }).map((file) => join(path, file)).filter((file) => statSync(file).isFile())
        : [path];
    });
    assert.ok(files.length > 20);
    assert.deepEqual(files.filter((file) => readFileSync(file, "utf8").includes("npx heyalgo")), []);
  });

  test("CLAUDE_CONFIG_DIR and CODEX_HOME are respected", () => {
    const h = makeHome({ dirs: ["work-claude", "work-codex"] });
    const env = { CLAUDE_CONFIG_DIR: h.path("work-claude"), CODEX_HOME: h.path("work-codex") };
    const { by } = h.json([], env);
    assert.equal(by["claude-code"].path, h.path("work-claude/.claude.json"));
    assert.equal(by.codex.path, h.path("work-codex/config.toml"));
    assert.ok(existsSync(by["claude-code"].path) && existsSync(by.codex.path));
    assert.equal(existsSync(h.path(".claude.json")) || existsSync(h.path(".codex")), false);
  });

  test("help explains the command and touches nothing", () => {
    const h = makeHome({ dirs: ALL_DIRS });
    const start = snapshot(h.home);
    const res = h.install(["--help"]);
    assert.equal(res.status, 0);
    for (const word of ["--profile", "--client", "--dry-run", "--json"]) assert.ok(res.stdout.includes(word), word);
    assert.deepEqual(snapshot(h.home), start);
    assert.equal(h.calls(), "");
  });
});
