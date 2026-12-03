import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { parseFlags, runCli } from "../src/cli.mjs";
import { mcpRpc } from "../src/client.mjs";
import { readConfig, writeConfig } from "../src/config.mjs";
import {
  configureClaudeCodeMcp,
  configureCodexMcp,
  configureCursorMcp,
} from "../src/mcp-install.mjs";

function captureIo(env) {
  let out = "";
  let err = "";
  return {
    env,
    pollDelayMs: 10,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    readOut: () => out,
    readErr: () => err,
  };
}

describe("heyalgo CLI", () => {
  let server;
  let origin;
  let tmp;
  let pollCount = 0;
  let statusCalls = 0;

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "heyalgo-cli-test-"));

    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

      if (req.url === "/api/mcp/agent/register") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            claim_token: "clm_test_token_1234567890",
            verification_uri: `${origin}/mcp/claim?attempt=abc1234567890123`,
            user_code: "482913",
            expires_in: 900,
            interval: 1,
          }),
        );
        return;
      }

      if (req.url === "/api/mcp/agent/token") {
        pollCount++;
        if (pollCount === 1) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "authorization_pending", interval: 1 }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "hey_mcp_test_secret_1234567890abcdef",
            token_type: "Bearer",
            mcp_endpoint: `${origin}/api/mcp`,
            workspace_id: "ws_123",
            key_prefix: "hey_mcp_test_s...",
          }),
        );
        return;
      }

      if (req.url === "/api/mcp") {
        const auth = req.headers.authorization;
        if (auth !== "Bearer hey_mcp_test_secret_1234567890abcdef") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }

        if (body.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [{ name: "get_billing_status", description: "Check billing" }],
              },
            }),
          );
          return;
        }

        if (body.method === "tools/call") {
          const tool = body.params.name;
          let payload = {};
          if (tool === "get_billing_status") {
            statusCalls++;
            payload = {
              workspaceId: "ws_123",
              canLaunch: statusCalls >= 3,
              credits: { available: "1000" },
              subscription: { currentTier: statusCalls >= 3 ? { id: "team-20000" } : null },
            };
          } else if (tool === "create_subscription_checkout_link") {
            payload = {
              status: "ready_for_checkout",
              url: `${origin}/settings/credits?tier=team-20000`,
            };
          } else if (tool === "set_sequence_status") {
            payload = {
              error: "billing_required",
              checkoutUrl: `${origin}/settings/credits?tier=team-20000`,
            };
          }

          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
            }),
          );
          return;
        }
      }

      res.writeHead(404).end();
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    origin = `http://127.0.0.1:${port}`;
  });

  after(() => {
    server?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("login polls until approved, saves config, and status/call/upgrade work end-to-end", async () => {
    const configFile = join(tmp, "config.json");
    const env = { HEYALGO_ORIGIN: origin, HEYALGO_CONFIG_PATH: configFile };

    const loginIo = captureIo(env);
    const loginCode = await runCli(["login", "--no-open", "--no-mcp", "--json"], loginIo);
    assert.equal(loginCode, 0);
    assert.equal(existsSync(configFile), true);
    const lines = loginIo.readOut().trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines[0].step, "claim_required");
    assert.equal(lines[0].user_code, "482913");
    assert.equal(lines[1].step, "connected");
    assert.equal(lines[1].workspace_id, "ws_123");

    const statusIo = captureIo(env);
    assert.equal(await runCli(["status", "--json"], statusIo), 0);
    assert.equal(JSON.parse(statusIo.readOut()).canLaunch, false);

    const callIo = captureIo(env);
    assert.equal(
      await runCli(["call", "set_sequence_status", '{"sequenceId":"seq_1","action":"publish"}'], callIo),
      2,
    );
    assert.equal(JSON.parse(callIo.readOut()).error, "billing_required");

    const upgradeIo = captureIo(env);
    assert.equal(await runCli(["upgrade", "--no-open", "--json"], upgradeIo), 0);
    const upgradeLines = upgradeIo.readOut().trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(upgradeLines[0].status, "ready_for_checkout");
    assert.equal(upgradeLines[1].canLaunch, true);

    const toolsIo = captureIo(env);
    assert.equal(await runCli(["tools", "--json"], toolsIo), 0);
    assert.equal(JSON.parse(toolsIo.readOut())[0].name, "get_billing_status");

    const logoutIo = captureIo(env);
    assert.equal(await runCli(["logout"], logoutIo), 0);
    assert.equal(existsSync(configFile), false);
  });

  test("configureCursorMcp safely merges into existing ~/.cursor/mcp.json", () => {
    const fakeHome = join(tmp, "home");
    const cursorDir = join(fakeHome, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      join(cursorDir, "mcp.json"),
      JSON.stringify({ mcpServers: { existing: { url: "https://example.com" } } }),
    );

    const result = configureCursorMcp("https://app.heyalgo.ai/api/mcp", "hey_mcp_abc", fakeHome);
    assert.equal(result.status, "configured");

    const written = JSON.parse(readFileSync(join(cursorDir, "mcp.json"), "utf8"));
    assert.equal(written.mcpServers.existing.url, "https://example.com");
    assert.equal(written.mcpServers.heyalgo.url, "https://app.heyalgo.ai/api/mcp");
    assert.equal(written.mcpServers.heyalgo.headers.Authorization, "Bearer hey_mcp_abc");
    if (process.platform !== "win32") {
      assert.equal(statSync(join(cursorDir, "mcp.json")).mode & 0o777, 0o600);
    }
  });

  test("parseFlags keeps boolean flags from swallowing subcommands and supports --key=value", () => {
    assert.deepEqual(parseFlags(["--json", "status"]), {
      positional: ["status"],
      flags: { json: true },
    });
    assert.deepEqual(parseFlags(["upgrade", "--tier=team-80000", "--no-open", "--no-wait"]), {
      positional: ["upgrade"],
      flags: { tier: "team-80000", "no-open": true, "no-wait": true },
    });
    assert.deepEqual(parseFlags(["--no-mcp", "login", "--client", "Codex"]), {
      positional: ["login"],
      flags: { "no-mcp": true, client: "Codex" },
    });
  });

  test("readConfig honors explicit HEYALGO_ORIGIN override over stored mcpEndpoint", () => {
    const cfgPath = join(tmp, "override-config.json");
    writeConfig(
      {
        accessToken: "hey_mcp_stored",
        origin: "https://app.heyalgo.ai",
        mcpEndpoint: "https://app.heyalgo.ai/api/mcp",
      },
      { HEYALGO_CONFIG_PATH: cfgPath },
    );

    const overridden = readConfig({
      HEYALGO_CONFIG_PATH: cfgPath,
      HEYALGO_ORIGIN: "https://staging.heyalgo.ai/",
    });
    assert.equal(overridden.origin, "https://staging.heyalgo.ai");
    assert.equal(overridden.mcpEndpoint, "https://staging.heyalgo.ai/api/mcp");
    assert.equal(overridden.accessToken, "hey_mcp_stored");

    const defaultCfg = readConfig({ HEYALGO_CONFIG_PATH: cfgPath });
    assert.equal(defaultCfg.mcpEndpoint, "https://app.heyalgo.ai/api/mcp");
  });

  test("configureClaudeCodeMcp and configureCodexMcp remove stale entries before adding", () => {
    const calls = [];
    const fakeExec = (bin, args) => {
      calls.push([bin, ...args]);
    };

    const claudeRes = configureClaudeCodeMcp("https://app.heyalgo.ai/api/mcp", "hey_mcp_tok", fakeExec);
    assert.equal(claudeRes.status, "configured");
    assert.deepEqual(calls[0], ["claude", "mcp", "remove", "-s", "user", "heyalgo"]);
    assert.deepEqual(calls[1], ["claude", "mcp", "remove", "heyalgo"]);
    assert.deepEqual(calls[2], [
      "claude",
      "mcp",
      "add",
      "--transport",
      "http",
      "--scope",
      "user",
      "heyalgo",
      "https://app.heyalgo.ai/api/mcp",
      "--header",
      "Authorization: Bearer hey_mcp_tok",
    ]);

    calls.length = 0;
    const codexRes = configureCodexMcp("https://app.heyalgo.ai/api/mcp", fakeExec);
    assert.equal(codexRes.status, "configured");
    assert.deepEqual(calls[0], ["codex", "mcp", "remove", "heyalgo"]);
    assert.deepEqual(calls[1], ["codex", "mcp", "add", "heyalgo", "--url", "https://app.heyalgo.ai/api/mcp"]);
  });

  test("mcpRpc parses Streamable HTTP text/event-stream responses cleanly", async () => {
    const sseServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"list_workspaces"}]}}\n\n');
    });
    await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    const { port } = sseServer.address();
    try {
      const result = await mcpRpc(`http://127.0.0.1:${port}/api/mcp`, "hey_mcp_tok", "tools/list", {});
      assert.equal(result.tools[0].name, "list_workspaces");
    } finally {
      sseServer.close();
    }
  });
});
