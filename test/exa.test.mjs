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
              decisions: {
                answers: {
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
                  missing_info: { type: "refusal" },
                },
              },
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
    assert.match(presetIo.readOut(), /missing_info\s+\[refusal\]/);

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
    const fakeExec = (bin, args) => {
      calls.push([bin, ...args]);
    };

    const url = buildExaMcpUrl(["web_search_exa", "web_search_advanced_exa"]);
    assert.equal(url, "https://mcp.exa.ai/mcp?tools=web_search_exa,web_search_advanced_exa");

    const cur = configureCursorExaMcp(url, "exa_key_123", fakeHome);
    assert.equal(cur.status, "configured");
    const written = JSON.parse(readFileSync(join(cursorDir, "mcp.json"), "utf8"));
    assert.equal(written.mcpServers.keep.url, "https://keep.test");
    assert.equal(written.mcpServers.exa.url, url);
    assert.equal(written.mcpServers.exa.headers["x-api-key"], "exa_key_123");

    configureClaudeCodeExaMcp(url, null, fakeExec);
    configureCodexExaMcp(url, fakeExec);
    assert.deepEqual(calls[2], ["claude", "mcp", "add", "--transport", "http", "--scope", "user", "exa", url]);
    assert.deepEqual(calls[4], ["codex", "mcp", "add", "exa", "--url", url]);

    const cliIo = captureIo({}, { home: fakeHome, exec: fakeExec });
    assert.equal(await runCli(["exa", "mcp-install", "--json"], cliIo), 0);
    const res = JSON.parse(cliIo.readOut());
    assert.match(res.endpoint, /^https:\/\/mcp\.exa\.ai\/mcp\?tools=/);
    assert.equal(res.clients.length, 3);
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

    // Non-object ~/.cursor/mcp.json returns clean error.
    const badCursorHome = join(tmp, "bad-cursor");
    mkdirSync(join(badCursorHome, ".cursor"), { recursive: true });
    writeFileSync(join(badCursorHome, ".cursor", "mcp.json"), "[]");
    const badCursorRes = configureCursorExaMcp("https://mcp.exa.ai/mcp", null, badCursorHome);
    assert.equal(badCursorRes.status, "error");
    assert.match(badCursorRes.reason, /JSON object/);
  });
});
