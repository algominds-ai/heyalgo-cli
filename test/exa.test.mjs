import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { parseFlags, runCli } from "../src/cli.mjs";
import {
  buildQualifyDecisions,
  parseQuestionSpecs,
  validateIsoDate,
} from "../src/exa.mjs";
import {
  buildExaMcpUrl,
  configureClaudeCodeExaMcp,
  configureCodexExaMcp,
  configureCursorExaMcp,
} from "../src/mcp-install.mjs";

function captureIo(env, extra = {}) {
  let out = "";
  let err = "";
  return {
    env,
    todayUtc: "2026-12-23",
    ...extra,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    readOut: () => out,
    readErr: () => err,
  };
}

describe("heyalgo exa integration", () => {
  let server;
  let baseUrl;
  let tmp;
  const seenRequests = [];

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "heyalgo-exa-test-"));

    server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      seenRequests.push({ url: req.url, apiKey: req.headers["x-api-key"], body });

      if (req.headers["x-api-key"] === "bad-key") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid API key" }));
        return;
      }
      if (req.headers["x-api-key"] === "out-of-credits") {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Insufficient credits" }));
        return;
      }
      if (req.headers["x-api-key"] === "starter-plan" && (body.snapshotAsOf || body.contents?.snapshotAsOf)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ tag: "SNAPSHOT_NOT_ON_PLAN", error: "Upgrade required for Snapshot" }));
        return;
      }

      if (req.url === "/search") {
        if (body.decisions) {
          const baseAnswers = {
            operating_status: {
              type: "choice",
              choice: "operating",
              probabilities: { operating: 0.99, acquired: 0.01, shut_down: 0 },
              confidence: 0.98,
            },
            is_b2b: { type: "noul", noul: 0.97 },
            active_growth_signals: { type: "noul", noul: 0.88 },
            technical_buyer_fit: {
              type: "score",
              score: 2.91,
              legend: {
                "0": "Not a software or technology company",
                "1": "General software company with limited technical buyer focus",
                "2": "Software company using AI or serving technical teams",
                "3": "Core AI, data, or developer infrastructure company",
              },
              probabilities: { "0": 0, "1": 0, "2": 0.09, "3": 0.91 },
              confidence: 0.95,
            },
            soc2: { type: "noul", noul: 0.94 },
            q1: { type: "noul", noul: 0.12 },
            missing_info: { type: "refusal" },
          };
          const answers = {};
          for (const key of Object.keys(body.decisions.questions || {})) {
            answers[key] = baseAnswers[key] ?? { type: "noul", noul: 0.5 };
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              requestId: "req_decide_1",
              searchTime: 180.5,
              costDollars: { total: 0.007 },
              results: [
                {
                  id: "https://stripe.com/",
                  url: "https://stripe.com/",
                  title: "Stripe | Financial Infrastructure",
                  highlights: ["Stripe builds programmable financial infrastructure for businesses."],
                },
              ],
              decisions: { answers },
            }),
          );
          return;
        }

        if (body.contents?.snapshotAsOf) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              requestId: "req_snap_1",
              searchTime: 210,
              costDollars: { total: 0.005 },
              results: [
                {
                  id: "https://exa.ai/",
                  url: "https://exa.ai/",
                  title: "Exa — AI Search (Legacy Title)",
                  highlights: ["Exa search API overview v1."],
                },
                {
                  id: "https://exa.ai/old-launch",
                  url: "https://exa.ai/old-launch",
                  title: "Old Launch Post",
                  highlights: ["Archived launch details."],
                },
              ],
            }),
          );
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            requestId: "req_search_1",
            searchTime: 142.3,
            costDollars: { total: 0.005 },
            results: [
              {
                id: "https://exa.ai/",
                url: "https://exa.ai/",
                title: "Exa — The world's data for AI agents",
                publishedDate: "2026-12-22T00:00:00.000Z",
                highlights: ["Exa Search API highlights and contents documentation."],
              },
              {
                id: "https://exa.ai/blog/exa-for-open-source",
                url: "https://exa.ai/blog/exa-for-open-source",
                title: "Exa for Open Source",
                publishedDate: "2026-12-23T00:00:00.000Z",
                highlights: ["Sponsoring open-source maintainers with credits and cash."],
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/contents") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            requestId: "req_contents_1",
            costDollars: { total: 0.002 },
            results: [
              {
                id: "https://exa.ai/docs/search/snapshot",
                url: "https://exa.ai/docs/search/snapshot",
                title: "Exa Snapshot Docs",
                text: "Pin Search and Contents to a stored version of a page.",
              },
            ],
            statuses: [
              { id: "https://exa.ai/docs/search/snapshot", status: "success", source: "cached" },
              {
                id: "https://exa.ai/uncached",
                status: "error",
                error: { tag: "CONTENT_NOT_CACHED", httpStatusCode: 404 },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(() => {
    server?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("exa search and exa snapshot hit /search with expected payloads and honor guardrails", async () => {
    const env = { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: baseUrl };

    const searchIo = captureIo(env);
    assert.equal(
      await runCli(
        ["exa", "search", "Exa", "Search", "API", "-n", "3", "--domains", "exa.ai", "--since", "2026-12-01", "--json"],
        searchIo,
      ),
      0,
    );
    const searchData = JSON.parse(searchIo.readOut());
    assert.equal(searchData.requestId, "req_search_1");
    assert.equal(searchData.results.length, 2);
    const lastSearch = seenRequests.at(-1).body;
    assert.deepEqual(lastSearch.includeDomains, ["exa.ai"]);
    assert.equal(lastSearch.startPublishedDate, "2026-12-01");
    assert.deepEqual(lastSearch.contents, { highlights: true });

    const snapIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "snapshot", "Exa AI", "--as-of", "2026-12-01", "--type", "lite", "--json"], snapIo),
      0,
    );
    const snapData = JSON.parse(snapIo.readOut());
    assert.equal(snapData.snapshotAsOf, "2026-12-01");
    assert.equal(seenRequests.at(-1).body.contents.snapshotAsOf, "2026-12-01");

    // Rejects invalid snapshot + published-date combination before calling Exa.
    const badComboIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "search", "Exa", "--as-of", "2026-12-01", "--since", "2026-11-01"], badComboIo),
      1,
    );
    assert.match(badComboIo.readErr(), /Do not combine --as-of/);

    // Rejects unsupported search type for Snapshot.
    const badTypeIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "snapshot", "Exa", "--as-of", "2026-12-01", "--type", "deep"], badTypeIo),
      1,
    );
    assert.match(badTypeIo.readErr(), /only supports --type auto or lite/);

    // Rejects EU endpoint with Snapshot.
    const euIo = captureIo({ EXA_API_KEY: "test-exa-key", EXA_BASE_URL: "https://api.eu.exa.ai" });
    assert.equal(await runCli(["exa", "snapshot", "Exa", "--as-of", "2026-12-01"], euIo), 1);
    assert.match(euIo.readErr(), /EU endpoint/);
  });

  test("exa contents passes top-level snapshotAsOf and reports unavailable statuses", async () => {
    const env = { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: baseUrl };
    const io = captureIo(env);
    assert.equal(
      await runCli(
        ["exa", "contents", "https://exa.ai/docs/search/snapshot", "https://exa.ai/uncached", "--as-of", "2026-12-01"],
        io,
      ),
      0,
    );
    assert.match(io.readOut(), /Exa Contents Snapshot \(2026-12-01\)/);
    assert.doesNotMatch(io.readOut(), /NaNms/);
    assert.match(io.readOut(), /Results: 1 \(\$0\.002\)/);
    assert.match(io.readOut(), /CONTENT_NOT_CACHED/);
    assert.equal(seenRequests.at(-1).body.snapshotAsOf, "2026-12-01");
    assert.deepEqual(seenRequests.at(-1).body.ids, [
      "https://exa.ai/docs/search/snapshot",
      "https://exa.ai/uncached",
    ]);
  });

  test("exa decide supports B2B qualify preset, repeatable --question flags, and --decisions-file", async () => {
    const env = { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: baseUrl };

    const presetIo = captureIo(env);
    assert.equal(await runCli(["exa", "decide", "Stripe", "--domain", "stripe.com"], presetIo), 0);
    assert.match(presetIo.readOut(), /operating_status\s+\[choice\] operating/);
    assert.match(presetIo.readOut(), /is_b2b\s+\[noul\]\s+97\.0% yes/);
    assert.match(presetIo.readOut(), /technical_buyer_fit\s+\[score\]\s+2\.91/);

    const refusalIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "decide", "Stripe", "-q", "missing_info:Does Stripe disclose secret revenue?"], refusalIo),
      0,
    );
    assert.match(refusalIo.readOut(), /missing_info\s+\[refusal\]/);

    const customIo = captureIo(env);
    assert.equal(
      await runCli(
        [
          "exa",
          "decide",
          "Stripe",
          "--question",
          "soc2:Does Stripe mention SOC 2?",
          "-q",
          "Is Stripe public?",
          "--json",
        ],
        customIo,
      ),
      0,
    );
    const sentCustom = seenRequests.at(-1).body.decisions.questions;
    assert.equal(sentCustom.soc2.type, "noul");
    assert.equal(sentCustom.q1.instructions, "Is Stripe public?");

    const rubricPath = join(tmp, "rubric.json");
    writeFileSync(rubricPath, JSON.stringify(buildQualifyDecisions("Stripe", "stripe.com")));
    const fileIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "decide", "Stripe", "--decisions-file", rubricPath, "--json"], fileIo),
      0,
    );
    assert.equal(JSON.parse(fileIo.readOut()).answers.operating_status.choice, "operating");
  });

  test("exa diff detects added, changed, and removed URLs between live search and Snapshot", async () => {
    const env = { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: baseUrl };
    const io = captureIo(env);
    assert.equal(await runCli(["exa", "diff", "Exa AI", "--as-of", "2026-12-01", "--json"], io), 0);
    const diff = JSON.parse(io.readOut());
    assert.equal(diff.summary.addedCount, 1);
    assert.equal(diff.summary.changedCount, 1);
    assert.equal(diff.summary.removedCount, 1);
    assert.equal(diff.summary.unchangedCount, 0);
    assert.equal(diff.added[0].url, "https://exa.ai/blog/exa-for-open-source");
    assert.equal(diff.changed[0].url, "https://exa.ai/");
    assert.equal(diff.removed[0].url, "https://exa.ai/old-launch");
    assert.equal(diff.totalCostDollars, 0.01);
  });

  test("exa eval runs bundled default suite and exits non-zero when an assertion fails", async () => {
    const env = { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: baseUrl };
    const passIo = captureIo(env);
    assert.equal(await runCli(["exa", "eval", "--json"], passIo), 0);
    const report = JSON.parse(passIo.readOut());
    assert.equal(report.totalCases, 3);
    assert.equal(report.passed, 3);
    assert.equal(report.failed, 0);
    assert.equal(report.passRate, 1);

    const failingSuite = join(tmp, "fail.eval.json");
    writeFileSync(
      failingSuite,
      JSON.stringify({
        name: "Failing Suite",
        cases: [
          {
            id: "missing-domain",
            mode: "search",
            query: "Exa",
            expectedDomains: ["not-present.example"],
          },
        ],
      }),
    );
    const failIo = captureIo(env);
    assert.equal(await runCli(["exa", "eval", failingSuite], failIo), 1);
    assert.match(failIo.readOut(), /\[FAIL\] missing-domain/);
  });

  test("actionable errors for missing EXA_API_KEY, 401, 402, and 403 SNAPSHOT_NOT_ON_PLAN", async () => {
    const missingIo = captureIo({ EXA_BASE_URL: baseUrl });
    assert.equal(await runCli(["exa", "search", "test"], missingIo), 1);
    assert.match(missingIo.readErr(), /Missing EXA_API_KEY/);

    const authIo = captureIo({ EXA_API_KEY: "bad-key", EXA_BASE_URL: baseUrl });
    assert.equal(await runCli(["exa", "search", "test"], authIo), 1);
    assert.match(authIo.readErr(), /authentication failed \(401\)/i);

    const creditIo = captureIo({ EXA_API_KEY: "out-of-credits", EXA_BASE_URL: baseUrl });
    assert.equal(await runCli(["exa", "search", "test"], creditIo), 1);
    assert.match(creditIo.readErr(), /credits exhausted/i);

    const planIo = captureIo({ EXA_API_KEY: "starter-plan", EXA_BASE_URL: baseUrl });
    assert.equal(await runCli(["exa", "snapshot", "test", "--as-of", "2026-12-01"], planIo), 1);
    assert.match(planIo.readErr(), /SNAPSHOT_NOT_ON_PLAN/);
  });

  test("exa mcp-install safely configures Cursor, Claude Code, and Codex with Exa MCP", async () => {
    const fakeHome = join(tmp, "exa-home");
    const cursorDir = join(fakeHome, ".cursor");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(join(cursorDir, "mcp.json"), JSON.stringify({ mcpServers: { keep: { url: "https://keep.test" } } }));

    const calls = [];
    const seenOpts = [];
    const fakeExec = (bin, args, opts) => {
      calls.push([bin, ...args]);
      seenOpts.push(opts);
    };

    const url = buildExaMcpUrl(["web_search_exa", "web_search_advanced_exa"]);
    assert.equal(url, "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa");

    const cur = configureCursorExaMcp(url, "exa_key_123", fakeHome);
    assert.equal(cur.status, "configured");
    const written = JSON.parse(readFileSync(join(cursorDir, "mcp.json"), "utf8"));
    assert.equal(written.mcpServers.keep.url, "https://keep.test");
    assert.equal(written.mcpServers.exa.url, url);
    assert.equal(written.mcpServers.exa.headers["x-api-key"], "exa_key_123");

    // Reinstalling without --with-key preserves an existing keyed Cursor entry instead of overwriting it.
    const curReinstall = configureCursorExaMcp(url, null, fakeHome);
    assert.equal(curReinstall.status, "skipped");
    assert.match(curReinstall.note, /already configured/);
    const afterReinstall = JSON.parse(readFileSync(join(cursorDir, "mcp.json"), "utf8"));
    assert.equal(afterReinstall.mcpServers.exa.headers["x-api-key"], "exa_key_123");

    configureClaudeCodeExaMcp(url, null, fakeExec);
    configureCodexExaMcp(url, fakeExec);
    // Non-destructive Exa install captures stderr/stdout and never deletes an existing entry before add succeeds.
    assert.deepEqual(calls[0], ["claude", "mcp", "add", "--transport", "http", "--scope", "user", "exa", url]);
    assert.deepEqual(calls[1], ["codex", "mcp", "add", "exa", "--url", url]);
    assert.deepEqual(seenOpts[0].stdio, ["ignore", "pipe", "pipe"]);
    assert.deepEqual(seenOpts[1].stdio, ["ignore", "pipe", "pipe"]);

    // Existing entry reported on stderr (with generic execFileSync message) is skipped cleanly in JSON & text modes.
    const existsExec = () => {
      const err = new Error("Command failed: claude mcp add");
      err.stderr = "Error: MCP server exa already exists";
      throw err;
    };
    const existsIo = captureIo({}, { home: fakeHome, exec: existsExec });
    assert.equal(await runCli(["exa", "mcp-install", "--json"], existsIo), 0);
    const existsRes = JSON.parse(existsIo.readOut());
    assert.equal(existsRes.clients.every((c) => c.status === "skipped"), true);
    assert.match(existsRes.clients[0].note, /already configured/);

    const existsTextIo = captureIo({}, { home: fakeHome, exec: existsExec });
    assert.equal(await runCli(["exa", "mcp-install"], existsTextIo), 0);
    assert.match(existsTextIo.readOut(), /already configured/);
    assert.doesNotMatch(existsTextIo.readOut(), /not detected/);

    const cliIo = captureIo({}, { home: fakeHome, exec: fakeExec });
    assert.equal(await runCli(["exa", "mcp-install", "--json"], cliIo), 0);
    const res = JSON.parse(cliIo.readOut());
    assert.match(res.endpoint, /^https:\/\/mcp\.exa\.ai\/mcp\?tools=/);
    assert.equal(res.clients.length, 3);

    // --with-key=false and space-separated `--with-key false` must never resolve EXA_API_KEY or inject a header.
    const noKeyCalls = [];
    const noKeyHome = join(tmp, "no-key-home");
    mkdirSync(join(noKeyHome, ".cursor"), { recursive: true });
    const noKeyIo = captureIo(
      { EXA_API_KEY: "secret_should_not_be_used" },
      {
        home: noKeyHome,
        exec: (bin, args) => { noKeyCalls.push([bin, ...args]); },
      },
    );
    assert.equal(await runCli(["exa", "mcp-install", "--with-key=false", "--json"], noKeyIo), 0);
    assert.equal(noKeyCalls.flat().some((a) => String(a).includes("secret_should_not_be_used")), false);
    const cursorNoKey = JSON.parse(readFileSync(join(noKeyHome, ".cursor", "mcp.json"), "utf8"));
    assert.equal(cursorNoKey.mcpServers.exa.headers, undefined);

    const spaceFalseCalls = [];
    const spaceFalseIo = captureIo(
      { EXA_API_KEY: "secret_should_not_be_used" },
      { home: join(tmp, "space-false-home"), exec: (bin, args) => { spaceFalseCalls.push([bin, ...args]); } },
    );
    assert.equal(await runCli(["exa", "mcp-install", "--with-key", "false", "--json"], spaceFalseIo), 1);
    assert.equal(spaceFalseCalls.length, 0);

    // Claude Code keyed install uses ${EXA_API_KEY} env reference and never passes literal secret in argv.
    const claudeKeyCalls = [];
    const keyedClaude = configureClaudeCodeExaMcp(url, "exa_literal_secret_xyz", (bin, args) => {
      claudeKeyCalls.push([bin, ...args]);
    });
    assert.equal(keyedClaude.status, "configured");
    assert.equal(claudeKeyCalls.flat().some((a) => String(a).includes("exa_literal_secret_xyz")), false);
    assert.equal(claudeKeyCalls.flat().includes("x-api-key: ${EXA_API_KEY}"), true);

    // ENOENT means client not installed (skipped, exit 0); non-ENOENT error surfaces status="error" and exits 1.
    const enoentExec = () => {
      const err = new Error("spawn claude ENOENT");
      err.code = "ENOENT";
      throw err;
    };
    const skipIo = captureIo({}, { home: join(tmp, "missing-home"), exec: enoentExec });
    assert.equal(await runCli(["exa", "mcp-install", "--json"], skipIo), 0);
    assert.equal(JSON.parse(skipIo.readOut()).clients.every((c) => c.status === "skipped"), true);

    const permExec = () => {
      const err = new Error("permission denied writing config");
      err.code = "EACCES";
      throw err;
    };
    const errIo = captureIo({}, { home: join(tmp, "missing-home"), exec: permExec });
    assert.equal(await runCli(["exa", "mcp-install", "--json"], errIo), 1);
    assert.equal(JSON.parse(errIo.readOut()).clients[0].status, "error");
  });

  test("date validation, strict flag errors, preset merging, and eval schema validation", async () => {
    const env = { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: baseUrl };

    assert.equal(validateIsoDate("2026-12-01"), "2026-12-01");
    assert.throws(() => validateIsoDate("2026-02-30"), /not a valid calendar date/);
    assert.throws(() => validateIsoDate("12/01/2026"), /YYYY-MM-DD/);
    assert.throws(
      () => validateIsoDate("2027-06-01", "--as-of", { allowFuture: false, todayUtc: "2026-12-23" }),
      /cannot be in the future/,
    );
    assert.deepEqual(parseQuestionSpecs(["q1:First?", "Second?"]), {
      q1: { type: "noul", instructions: "First?" },
      q2: { type: "noul", instructions: "Second?" },
    });
    const parsed = parseFlags(["exa", "decide", "Acme", "--question", "a:One", "-q", "b:Two", "-n", "4", "--json"]);
    assert.deepEqual(parsed.positional, ["exa", "decide", "Acme"]);
    assert.deepEqual(parsed.flags.question, ["a:One", "b:Two"]);
    assert.equal(parsed.flags.num, "4");
    assert.equal(parsed.flags.json, true);

    // Unknown flag rejected instead of silently ignored.
    const bogusIo = captureIo(env);
    assert.equal(await runCli(["exa", "search", "Exa", "--bogus-flag"], bogusIo), 1);
    assert.match(bogusIo.readErr(), /Unknown or unsupported flag "--bogus-flag"/);

    // Value-taking flag without value rejected instead of silently ignored.
    const missingValIo = captureIo(env);
    assert.equal(await runCli(["exa", "search", "Exa", "--domains", "--json"], missingValIo), 1);
    assert.match(missingValIo.readErr(), /Missing value for --domains/);

    const emptyNumIo = captureIo(env);
    assert.equal(await runCli(["exa", "search", "Exa", "--num="], emptyNumIo), 1);
    assert.match(emptyNumIo.readErr(), /--num must be an integer/);

    // Future --as-of rejected.
    const futureIo = captureIo(env, { todayUtc: "2026-12-23" });
    assert.equal(await runCli(["exa", "diff", "Exa", "--as-of", "2027-06-01"], futureIo), 1);
    assert.match(futureIo.readErr(), /cannot be in the future/);

    // --preset qualify merges with custom -q questions.
    const mergedIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "decide", "Stripe", "--domain", "stripe.com", "--preset", "qualify", "-q", "soc2:Has SOC 2?", "--json"], mergedIo),
      0,
    );
    const mergedQuestions = seenRequests.at(-1).body.decisions.questions;
    assert.ok(mergedQuestions.operating_status);
    assert.ok(mergedQuestions.is_b2b);
    assert.ok(mergedQuestions.soc2);

    // Per-subcommand help includes focused schema/type info.
    const decideHelpIo = captureIo(env);
    assert.equal(await runCli(["exa", "decide", "--help"], decideHelpIo), 0);
    assert.match(decideHelpIo.readOut(), /--preset qualify/);
    assert.match(decideHelpIo.readOut(), /noul/);

    const evalHelpIo = captureIo(env);
    assert.equal(await runCli(["exa", "eval", "--help"], evalHelpIo), 0);
    assert.match(evalHelpIo.readOut(), /Suite JSON schema/);

    // Malformed eval suite fails schema validation up front before calling Exa.
    const countBefore = seenRequests.length;
    const badSuitePath = join(tmp, "bad-schema.eval.json");
    writeFileSync(badSuitePath, JSON.stringify({ name: "Bad", cases: [{ id: "empty-case" }] }));
    const badSuiteIo = captureIo(env);
    assert.equal(await runCli(["exa", "eval", badSuitePath], badSuiteIo), 1);
    assert.match(badSuiteIo.readErr(), /requires a non-empty string "query"/);
    assert.equal(seenRequests.length, countBefore);

    // Duplicate question keys are rejected instead of silently dropping the first question.
    const dupKeyIo = captureIo(env);
    assert.equal(
      await runCli(["exa", "decide", "Stripe", "-q", "a:One?", "-q", "a:Two?", "--json"], dupKeyIo),
      1,
    );
    assert.equal(JSON.parse(dupKeyIo.readErr()).error.includes('Duplicate question key "a"'), true);

    // Diff text mode shows title changes and consistent removed wording.
    const diffTextIo = captureIo(env);
    assert.equal(await runCli(["exa", "diff", "Exa AI", "--as-of", "2026-12-01"], diffTextIo), 0);
    assert.match(diffTextIo.readOut(), /Title:\s+"Exa — AI Search \(Legacy Title\)" -> "Exa — The world's data for AI agents"/);
    assert.match(diffTextIo.readOut(), /Removed from top results since snapshot/);

    // Non-object ~/.cursor/mcp.json returns clean error and exits 1 via CLI.
    const badCursorHome = join(tmp, "bad-cursor");
    mkdirSync(join(badCursorHome, ".cursor"), { recursive: true });
    writeFileSync(join(badCursorHome, ".cursor", "mcp.json"), "[]");
    const badCursorRes = configureCursorExaMcp("https://mcp.exa.ai/mcp", null, badCursorHome);
    assert.equal(badCursorRes.status, "error");
    assert.match(badCursorRes.reason, /JSON object/);
    const badCursorCliIo = captureIo({}, {
      home: badCursorHome,
      exec: () => { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; },
    });
    assert.equal(await runCli(["exa", "mcp-install", "--json"], badCursorCliIo), 1);

    // Inherited Object.prototype property names (constructor, toString) must be rejected with zero side effects.
    let touchedExec = false;
    const protoIo = captureIo(env, { exec: () => { touchedExec = true; } });
    assert.equal(await runCli(["exa", "constructor"], protoIo), 1);
    assert.match(protoIo.readErr(), /Unknown exa subcommand: "constructor"/);
    assert.equal(touchedExec, false);

    // EU endpoint on exa diff fails upfront with zero outbound HTTP calls.
    let fetchCalls = 0;
    const euDiffIo = captureIo(
      { EXA_API_KEY: "test-exa-key", EXA_BASE_URL: "https://api.eu.exa.ai" },
      { fetchImpl: async () => { fetchCalls++; throw new Error("should not be called"); } },
    );
    assert.equal(await runCli(["exa", "diff", "Exa", "--as-of", "2026-12-01"], euDiffIo), 1);
    assert.match(euDiffIo.readErr(), /EU endpoint/);
    assert.equal(fetchCalls, 0);

    // Distinct non-default ports are not conflated in exa diff.
    const portDiffIo = captureIo(env, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const results = body.contents?.snapshotAsOf
          ? [{ id: "https://example.com/docs", url: "https://example.com/docs", title: "Docs", highlights: ["Same"] }]
          : [
              { id: "https://example.com/docs", url: "https://example.com/docs", title: "Docs", highlights: ["Same"] },
              { id: "https://example.com:8443/docs", url: "https://example.com:8443/docs", title: "Port Docs", highlights: ["Other"] },
            ];
        return new Response(JSON.stringify({ requestId: "r_port", results }), { status: 200 });
      },
    });
    assert.equal(await runCli(["exa", "diff", "docs", "--as-of", "2026-12-01", "--json"], portDiffIo), 0);
    const portDiff = JSON.parse(portDiffIo.readOut());
    assert.equal(portDiff.summary.addedCount, 1);
    assert.equal(portDiff.summary.unchangedCount, 1);
    assert.equal(portDiff.added[0].url, "https://example.com:8443/docs");

    // Empty --as-of= must reject upfront with zero outbound calls (never silently downgrade to live).
    for (const argv of [
      ["exa", "search", "Exa", "--as-of="],
      ["exa", "contents", "https://exa.ai/", "--as-of="],
    ]) {
      let emptyDateCalls = 0;
      const emptyDateIo = captureIo(env, {
        fetchImpl: async () => { emptyDateCalls++; throw new Error("should not call API"); },
      });
      assert.equal(await runCli(argv, emptyDateIo), 1);
      assert.match(emptyDateIo.readErr(), /YYYY-MM-DD/);
      assert.equal(emptyDateCalls, 0);
    }

    // Unknown Exa subcommand honors --json error formatting.
    const unknownJsonIo = captureIo(env);
    assert.equal(await runCli(["exa", "bogus-sub", "--json"], unknownJsonIo), 1);
    assert.match(JSON.parse(unknownJsonIo.readErr()).error, /Unknown exa subcommand: "bogus-sub"/);

    // Empty eval suite path, extra paths, and empty --decisions-file= fail upfront with zero outbound calls.
    for (const argv of [
      ["exa", "eval", ""],
      ["exa", "eval", "a.json", "b.json"],
      ["exa", "decide", "Stripe", "--decisions-file="],
      ["exa", "decide", "Stripe", "--decisions-file", ""],
    ]) {
      let emptyArgCalls = 0;
      const emptyArgIo = captureIo(env, {
        fetchImpl: async () => { emptyArgCalls++; throw new Error("should not call API"); },
      });
      assert.equal(await runCli(argv, emptyArgIo), 1);
      assert.equal(emptyArgCalls, 0);
    }

    // Malformed HTTP 200 {} Snapshot response aborts exa diff before issuing the live search.
    let diffCalls = 0;
    const malformedSnapIo = captureIo(env, {
      fetchImpl: async () => {
        diffCalls++;
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    assert.equal(await runCli(["exa", "diff", "Exa", "--as-of", "2026-12-01"], malformedSnapIo), 1);
    assert.match(malformedSnapIo.readErr(), /Malformed Exa API \/search response/);
    assert.equal(diffCalls, 1);

    // Diff detects content changes occurring past character 240 without truncating them away.
    const prefix = "A".repeat(260);
    const lateDiffIo = captureIo(env, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const text = body.contents?.snapshotAsOf ? `${prefix} price=$29/mo` : `${prefix} price=$49/mo`;
        return new Response(
          JSON.stringify({
            requestId: "r_late",
            results: [{ id: "https://example.com/pricing", url: "https://example.com/pricing", title: "Pricing", highlights: [text] }],
          }),
          { status: 200 },
        );
      },
    });
    assert.equal(await runCli(["exa", "diff", "pricing", "--as-of", "2026-12-01", "--json"], lateDiffIo), 0);
    const lateDiff = JSON.parse(lateDiffIo.readOut());
    assert.equal(lateDiff.summary.changedCount, 1);
    assert.notEqual(lateDiff.changed[0].beforeExcerpt, lateDiff.changed[0].afterExcerpt);
    assert.match(lateDiff.changed[0].afterExcerpt, /\$49\/mo/);

    // Diff detects page text changes even when highlights are identical.
    const textOnlyDiffIo = captureIo(env, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.contents?.text, true);
        const pageText = body.contents?.snapshotAsOf ? "Starter plan is $29/mo." : "Starter plan is $49/mo.";
        return new Response(
          JSON.stringify({
            requestId: "r_text_diff",
            results: [
              {
                id: "https://example.com/pricing",
                url: "https://example.com/pricing",
                title: "Pricing",
                highlights: ["Flexible plans for teams."],
                text: pageText,
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    assert.equal(await runCli(["exa", "diff", "pricing", "--as-of", "2026-12-01", "--json"], textOnlyDiffIo), 0);
    const textDiff = JSON.parse(textOnlyDiffIo.readOut());
    assert.equal(textDiff.summary.changedCount, 1);
    assert.match(textDiff.changed[0].afterExcerpt, /\$49\/mo/);

    // Decisions rejects empty or partial answer maps instead of succeeding silently.
    const emptyAnswersIo = captureIo(env, {
      fetchImpl: async () =>
        new Response(JSON.stringify({ requestId: "r_empty_ans", results: [], decisions: { answers: {} } }), { status: 200 }),
    });
    assert.equal(await runCli(["exa", "decide", "Stripe", "-q", "b2b:Is it B2B?"], emptyAnswersIo), 1);
    assert.match(emptyAnswersIo.readErr(), /missing answer for requested question "b2b"/);

    // Parse-time error honors --json=true and empty --type="" fails cleanly.
    const jsonEqErrIo = captureIo(env);
    assert.equal(await runCli(["exa", "search", "Exa", "--json=true", "--num"], jsonEqErrIo), 1);
    assert.match(JSON.parse(jsonEqErrIo.readErr()).error, /Missing value for --num/);

    const emptyTypeIo = captureIo(env);
    assert.equal(await runCli(["exa", "search", "Exa", "--type="], emptyTypeIo), 1);
    assert.match(emptyTypeIo.readErr(), /Invalid --type/);

    // Decisions rejects wrong answer type, out-of-range probability, or unlisted choice option.
    for (const badAnswer of [
      { b2b: { type: "score", score: 1 } },
      { b2b: { type: "noul", noul: 1.5 } },
      { b2b: { type: "unknown" } },
    ]) {
      const badAnsIo = captureIo(env, {
        fetchImpl: async () =>
          new Response(JSON.stringify({ requestId: "r_bad_ans", results: [], decisions: { answers: badAnswer } }), { status: 200 }),
      });
      assert.equal(await runCli(["exa", "decide", "Stripe", "-q", "b2b:Is it B2B?"], badAnsIo), 1);
      assert.match(badAnsIo.readErr(), /Malformed Exa Decisions/);
    }

    // Malformed result entry (`results: [null]` or non-array highlights) fails only that eval case cleanly.
    const badResSuite = join(tmp, "bad-result-entry.eval.json");
    writeFileSync(
      badResSuite,
      JSON.stringify({
        name: "Malformed Result Eval",
        cases: [
          { id: "bad-entry", mode: "search", query: "Exa" },
          { id: "good-entry", mode: "search", query: "Exa" },
        ],
      }),
    );
    let evalCallNum = 0;
    const badResEvalIo = captureIo(env, {
      fetchImpl: async () => {
        evalCallNum++;
        if (evalCallNum === 1) {
          return new Response(JSON.stringify({ requestId: "r1", results: [null] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            requestId: "r2",
            costDollars: { total: 0.005 },
            results: [{ id: "https://exa.ai/", url: "https://exa.ai/", title: "Exa", highlights: ["ok"] }],
          }),
          { status: 200 },
        );
      },
    });
    assert.equal(await runCli(["exa", "eval", badResSuite, "--json"], badResEvalIo), 1);
    const badResReport = JSON.parse(badResEvalIo.readOut());
    assert.equal(badResReport.passed, 1);
    assert.equal(badResReport.failed, 1);
    assert.equal(badResReport.totalCostDollars, null);

    // Malformed eval case #2 after a valid case #1 fails preflight with ZERO outbound calls.
    const badCases = [
      { id: 123, mode: "search", query: "Exa" },
      { id: "misspelled-field", mode: "search", query: "Exa", expectedKeyword: ["search"] },
      { id: "bad-mode-field", mode: "decide", query: "Stripe", category: "company" },
      { id: "bad-include", mode: "search", query: "Exa", includeDomains: "exa.ai" },
      { id: "bad-text-bool", mode: "search", query: "Exa", text: "false" },
      { id: "bad-domains", mode: "search", query: "Exa", expectedDomains: "exa.ai" },
      { id: "bad-num", mode: "search", query: "Exa", numResults: 0 },
      { id: "bad-snap-type", mode: "search", query: "Exa", snapshotDaysAgo: 10, type: "deep" },
      { id: "bad-op", mode: "decide", query: "Stripe", expectedDecisions: { is_b2b: { minProb: 0.7 } } },
      { id: "bad-op-for-type", mode: "decide", query: "Stripe", expectedDecisions: { is_b2b: { minScore: 1 } } },
      { id: "unknown-q-key", mode: "decide", query: "Stripe", expectedDecisions: { missing_q: { minNoul: 0.5 } } },
      { id: "bad-choice-opt", mode: "decide", query: "Stripe", expectedDecisions: { operating_status: { choice: "ipo" } } },
      { id: "bad-rubric", mode: "decide", query: "Stripe", decisions: { questions: { q1: { type: "invalid", instructions: "x" } } } },
      { id: "bad-choice-criteria", mode: "decide", query: "Stripe", decisions: { questions: { q1: { type: "choice", instructions: "Pick" } } } },
      { id: "bad-score-criteria", mode: "decide", query: "Stripe", decisions: { questions: { q1: { type: "score", instructions: "Rate", criteria: ["only-one"] } } } },
      { id: "decide-snap", mode: "decide", query: "Stripe", snapshotAsOf: "2026-12-01" },
    ];
    for (const badCase of badCases) {
      const p = join(tmp, `${badCase.id}.eval.json`);
      writeFileSync(
        p,
        JSON.stringify({
          name: "Preflight Suite",
          cases: [{ id: "valid-first", mode: "search", query: "Exa" }, badCase],
        }),
      );
      let callsMade = 0;
      const badEvalIo = captureIo(env, {
        fetchImpl: async () => { callsMade++; throw new Error("should not call API"); },
      });
      assert.equal(await runCli(["exa", "eval", p], badEvalIo), 1);
      assert.equal(callsMade, 0);
    }

    // Reserved __proto__ key rejected with zero outbound requests (alone and alongside valid key).
    for (const argv of [
      ["exa", "decide", "Stripe", "-q", "__proto__:Is it B2B?"],
      ["exa", "decide", "Stripe", "-q", "b2b:Is it B2B?", "-q", "__proto__:Hidden?"],
    ]) {
      let protoCalls = 0;
      const protoQIo = captureIo(env, {
        fetchImpl: async () => { protoCalls++; throw new Error("should not call API"); },
      });
      assert.equal(await runCli(argv, protoQIo), 1);
      assert.match(protoQIo.readErr(), /reserved/i);
      assert.equal(protoCalls, 0);
    }

    // Conflicting question key between --decisions-file and --preset qualify fails upfront with zero calls.
    const conflictRubric = join(tmp, "conflict-rubric.json");
    writeFileSync(
      conflictRubric,
      JSON.stringify({ questions: { is_b2b: { type: "noul", instructions: "Conflicts with preset" } } }),
    );
    let conflictCalls = 0;
    const conflictIo = captureIo(env, {
      fetchImpl: async () => { conflictCalls++; throw new Error("should not call API"); },
    });
    assert.equal(
      await runCli(["exa", "decide", "Stripe", "--preset", "qualify", "--decisions-file", conflictRubric], conflictIo),
      1,
    );
    assert.match(conflictIo.readErr(), /Duplicate question key "is_b2b"/);
    assert.equal(conflictCalls, 0);

    // Upstream error echoing EXA_API_KEY in message, tag, or across the 240-char truncation boundary is redacted.
    const secret = "exa_super_secret_token_9876543210";
    for (const [status, bodyText] of [
      [401, JSON.stringify({ error: `Rejected key ${secret}` })],
      [400, JSON.stringify({ tag: secret, error: "Bad request" })],
      [500, `${"x".repeat(230)}${secret}tail`],
    ]) {
      const redactIo = captureIo(
        { EXA_API_KEY: secret, EXA_BASE_URL: baseUrl },
        { fetchImpl: async () => new Response(bodyText, { status }) },
      );
      assert.equal(await runCli(["exa", "search", "Exa"], redactIo), 1);
      assert.equal(redactIo.readErr().includes(secret), false);
      assert.equal(redactIo.readErr().includes("exa_super_secret"), false);
      assert.match(redactIo.readErr(), /\[REDACTED\]/);
    }

    // Short flag boundary: `-q -h` fails with missing value and zero outbound requests.
    let shortBoundaryCalls = 0;
    const shortBoundaryIo = captureIo(env, {
      fetchImpl: async () => { shortBoundaryCalls++; throw new Error("should not call API"); },
    });
    assert.equal(await runCli(["exa", "decide", "Stripe", "-q", "-h"], shortBoundaryIo), 1);
    assert.match(shortBoundaryIo.readErr(), /Missing value for -q/);
    assert.equal(shortBoundaryCalls, 0);

    // --decisions-file respects --prompt and --preset qualify.
    const customRubric = join(tmp, "custom-rubric.json");
    writeFileSync(
      customRubric,
      JSON.stringify({
        questions: { soc2: { type: "noul", instructions: "Has SOC 2?" } },
      }),
    );
    const filePresetIo = captureIo(env);
    assert.equal(
      await runCli(
        ["exa", "decide", "Stripe", "--domain", "stripe.com", "--decisions-file", customRubric, "--preset", "qualify", "--prompt", "Focus strictly on Stripe Inc.", "--json"],
        filePresetIo,
      ),
      0,
    );
    const sentFileReq = seenRequests.at(-1).body.decisions;
    assert.equal(sentFileReq.decisionPrompt, "Focus strictly on Stripe Inc.");
    assert.ok(sentFileReq.questions.operating_status);
    assert.ok(sentFileReq.questions.soc2);
  });
});
