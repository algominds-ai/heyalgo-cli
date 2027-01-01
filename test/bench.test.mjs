import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  BENCH_PROVIDER_ORDER,
  detectConfiguredBenchProviders,
  resolveSelectedBenchProviders,
  runSearchBenchmark,
  validateBenchSuite,
} from "../src/bench.mjs";
import { runCli } from "../src/cli.mjs";
import { renderBenchHtml, renderBenchMarkdown } from "../src/report.mjs";

function makeIo(env = {}, fetchImpl = undefined) {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
      env,
      fetchImpl,
    },
    get stdout() { return out; },
    get stderr() { return err; },
  };
}

describe("heyalgo bench — multi-provider AI Search API benchmark", () => {
  it("lists all 6 providers and bundled cases with zero API keys", async () => {
    const capture = makeIo({});
    const code = await runCli(["bench", "--list", "--json"], capture.io);
    assert.equal(code, 0);
    const parsed = JSON.parse(capture.stdout);
    assert.equal(parsed.totalCases, 8);
    assert.deepEqual(
      parsed.providers.map((p) => p.id),
      BENCH_PROVIDER_ORDER,
    );
    assert.equal(parsed.providers.every((p) => p.configured === false), true);
  });

  it("detects configured providers and fails cleanly when zero keys are set", () => {
    const detected = detectConfiguredBenchProviders({
      EXA_API_KEY: "exa_k",
      SERPER_API_KEY: "serp_k",
    });
    assert.equal(detected.find((p) => p.id === "exa").configured, true);
    assert.equal(detected.find((p) => p.id === "serper").configured, true);
    assert.equal(detected.find((p) => p.id === "tavily").configured, false);
    assert.deepEqual(
      resolveSelectedBenchProviders(undefined, { EXA_API_KEY: "exa_k", SERPER_API_KEY: "serp_k" }),
      ["exa", "serper"],
    );
    assert.throws(() => resolveSelectedBenchProviders(undefined, {}), /No search provider API keys detected/);
    assert.throws(() => resolveSelectedBenchProviders(["unknown"], {}), /Unknown benchmark provider/);
    assert.throws(() => resolveSelectedBenchProviders(["tavily"], { EXA_API_KEY: "exa_k" }), /TAVILY_API_KEY is not set/);
  });

  it("validates benchmark suite invariants and rejects malformed cases", () => {
    assert.throws(() => validateBenchSuite({ cases: [] }), /non-empty "cases" array/);
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "dup", query: "a" }, { id: "dup", query: "b" }] }),
      /Duplicate benchmark case id/,
    );
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "bad-mode", mode: "bogus", query: "a" }] }),
      /unsupported mode/,
    );
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "snap", mode: "snapshot", query: "a" }] }),
      /requires snapshotAsOf or snapshotDaysAgo/,
    );
  });

  it("runs all 6 adapters fairly, separates unsupported capability cases from core search pass rate, and redacts secrets on error", async () => {
    const suite = {
      name: "Test Head-to-Head Suite",
      cases: [
        {
          id: "core-docs",
          category: "docs",
          mode: "search",
          query: "Model Context Protocol specification",
          numResults: 3,
          minResults: 1,
          expectedAnyDomain: ["modelcontextprotocol.io"],
          expectedKeywords: ["protocol"],
        },
        {
          id: "cap-snapshot",
          category: "snapshot",
          mode: "snapshot",
          query: "Exa AI search engine",
          snapshotAsOf: "2026-12-01",
          minResults: 1,
          expectedAnyDomain: ["exa.ai"],
        },
        {
          id: "cap-decide",
          category: "decisions",
          mode: "decide",
          query: "Stripe",
          domain: "stripe.com",
          minResults: 1,
          expectedAnyDomain: ["stripe.com"],
          expectedDecisions: {
            operating_status: { choice: "operating" },
            is_b2b: { minNoul: 0.7 },
          },
        },
      ],
    };

    const calls = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      calls.push({ url: u, method: init?.method, headers: init?.headers, redirect: init?.redirect });
      assert.equal(init?.redirect, "error");

      if (u.startsWith("https://api.exa.ai/search")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.decisions) {
          return new Response(
            JSON.stringify({
              requestId: "exa-dec",
              results: [{ url: "https://stripe.com/billing", title: "Stripe Billing", highlights: ["Stripe B2B billing"] }],
              decisions: {
                answers: {
                  operating_status: {
                    type: "choice",
                    choice: "operating",
                    probabilities: { operating: 0.99, acquired: 0.01, shut_down: 0 },
                    confidence: 0.98,
                  },
                  is_b2b: { type: "noul", noul: 0.95 },
                  active_growth_signals: { type: "noul", noul: 0.86 },
                  technical_buyer_fit: {
                    type: "score",
                    score: 2.8,
                    probabilities: { "0": 0, "1": 0, "2": 0.2, "3": 0.8 },
                    confidence: 0.91,
                  },
                },
              },
              costDollars: { total: 0.005 },
            }),
            { status: 200 },
          );
        }
        if (body.contents?.snapshotAsOf) {
          return new Response(
            JSON.stringify({
              requestId: "exa-snap",
              results: [{ url: "https://exa.ai/docs", title: "Exa Snapshot", highlights: ["Exa AI search engine"] }],
              costDollars: { total: 0.005 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            requestId: "exa-search",
            results: [{ url: "https://modelcontextprotocol.io/specification", title: "MCP Spec", highlights: ["Model Context Protocol Streamable HTTP"] }],
            costDollars: { total: 0.005 },
          }),
          { status: 200 },
        );
      }

      if (u === "https://api.tavily.com/search") {
        return new Response(
          JSON.stringify({
            results: [{ url: "https://modelcontextprotocol.io/docs", title: "MCP Docs", content: "Model Context Protocol specification details" }],
          }),
          { status: 200 },
        );
      }

      if (u.startsWith("https://api.search.brave.com/res/v1/web/search")) {
        return new Response(
          JSON.stringify({
            web: {
              results: [{ url: "https://modelcontextprotocol.io/spec", title: "MCP", description: "Protocol spec" }],
            },
          }),
          { status: 200 },
        );
      }

      if (u === "https://google.serper.dev/search") {
        return new Response(
          JSON.stringify({
            organic: [{ link: "https://modelcontextprotocol.io/", title: "MCP", snippet: "Official protocol documentation" }],
          }),
          { status: 200 },
        );
      }

      if (u === "https://api.firecrawl.dev/v2/search") {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              web: [{ url: "https://modelcontextprotocol.io/intro", title: "MCP Intro", description: "Protocol overview" }],
            },
          }),
          { status: 200 },
        );
      }

      if (u === "https://api.perplexity.ai/search") {
        return new Response(
          JSON.stringify({
            id: "pplx-1",
            results: [{ url: "https://modelcontextprotocol.io/specification", title: "MCP", snippet: "Protocol spec" }],
          }),
          { status: 200 },
        );
      }

      return new Response("unexpected url", { status: 500 });
    };

    const env = {
      EXA_API_KEY: "secret_exa_123",
      TAVILY_API_KEY: "secret_tav_123",
      BRAVE_API_KEY: "secret_brv_123",
      SERPER_API_KEY: "secret_srp_123",
      FIRECRAWL_API_KEY: "secret_fc_123",
      PERPLEXITY_API_KEY: "secret_pplx_123",
    };

    let tick = 1000;
    const report = await runSearchBenchmark(
      suite,
      {},
      {
        env,
        fetchImpl,
        now: () => (tick += 40),
        judgeCase: async ({ evalCase }) => ({
          provider: "openai",
          api: "responses",
          model: "gpt-4.1-mini",
          relevance: 92,
          freshness: 90,
          actionability: 88,
          overall: evalCase.id === "core-docs" ? 90 : 94,
          rationale: "Relevant official docs.",
        }),
      },
    );

    assert.equal(report.allPassed, true);
    assert.equal(report.providers.length, 6);

    const exa = report.providers.find((p) => p.provider === "exa");
    assert.equal(exa.corePassed, 1);
    assert.equal(exa.coreTotal, 1);
    assert.equal(exa.capabilityPassed, 2);
    assert.equal(exa.capabilityTotal, 2);
    assert.equal(exa.unsupported, 0);
    assert.equal(exa.totalCostDollars, 0.015);

    for (const id of ["tavily", "brave", "serper", "firecrawl", "perplexity"]) {
      const p = report.providers.find((x) => x.provider === id);
      assert.equal(p.corePassed, 1, `${id} should pass core search`);
      assert.equal(p.corePassRate, 1, `${id} core pass rate must not be penalized by unsupported capabilities`);
      assert.equal(p.unsupported, 2, `${id} should mark snapshot & decide unsupported`);
      assert.equal(p.failed, 0);
    }

    // Verify Markdown and HTML rendering + XSS escaping
    const md = renderBenchMarkdown({ ...report, suite: "Bench <script>alert(1)</script>" });
    assert.ok(md.includes("## Head-to-Head Summary"));
    assert.ok(md.includes("## Agent Capabilities Matrix"));
    assert.ok(md.includes("Algominds participates in Exa for Open Source"));
    assert.ok(md.includes("unsupported"));

    const html = renderBenchHtml({ ...report, suite: "Bench <script>alert(1)</script>" });
    assert.equal(html.includes("<script>"), false);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

    // Verify secret redaction when a provider echoes back an API key in an HTTP 401 error
    const errReport = await runSearchBenchmark(
      { name: "Err", cases: [suite.cases[0]] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "tvly-super-secret-token" },
        fetchImpl: async () => new Response('{"error":"bad key tvly-super-secret-token"}', { status: 401 }),
      },
    );
    assert.equal(errReport.allPassed, false);
    const errMsg = errReport.providers[0].cases[0].failures[0];
    assert.equal(errMsg.includes("tvly-super-secret-token"), false);
    assert.ok(errMsg.includes("[REDACTED]"));
  });

  it("rejects non-HTTPS non-localhost provider base URLs and writes Markdown/HTML files via CLI", async () => {
    const captureBadUrl = makeIo({
      TAVILY_API_KEY: "tvly_test",
      TAVILY_BASE_URL: "http://evil.example.com",
    });
    const badCode = await runCli(["bench", "--providers", "tavily", "--json"], captureBadUrl.io);
    assert.equal(badCode, 1);
    assert.match(captureBadUrl.stdout + captureBadUrl.stderr, /only https:\/\/ endpoints are allowed/i);

    const dir = mkdtempSync(join(tmpdir(), "heyalgo-bench-test-"));
    try {
      const mdOut = join(dir, "bench.md");
      const htmlOut = join(dir, "bench.html");
      const capture = makeIo(
        { EXA_API_KEY: "exa_test" },
        async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (body.decisions) {
            return new Response(
              JSON.stringify({
                results: [{ url: "https://stripe.com/docs", title: "Stripe", highlights: ["Stripe billing"] }],
                decisions: {
                  answers: {
                    operating_status: {
                      type: "choice",
                      choice: "operating",
                      probabilities: { operating: 0.99, acquired: 0.01, shut_down: 0 },
                      confidence: 0.98,
                    },
                    is_b2b: { type: "noul", noul: 0.96 },
                    active_growth_signals: { type: "noul", noul: 0.85 },
                    technical_buyer_fit: {
                      type: "score",
                      score: 2.9,
                      probabilities: { "0": 0, "1": 0, "2": 0.1, "3": 0.9 },
                      confidence: 0.93,
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              results: [
                {
                  url: "https://modelcontextprotocol.io/spec",
                  title: "Model Context Protocol Streamable Neon Stripe Attention Scorecard",
                  highlights: ["streamable responses neon stripe attention scorecard exa"],
                },
                { url: "https://openai.com/api", title: "OpenAI Responses", highlights: ["responses"] },
                { url: "https://neon.tech/docs", title: "Neon", highlights: ["neon"] },
                { url: "https://stripe.com/billing", title: "Stripe", highlights: ["stripe"] },
                { url: "https://arxiv.org/abs/1706.03762", title: "Attention", highlights: ["attention"] },
                { url: "https://github.com/ossf/scorecard", title: "Scorecard", highlights: ["scorecard"] },
                { url: "https://exa.ai/", title: "Exa", highlights: ["exa"] },
              ],
            }),
            { status: 200 },
          );
        },
      );
      const code = await runCli(["bench", "--providers", "exa", "--markdown", mdOut, "--html", htmlOut], capture.io);
      assert.equal(code, 0);
      assert.ok(readFileSync(mdOut, "utf8").includes("## Head-to-Head Summary"));
      assert.ok(readFileSync(htmlOut, "utf8").includes("Per-Case Breakdown"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
