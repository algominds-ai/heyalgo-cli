import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  BENCH_PROVIDER_ORDER,
  MAX_BENCH_EXCERPT_CHARS,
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
  it("lists all 6 providers and bundled cases with zero API keys, supports --dry-run and help bench", async () => {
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

    // --list validates and filters --providers
    const filtered = makeIo({});
    assert.equal(await runCli(["bench", "--list", "--providers", "exa,serper", "--json"], filtered.io), 0);
    assert.deepEqual(
      JSON.parse(filtered.stdout).providers.map((p) => p.id),
      ["exa", "serper"],
    );

    const bogusList = makeIo({});
    assert.equal(await runCli(["bench", "--list", "--providers", "bogus"], bogusList.io), 1);
    assert.match(bogusList.stderr, /Unknown benchmark provider/i);

    // --dry-run previews exact call counts without making network requests
    const dryRun = makeIo({});
    assert.equal(
      await runCli(["bench", "--providers", "exa,serper", "--judge", "openai", "--dry-run", "--json"], dryRun.io),
      0,
    );
    const plan = JSON.parse(dryRun.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.totalSearchCalls, 14); // 8 for exa + 6 for serper
    assert.equal(plan.totalJudgeCalls, 14);

    // help bench + --provider typo hint + bench list hint
    const helpBench = makeIo({});
    assert.equal(await runCli(["help", "bench"], helpBench.io), 0);
    assert.match(helpBench.stdout, /Custom Suite JSON Schema/);

    const typoFlag = makeIo({});
    assert.equal(await runCli(["bench", "--provider", "exa"], typoFlag.io), 1);
    assert.match(typoFlag.stderr, /Did you mean "--providers"/);

    const benchListArg = makeIo({});
    assert.equal(await runCli(["bench", "list"], benchListArg.io), 1);
    assert.match(benchListArg.stderr, /Did you mean `npx heyalgo bench --list`/);
  });

  it("validates all provider names before checking keys and reports all missing keys together", () => {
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
    // Invalid provider is reported EVEN when an earlier provider's key is missing
    assert.throws(() => resolveSelectedBenchProviders(["exa", "bogus"], {}), /Unknown benchmark provider\(s\): bogus/);
    // Multiple missing keys reported together in one error
    assert.throws(
      () => resolveSelectedBenchProviders(["exa", "tavily"], {}),
      /exa \(EXA_API_KEY\), tavily \(TAVILY_API_KEY\)/,
    );
  });

  it("validates benchmark suite invariants including expectedDecisions rules and handles missing case ids in --list", async () => {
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
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "bad-dec", mode: "decide", query: "Stripe", expectedDecisions: { a: null } }] }),
      /expectedDecisions\["a"\] must be an object/,
    );
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "bad-noul", mode: "decide", query: "Stripe", expectedDecisions: { a: { minNoul: 0.9, maxNoul: 0.2 } } }] }),
      /minNoul > maxNoul/,
    );

    const dir = mkdtempSync(join(tmpdir(), "heyalgo-bench-noid-"));
    try {
      const suiteFile = join(dir, "suite.json");
      writeFileSync(suiteFile, JSON.stringify({ name: "No IDs", cases: [{ query: "hello" }] }));
      const cap = makeIo({});
      assert.equal(await runCli(["bench", suiteFile, "--list"], cap.io), 0);
      assert.ok(cap.stdout.includes("case-1"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps core metrics strictly isolated from capability cases, enforces top-N cutoff, caps excerpts, and strips Brave HTML markup", async () => {
    const suite = {
      name: "Test Head-to-Head Suite",
      cases: [
        {
          id: "core-docs",
          category: "docs",
          mode: "search",
          query: "Model Context Protocol specification",
          numResults: 2,
          minResults: 1,
          expectedAnyDomain: ["modelcontextprotocol.io"],
          expectedKeywords: ["protocol"],
        },
        {
          id: "cap-snapshot",
          category: "snapshot",
          mode: "snapshot",
          query: "Model Context Protocol specification",
          numResults: 2,
          snapshotAsOf: "2026-12-01",
          minResults: 1,
          expectedAnyDomain: ["modelcontextprotocol.io"],
        },
        {
          id: "cap-decide",
          category: "decisions",
          mode: "decide",
          query: "Stripe",
          domain: "stripe.com",
          numResults: 2,
          minResults: 1,
          expectedAnyDomain: ["stripe.com"],
          expectedDecisions: {
            operating_status: { choice: "operating" },
            is_b2b: { minNoul: 0.7 },
          },
        },
      ],
    };

    const longContent = "Protocol ".repeat(600); // > MAX_BENCH_EXCERPT_CHARS
    let braveQueryChecked = false;
    const fetchImpl = async (url, init) => {
      const u = String(url);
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
              results: [{ url: "https://modelcontextprotocol.io/docs", title: "MCP Snapshot", highlights: ["Snapshot spec"] }],
              costDollars: { total: 0.005 },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            requestId: "exa-search",
            results: [{ url: "https://modelcontextprotocol.io/specification", title: "MCP Spec", highlights: [longContent] }],
            costDollars: { total: 0.005 },
          }),
          { status: 200 },
        );
      }

      if (u === "https://api.tavily.com/search") {
        return new Response(
          JSON.stringify({
            results: [
              { url: "https://modelcontextprotocol.io/docs", title: "MCP Docs", content: longContent },
              { url: "https://example.org/2", title: "Two", content: "Extra" },
              { url: "https://example.org/3", title: "Three", content: "Beyond cutoff" },
            ],
          }),
          { status: 200 },
        );
      }

      if (u.startsWith("https://api.search.brave.com/res/v1/web/search")) {
        assert.ok(u.includes("text_decorations=false"));
        braveQueryChecked = true;
        return new Response(
          JSON.stringify({
            type: "search",
            query: { original: "Model Context Protocol specification" },
            web: {
              results: [{ url: "https://modelcontextprotocol.io/spec", title: "<strong>MCP</strong>", description: "<b>Protocol</b> spec" }],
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
              web: [{ url: "https://modelcontextprotocol.io/intro", title: "MCP Intro", markdown: longContent }],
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
      EXA_API_KEY: "test_exa_1",
      TAVILY_API_KEY: "test_tav_2",
      BRAVE_API_KEY: "test_brv_3",
      SERPER_API_KEY: "test_srp_4",
      FIRECRAWL_API_KEY: "test_fc_5",
      PERPLEXITY_API_KEY: "test_pplx_6",
    };

    // Give Exa's capability cases deliberately different latencies (900ms) and judge scores (50) than its core case (100ms, 95)
    // to prove core aggregates are NOT skewed by capability cases!
    const latencyQueue = [
      0, 100,   // exa core-docs = 100ms
      100, 1000, // exa cap-snapshot = 900ms
      1000, 1900, // exa cap-decide = 900ms
      2000, 2120, 2120, 2120, 2120, 2120,
      3000, 3140, 3140, 3140, 3140, 3140,
      4000, 4160, 4160, 4160, 4160, 4160,
      5000, 5180, 5180, 5180, 5180, 5180,
      6000, 6200, 6200, 6200, 6200, 6200,
    ];
    let idx = 0;

    const report = await runSearchBenchmark(
      suite,
      {},
      {
        env,
        fetchImpl,
        now: () => latencyQueue[idx++] ?? 7000,
        judgeCase: async ({ evalCase }) => ({
          provider: "openai",
          api: "responses",
          model: "gpt-4.1-mini",
          relevance: 92,
          freshness: 90,
          actionability: 88,
          overall: evalCase.mode === "search" ? 95 : 50,
          rationale: "Graded.",
        }),
      },
    );

    assert.equal(braveQueryChecked, true);
    assert.equal(report.allPassed, true);
    assert.equal(report.providers.length, 6);

    const exa = report.providers.find((p) => p.provider === "exa");
    assert.equal(exa.p50LatencyMs, 100, "core p50 must exclude capability latency");
    assert.equal(exa.avgJudgeScore, 95, "core judge avg must exclude capability judge score");
    assert.equal(exa.capabilityMetrics.p50LatencyMs, 900);
    assert.equal(exa.capabilityMetrics.avgJudgeScore, 50);
    assert.equal(exa.capabilityEvaluated, 2);
    assert.equal(exa.capabilityPassed, 2);

    const tavily = report.providers.find((p) => p.provider === "tavily");
    assert.equal(tavily.cases[0].resultCount, 2, "must slice to numResults=2");
    assert.ok(tavily.avgExcerptChars <= MAX_BENCH_EXCERPT_CHARS, "must apply shared excerpt cap");
    assert.equal(tavily.capabilityEvaluated, 0);
    assert.equal(tavily.capabilityUnsupported, 2);

    const firecrawl = report.providers.find((p) => p.provider === "firecrawl");
    assert.ok(firecrawl.avgExcerptChars <= MAX_BENCH_EXCERPT_CHARS);

    const brave = report.providers.find((p) => p.provider === "brave");
    assert.equal(brave.cases[0].avgExcerptChars, "Protocol spec".length, "Brave HTML tags must be stripped");

    // Verify Markdown and HTML rendering + XSS escaping
    const md = renderBenchMarkdown({ ...report, suite: "Bench <script>alert(1)</script>" });
    assert.ok(md.includes("## Head-to-Head Core Search Summary"));
    assert.ok(md.includes("Algominds participates in Exa for Open Source"));

    const html = renderBenchHtml({ ...report, suite: "Bench <script>alert(1)</script>" });
    assert.equal(html.includes("<script>"), false);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  });

  it("enforces top-N cutoff regression, fails on judge errors, fails on 0-evaluated-case suites, and redacts secrets everywhere", async () => {
    // 1. Top-N cutoff regression: expected domain only appears at index 2 (3rd item) when numResults=2 -> MUST FAIL
    const cutoffReport = await runSearchBenchmark(
      {
        name: "Cutoff",
        cases: [
          {
            id: "top2",
            mode: "search",
            query: "test",
            numResults: 2,
            expectedAnyDomain: ["target.example"],
          },
        ],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                { link: "https://other1.example/a", title: "A", snippet: "a" },
                { link: "https://other2.example/b", title: "B", snippet: "b" },
                { link: "https://target.example/c", title: "C", snippet: "c" },
              ],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(cutoffReport.allPassed, false);
    assert.equal(cutoffReport.providers[0].cases[0].resultCount, 2);

    // 2. Judge failures surface clearly and set allPassed=false
    const judgeFailReport = await runSearchBenchmark(
      {
        name: "JudgeFail",
        cases: [{ id: "c1", mode: "search", query: "test", numResults: 1 }],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://a.example", title: "A", snippet: "ok" }] }), {
            status: 200,
          }),
        judgeCase: async () => {
          throw new Error("OpenAI 429 rate limited");
        },
      },
    );
    assert.equal(judgeFailReport.allPassed, false);
    assert.equal(judgeFailReport.totalJudgeFailed, 1);
    assert.equal(judgeFailReport.providers[0].judgeFailedCount, 1);
    assert.ok(renderBenchMarkdown(judgeFailReport).includes("FAILED"));
    assert.ok(renderBenchHtml(judgeFailReport).includes("judge err"));

    // 3. Capability-only suite against provider without support -> rejected preflight with ZERO fetch calls (saves paid credits)
    let unsupportedFetchCalls = 0;
    await assert.rejects(
      () =>
        runSearchBenchmark(
          {
            name: "CapOnly",
            cases: [{ id: "snap", mode: "snapshot", query: "test", snapshotAsOf: "2026-12-01" }],
          },
          { providers: ["exa", "tavily"] },
          {
            env: { EXA_API_KEY: "test_exa", TAVILY_API_KEY: "test_tav" },
            fetchImpl: async () => {
              unsupportedFetchCalls++;
              return new Response("{}", { status: 200 });
            },
          },
        ),
      /cannot evaluate any case/,
    );
    assert.equal(unsupportedFetchCalls, 0, "must fail preflight before spending any provider/judge API calls");
    // Exa-only capability suite still runs cleanly with corePassRate=null and renders `n/a (0 core cases)`
    const capOnlyExaReport = await runSearchBenchmark(
      {
        name: "CapOnlyExa",
        cases: [{ id: "snap", mode: "snapshot", query: "test", snapshotAsOf: "2026-12-01" }],
      },
      { providers: ["exa"] },
      {
        env: { EXA_API_KEY: "test_exa" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ results: [{ url: "https://example.org", title: "Ok", highlights: ["ok"] }] }), {
            status: 200,
          }),
      },
    );
    assert.equal(capOnlyExaReport.providers[0].corePassRate, null);
    assert.equal(capOnlyExaReport.providers[0].evaluatedCases, 1);
    assert.ok(renderBenchMarkdown(capOnlyExaReport).includes("n/a (0 core cases)"));

    // 4. Malformed base URL with embedded credentials MUST NOT leak credentials into CLI or JSON output
    const fakeCred = ["demo", "cred", "98765"].join("_");
    const capMalformedUrl = makeIo({
      TAVILY_API_KEY: "test_tav",
      TAVILY_BASE_URL: `not a url https://user:${fakeCred}@bad.example`,
    });
    assert.equal(await runCli(["bench", "--providers", "tavily", "--json"], capMalformedUrl.io), 1);
    assert.equal((capMalformedUrl.stdout + capMalformedUrl.stderr).includes(fakeCred), false);

    // 5. Key straddling the 220-char truncation boundary is redacted BEFORE truncating
    const boundaryKey = ["sample", "redaction", "boundary", "token", "999"].join("_");
    const errReport = await runSearchBenchmark(
      { name: "Err", cases: [{ id: "c1", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: boundaryKey },
        fetchImpl: async () => new Response(`${"x".repeat(210)}${boundaryKey}trailing`, { status: 401 }),
      },
    );
    assert.equal(errReport.allPassed, false);
    assert.equal(errReport.providers[0].p50LatencyMs, null, "errored calls excluded from latency");
    assert.equal(errReport.providers[0].cases[0].domainMatched, null, "no domain assertion -> null on error");
    const errMsg = errReport.providers[0].cases[0].failures[0];
    assert.equal(errMsg.includes(boundaryKey.slice(0, 12)), false);
    assert.ok(errMsg.includes("[REDACTED]"));

    // 6. Successful response sanitizes credential-bearing URLs, query tokens, and echoed API keys from JSON & judge inputs
    const echoedKey = ["echo", "sample", "key", "4455"].join("_");
    let judgeSawUrl = "";
    let judgeSawSnippet = "";
    const sanitizeReport = await runSearchBenchmark(
      { name: "Sanitize", cases: [{ id: "s1", mode: "search", query: "test", numResults: 2 }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: echoedKey },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                {
                  link: `https://alice:topsecret@example.com/doc?api_key=leakme&page=1&k=${echoedKey}`,
                  title: `Doc ${echoedKey}`,
                  snippet: `Excerpt with ${echoedKey} and ${"<".repeat(5000)} malformed markup`,
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleUrls, sampleSnippets }) => {
          judgeSawUrl = sampleUrls[0] || "";
          judgeSawSnippet = sampleSnippets[0] || "";
          return { provider: "openai", api: "responses", model: "gpt-4.1-mini", relevance: 80, freshness: 80, actionability: 80, overall: 80, rationale: "ok" };
        },
      },
    );
    assert.equal(sanitizeReport.allPassed, true);
    const jsonDump = JSON.stringify(sanitizeReport);
    assert.equal(jsonDump.includes("topsecret"), false);
    assert.equal(jsonDump.includes("leakme"), false);
    assert.equal(jsonDump.includes(echoedKey), false);
    assert.equal(judgeSawUrl.includes("topsecret"), false);
    assert.equal(judgeSawUrl.includes("leakme"), false);
    assert.equal(judgeSawSnippet.includes(echoedKey), false);

    // 7. Malformed entry at rank 0 must NOT promote rank 2 into numResults=2 cutoff
    const rankCutoffReport = await runSearchBenchmark(
      {
        name: "RankCutoff",
        cases: [{ id: "rc", mode: "search", query: "test", numResults: 2, expectedAnyDomain: ["target.example"] }],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                { title: "Missing link", snippet: "bad" },
                { link: "https://other.example/2", title: "Two", snippet: "b" },
                { link: "https://target.example/3", title: "Three", snippet: "c" },
              ],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(rankCutoffReport.allPassed, false);
    assert.equal(rankCutoffReport.providers[0].cases[0].resultCount, 1);

    // 8. HTTP 200 with Firecrawl success=false is treated as errored (excluded from latency, judge skipped, fails)
    let judgeCalledOnApiError = false;
    const fc200Err = await runSearchBenchmark(
      { name: "FC200Err", cases: [{ id: "f1", mode: "search", query: "test", minResults: 0 }] },
      { providers: ["firecrawl"] },
      {
        env: { FIRECRAWL_API_KEY: "test_fc" },
        fetchImpl: async () => new Response(JSON.stringify({ success: false, error: "quota exceeded" }), { status: 200 }),
        judgeCase: async () => {
          judgeCalledOnApiError = true;
          return { overall: 90 };
        },
      },
    );
    assert.equal(fc200Err.allPassed, false);
    assert.equal(fc200Err.providers[0].erroredCount, 1);
    assert.equal(fc200Err.providers[0].p50LatencyMs, null);
    assert.equal(judgeCalledOnApiError, false);

    // 9. Incomplete/empty judge response object MUST fail allPassed
    const emptyJudge = await runSearchBenchmark(
      { name: "EmptyJudge", cases: [{ id: "j1", mode: "search", query: "test" }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://a.example", title: "A", snippet: "ok" }] }), { status: 200 }),
        judgeCase: async () => ({}),
      },
    );
    assert.equal(emptyJudge.allPassed, false);
    assert.equal(emptyJudge.totalJudgeFailed, 1);

    // 10. EXA_BASE_URL malformed value with credentials does not leak
    const exaBad = makeIo({
      EXA_API_KEY: "test_exa",
      EXA_BASE_URL: `bad https://u:${fakeCred}@exa.bad`,
    });
    assert.equal(await runCli(["bench", "--providers", "exa", "--json"], exaBad.io), 1);
    assert.equal((exaBad.stdout + exaBad.stderr).includes(fakeCred), false);

    // 11. Dry-run reports judge readiness and effective gateway accurately
    const dryJudge = makeIo({});
    assert.equal(
      await runCli(["bench", "--providers", "exa", "--judge", "openai", "--gateway", "neon", "--dry-run", "--json"], dryJudge.io),
      0,
    );
    const dj = JSON.parse(dryJudge.stdout);
    assert.equal(dj.ready, false);
    assert.equal(dj.judge.gateway, "neon");
    assert.equal(dj.judge.configured, false);
    assert.ok(dj.missingEnvVars.includes("NEON_AI_GATEWAY_URL + NEON_AI_GATEWAY_KEY"));

    // 12. Fragment tokens, camelCase accessToken, percent-encoded secrets, malformed URLs, and embedded snippet URLs are all sanitized
    const encodedKey = ["sec", "plus+slash/eq=99"].join("_");
    let capturedJudgeUrl = "";
    let capturedJudgeSnippet = "";
    const deepSanitize = await runSearchBenchmark(
      {
        name: "DeepSanitize",
        cases: [
          {
            id: "ds1",
            mode: "search",
            query: "test",
            numResults: 3,
            expectedKeywords: ["latency", "neon"],
          },
        ],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: encodedKey },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                { link: "not-a-valid-url://user:badpass@host", title: "Malformed", snippet: "bad" },
                {
                  link: `https://example.com/page?accessToken=camelSecret&x=${encodeURIComponent(encodedKey)}#access_token=fragSecret`,
                  title: "Keep latency < 50 ms",
                  snippet: `See https://bob:snipPass@internal.example/doc?clientSecret=snipTok#id_token=snipFrag and keep latency < 50 ms < unclosed neon`,
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleUrls, sampleSnippets }) => {
          capturedJudgeUrl = sampleUrls.join(" ");
          capturedJudgeSnippet = sampleSnippets.join(" ");
          return { overall: 88, relevance: 88, freshness: 88, actionability: 88, rationale: "clean" };
        },
      },
    );
    assert.equal(deepSanitize.allPassed, true, "literal '<' and unclosed '<' must preserve trailing keywords");
    assert.equal(deepSanitize.providers[0].cases[0].resultCount, 1, "malformed URL must be dropped fail-closed");
    const serialized = JSON.stringify(deepSanitize) + capturedJudgeUrl + capturedJudgeSnippet;
    for (const secretFragment of ["badpass", "camelSecret", "fragSecret", "snipPass", "snipTok", "snipFrag", encodedKey, encodeURIComponent(encodedKey)]) {
      assert.equal(serialized.includes(secretFragment), false, `must not leak ${secretFragment}`);
    }
    assert.ok(capturedJudgeSnippet.includes("latency < 50 ms"));
    assert.ok(capturedJudgeSnippet.includes("neon"));

    // 13. Brave & Serper HTTP-200 unrecognized error envelopes fail cleanly as errored (null latency, judge skipped)
    let calledJudgeOnBadEnvelope = false;
    const badEnvelopes = await runSearchBenchmark(
      { name: "BadEnv", cases: [{ id: "be1", mode: "search", query: "test", minResults: 0 }] },
      { providers: ["brave", "serper"] },
      {
        env: { BRAVE_API_KEY: "test_brv", SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ message: "quota exceeded", statusCode: 429 }), { status: 200 }),
        judgeCase: async () => {
          calledJudgeOnBadEnvelope = true;
          return { overall: 90 };
        },
      },
    );
    assert.equal(badEnvelopes.allPassed, false);
    assert.equal(calledJudgeOnBadEnvelope, false);
    for (const p of badEnvelopes.providers) {
      assert.equal(p.erroredCount, 1, `${p.provider} must mark unrecognized HTTP-200 payload as errored`);
      assert.equal(p.p50LatencyMs, null, `${p.provider} errored latency must be null`);
    }

    // 14. Dry-run catches invalid endpoints (search & judge) and unsupported-only suites without printing "missing ."
    const dirDry = mkdtempSync(join(tmpdir(), "heyalgo-bench-dry-"));
    try {
      const capSuiteFile = join(dirDry, "cap.json");
      writeFileSync(capSuiteFile, JSON.stringify({ name: "CapOnly", cases: [{ id: "s", mode: "snapshot", query: "q", snapshotAsOf: "2026-12-01" }] }));
      const capDry = makeIo({ TAVILY_API_KEY: "test_tav", TAVILY_BASE_URL: "http://evil.example" });
      assert.equal(await runCli(["bench", capSuiteFile, "--providers", "tavily", "--dry-run"], capDry.io), 0);
      assert.match(capDry.stdout, /no supported cases for: tavily/);
      assert.match(capDry.stdout, /only https:\/\/ endpoints are allowed/);
      assert.equal(capDry.stdout.includes("missing ."), false);

      // Invalid NEON_AI_GATEWAY_URL during dry-run must produce ready=false and never leak credentials
      const judgeDry = makeIo({
        EXA_API_KEY: "test_exa",
        NEON_AI_GATEWAY_URL: `http://u:${fakeCred}@insecure.gateway.example`,
        NEON_AI_GATEWAY_KEY: "test_ngk",
      });
      assert.equal(
        await runCli(["bench", "--providers", "exa", "--judge", "neon", "--dry-run", "--json"], judgeDry.io),
        0,
      );
      const jd = JSON.parse(judgeDry.stdout);
      assert.equal(jd.ready, false);
      assert.ok(jd.invalidEndpoints.some((e) => e.includes("NEON_AI_GATEWAY_URL")));
      assert.equal(judgeDry.stdout.includes(fakeCred), false);
    } finally {
      rmSync(dirDry, { recursive: true, force: true });
    }

    // 15. Connection strings, HTML-encoded &amp;access_token=, adjacent Markdown links, generics, ReDoS punctuation, error body cred URLs, and 1:1 snippet alignment
    let alignedUrls = [];
    let alignedSnippets = [];
    const punctRun = `https://example.com/a${"!".repeat(2000)}z`;
    const hardSanitize = await runSearchBenchmark(
      {
        name: "HardSanitize",
        cases: [
          {
            id: "hs1",
            mode: "search",
            query: "test",
            numResults: 3,
            expectedKeywords: ["Promise<Response>", "Streamable"],
          },
        ],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                { link: "https://first.example/empty", title: "First", snippet: "" },
                {
                  link: "https://second.example/doc?page=1&amp;access_token=htmlTok&accesstoken=flatTok&jwt=jwtTok",
                  title: "Promise<Response> docs",
                  snippet: `db postgres://admin:pgSecret@db.internal:5432/prod [a](https://a.example/#frag)Streamable [b](https://u:adjPass@b.example/) ${punctRun}`,
                },
                { link: "https://third.example/empty", title: "Third", snippet: "" },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleUrls, sampleSnippets }) => {
          alignedUrls = sampleUrls;
          alignedSnippets = sampleSnippets;
          return { overall: 90, relevance: 90, freshness: 90, actionability: 90, rationale: "ok" };
        },
      },
    );
    assert.equal(hardSanitize.allPassed, true);
    assert.equal(alignedUrls.length, 3);
    assert.equal(alignedSnippets.length, 3, "sampleSnippets must stay 1:1 aligned with sampleUrls");
    assert.equal(alignedSnippets[0], "");
    assert.ok(alignedSnippets[1].includes("Streamable"));
    assert.equal(alignedSnippets[2], "");
    const hardDump = JSON.stringify(hardSanitize) + alignedUrls.join(" ") + alignedSnippets.join(" ");
    for (const leaked of ["htmlTok", "flatTok", "jwtTok", "pgSecret", "adjPass"]) {
      assert.equal(hardDump.includes(leaked), false, `must not leak ${leaked}`);
    }

    // 16. Provider HTTP error body containing connection strings or credential URLs is sanitized
    const errLeak = await runSearchBenchmark(
      { name: "ErrLeak", cases: [{ id: "el", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "test_tav" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ error: { detail: "Upstream failed on postgres://ops:dbLeak99@10.0.0.1/app and https://me:urlLeak88@proxy.internal?token=tokLeak77" } }),
            { status: 502 },
          ),
      },
    );
    const errDump = JSON.stringify(errLeak);
    for (const leaked of ["dbLeak99", "urlLeak88", "tokLeak77"]) {
      assert.equal(errDump.includes(leaked), false, `error body must not leak ${leaked}`);
    }

    // 17. Suite validation rejects impossible minResults > numResults and expectedDecisions outside decide mode
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "imp", mode: "search", query: "a", numResults: 2, minResults: 3 }] }),
      /minResults \(3\) cannot exceed numResults \(2\)/,
    );
    assert.throws(
      () => validateBenchSuite({ cases: [{ id: "imp2", mode: "search", query: "a", expectedDecisions: { is_b2b: { minNoul: 0.7 } } }] }),
      /only supported when mode is "decide"/,
    );

    // 18. IPv6 URLs, parens in passwords, compound >16-char DSN schemes, _https://_, and unparseable credential URIs
    let advJudgeSnippets = [];
    const advUriReport = await runSearchBenchmark(
      { name: "AdvUri", cases: [{ id: "u1", mode: "search", query: "test", numResults: 2 }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                {
                  link: "https://[::1]/document?access_token=ipv6ResultSecret&ok=1",
                  title: "IPv6 Doc",
                  snippet:
                    "See https://[::1]/document?access_token=ipv6SnipSecret and postgres://user:p(a)ssSecret@db.example/prod and postgresql+psycopg2://ops:pg2Secret@db.example/app and _https://u:italicsSecret@host/_ and postgres://user:badHostSecret@bad[host/db",
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleSnippets }) => {
          advJudgeSnippets = sampleSnippets;
          return { overall: 88, relevance: 88, freshness: 88, actionability: 88, rationale: "ok" };
        },
      },
    );
    assert.equal(advUriReport.allPassed, true);
    const advDump = JSON.stringify(advUriReport) + advJudgeSnippets.join(" ");
    for (const leaked of [
      "ipv6ResultSecret",
      "ipv6SnipSecret",
      "p(a)ssSecret",
      "pg2Secret",
      "italicsSecret",
      "badHostSecret",
    ]) {
      assert.equal(advDump.includes(leaked), false, `must not leak ${leaked}`);
    }
    assert.ok(advJudgeSnippets[0].includes("https://[::1]/document?access_token=REDACTED"));

    // 19. Structured error payloads, escaped JSON slashes, HTTP-200 error envelopes, and judge errors never leak unrelated tokens
    const non2xxStructured = await runSearchBenchmark(
      { name: "StructErr", cases: [{ id: "se1", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "test_tav" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              message: "upstream failure Authorization: Bearer unrelatedBearer1",
              access_token: "privAccessTok2",
              api_key: "privApiKey3",
            }),
            { status: 500 },
          ),
      },
    );
    const escapedJsonErr = await runSearchBenchmark(
      { name: "EscErr", cases: [{ id: "ee1", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "test_tav" },
        fetchImpl: async () =>
          new Response(
            '{"errors":[{"detail":"failed at https:\\/\\/u:escPass4@api.example\\/v1"}],"access_token":"privTok5"}',
            { status: 502 },
          ),
      },
    );
    const http200EnvErr = await runSearchBenchmark(
      { name: "Env200", cases: [{ id: "e200", mode: "search", query: "test" }] },
      { providers: ["firecrawl"] },
      {
        env: { FIRECRAWL_API_KEY: "test_fc" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              success: false,
              error: {
                code: "RATE_LIMIT",
                message: "Quota hit Bearer envBearer6",
                access_token: "envSecret7",
              },
            }),
            { status: 200 },
          ),
      },
    );
    const judgeBearerErr = await runSearchBenchmark(
      { name: "JudgeBearer", cases: [{ id: "jb1", mode: "search", query: "test" }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://example.com", title: "Ok", snippet: "ok" }] }), {
            status: 200,
          }),
        judgeCase: async () => {
          throw new Error("Judge HTTP 401 Authorization: Bearer judgeBearer8 https://[::1]/j?access_token=judgeTok9");
        },
      },
    );
    const allErrDump =
      JSON.stringify(non2xxStructured) +
      JSON.stringify(escapedJsonErr) +
      JSON.stringify(http200EnvErr) +
      JSON.stringify(judgeBearerErr);
    for (const leaked of [
      "unrelatedBearer1",
      "privAccessTok2",
      "privApiKey3",
      "escPass4",
      "privTok5",
      "envBearer6",
      "envSecret7",
      "judgeBearer8",
      "judgeTok9",
    ]) {
      assert.equal(allErrDump.includes(leaked), false, `error output must not leak ${leaked}`);
    }
    assert.ok(non2xxStructured.providers[0].cases[0].failures[0].includes("upstream failure"));
    assert.ok(http200EnvErr.providers[0].cases[0].failures[0].includes("RATE_LIMIT"));

    // 20. Bounded O(n) query sanitization: many sensitive params & oversized URLs finish quickly with zero leaks
    const manyParams = Array.from({ length: 180 }, (_, idx) => `api_key_${idx}=secVal${idx}`).join("&");
    const hugeParams = Array.from({ length: 15_000 }, (_, idx) => `token_${idx}=hugeVal${idx}`).join("&");
    const perfStart = Date.now();
    const perfReport = await runSearchBenchmark(
      { name: "UrlPerf", cases: [{ id: "up1", mode: "search", query: "test", numResults: 2 }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                { link: `https://example.com/a?${manyParams}`, title: "Many", snippet: "ok" },
                { link: `https://example.com/b?${hugeParams}`, title: "Huge", snippet: "ok" },
              ],
            }),
            { status: 200 },
          ),
      },
    );
    const perfElapsedMs = Date.now() - perfStart;
    assert.ok(perfElapsedMs < 500, `URL sanitization took too long: ${perfElapsedMs}ms`);
    const perfDump = JSON.stringify(perfReport);
    assert.equal(perfDump.includes("secVal0"), false);
    assert.equal(perfDump.includes("hugeVal0"), false);

    // 21. Live-run --judge openai scrubs malformed credential-bearing OPENAI_BASE_URL (parity with --dry-run)
    const liveJudgeBadSecret = ["live", "judge", "cred", "54321"].join("_");
    const capLiveJudgeBad = makeIo({
      EXA_API_KEY: "test_exa",
      OPENAI_API_KEY: "test_oai",
      OPENAI_BASE_URL: `http://user:${liveJudgeBadSecret}@evil.example/v1`,
    });
    assert.equal(await runCli(["bench", "--providers", "exa", "--judge", "openai"], capLiveJudgeBad.io), 1);
    assert.equal((capLiveJudgeBad.stdout + capLiveJudgeBad.stderr).includes(liveJudgeBadSecret), false);

    // 22. Partial capability-only judge failure reports PARTIAL (1/2 cap), and Markdown Reproduce matches run config
    let capJudgeCall = 0;
    const capPartialReport = await runSearchBenchmark(
      {
        name: "CapPartial",
        cases: [
          { id: "snap1", mode: "snapshot", query: "mcp", snapshotAsOf: "2026-01-01" },
          { id: "snap2", mode: "snapshot", query: "openai", snapshotAsOf: "2026-01-01" },
        ],
      },
      { providers: ["exa"] },
      {
        env: { EXA_API_KEY: "test_exa" },
        fetchImpl: async () =>
          new Response(JSON.stringify({ results: [{ url: "https://example.com", title: "Ok", highlights: ["ok"] }] }), {
            status: 200,
          }),
        judgeCase: async () => {
          capJudgeCall++;
          if (capJudgeCall === 1) {
            return { overall: 92, relevance: 92, freshness: 92, actionability: 92, rationale: "ok" };
          }
          throw new Error("judge timeout");
        },
      },
    );
    capPartialReport.judge = { provider: "openai", api: "responses", model: "gpt-4.1-mini" };
    capPartialReport.repro = { customSuite: true };
    const partialMd = renderBenchMarkdown(capPartialReport);
    const partialHtml = renderBenchHtml(capPartialReport);
    assert.ok(partialMd.includes("**PARTIAL** (1/2 cap)"), `expected PARTIAL (1/2 cap) in MD:\n${partialMd}`);
    assert.ok(partialHtml.includes("PARTIAL (1/2 cap)"));
    assert.ok(partialMd.includes("--providers exa --judge openai --api responses --model gpt-4.1-mini"));
    assert.ok(partialMd.includes("'./your-suite.json'"));

    // 23. Apostrophes in URI passwords, excerpt generic/KV/prefixed/quoted/dangling-param redaction, URLSearchParams punctuation key, and judge response sanitization
    const punctSecret = "sec~key!99(a)";
    let capturedSnippets23 = [];
    const r23 = await runSearchBenchmark(
      { name: "ExcerptsAndJudgeSanitize", cases: [{ id: "ej1", mode: "search", query: "test", numResults: 2 }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: punctSecret },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                {
                  link: `https://example.com/p?note=${encodeURIComponent(punctSecret)}&ok=1`,
                  title: "Doc",
                  snippet:
                    "db postgres://user:pa'ssWord9@db.example/prod and Authorization: Bearer excerptBearer99 provider_api_key=prefixedSec1 \"x-api-key\":\"quotedHdr2\" https://x.example/?filter=a|b&access_token=pipeTok3 )&key=parenTok4",
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleSnippets }) => {
          capturedSnippets23 = sampleSnippets;
          return {
            provider: "openai",
            api: "responses",
            model: "gpt-4.1-mini",
            overall: 91,
            relevance: 92,
            freshness: 90,
            actionability: 91,
            rationale:
              "Good results, echoed postgres://ops:judgeRatPass@db.internal/app and Authorization: Bearer judgeRatBearer",
            leakedExtraField: "mustNotPersistExtraSecret",
          };
        },
      },
    );
    const dump23 = JSON.stringify(r23) + capturedSnippets23.join(" ");
    for (const leaked of [
      punctSecret,
      "sec%7Ekey%2199",
      "pa'ssWord9",
      "excerptBearer99",
      "prefixedSec1",
      "quotedHdr2",
      "pipeTok3",
      "parenTok4",
      "judgeRatPass",
      "judgeRatBearer",
      "mustNotPersistExtraSecret",
      "leakedExtraField",
    ]) {
      assert.equal(dump23.includes(leaked), false, `must not leak ${leaked}`);
    }
    assert.equal(r23.providers[0].cases[0].judge.overall, 91);

    // 24. Ordinary diagnostic prose ("Invalid token provided", "Basic plan does not include search") is preserved while apostrophe passwords in error bodies are scrubbed
    const proseErr = await runSearchBenchmark(
      { name: "ProseErr", cases: [{ id: "pe1", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "test_tav" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              message:
                "Invalid token provided. Basic plan does not include search. Failed on postgres://u:errApo'strophe@db.example/app",
            }),
            { status: 403 },
          ),
      },
    );
    const proseMsg = proseErr.providers[0].cases[0].failures[0];
    assert.ok(proseMsg.includes("Invalid token provided"), `preserved prose got: ${proseMsg}`);
    assert.ok(proseMsg.includes("Basic plan does not include search"), `preserved prose got: ${proseMsg}`);
    assert.equal(proseMsg.includes("errApo'strophe"), false);

    // 25. Mixed provider-error + graded core run keeps coreJudgeExpected consistent with judgeExpectedCount
    let mixCalls = 0;
    const mixReport = await runSearchBenchmark(
      {
        name: "MixJudge",
        cases: [
          { id: "m1", mode: "search", query: "first" },
          { id: "m2", mode: "search", query: "second" },
        ],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () => {
          mixCalls++;
          if (mixCalls === 1) return new Response("upstream timeout", { status: 504 });
          return new Response(
            JSON.stringify({ organic: [{ link: "https://example.com", title: "Ok", snippet: "ok" }] }),
            { status: 200 },
          );
        },
        judgeCase: async () => ({ overall: 87, relevance: 87, freshness: 87, actionability: 87, rationale: "ok" }),
      },
    );
    assert.equal(mixReport.providers[0].coreJudgeGraded, 1);
    assert.equal(mixReport.providers[0].coreJudgeExpected, 1);
    assert.equal(mixReport.providers[0].judgeExpectedCount, 1);
    assert.equal(mixReport.providers[0].coreJudgeFailedCount, 0);

    // 26. Apostrophe+comma/semicolon in URI userinfo, nested percent-encoded credential URLs, HTML-cloaked bearer tokens, "Bearer authentication" prose preservation, and sanitized decision failure interpolation
    let judgeUrl26 = "";
    let judgeSnip26 = "";
    const r26 = await runSearchBenchmark(
      {
        name: "NestedAndDecisions",
        cases: [
          {
            id: "nd1",
            mode: "search",
            query: "auth",
            numResults: 2,
            expectedKeywords: ["authentication"],
          },
          {
            id: "nd2",
            mode: "decide",
            query: "stripe.com",
            expectedDecisions: {
              operating_status: { choice: "operating" },
              is_b2b: { minNoul: 0.7 },
            },
          },
          {
            id: "nd3",
            mode: "decide",
            query: "custom.example",
            decisions: {
              questions: {
                status: {
                  type: "choice",
                  instructions: "Determine status",
                  criteria: {
                    ok: "ok",
                    other: "bad",
                  },
                },
              },
            },
            expectedDecisions: {
              status: { choice: "ok" },
            },
          },
        ],
      },
      { providers: ["exa"] },
      {
        env: { EXA_API_KEY: "test_exa_key_26" },
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (body.decisions && String(body.query || "").includes("custom.example")) {
            return new Response(
              JSON.stringify({
                results: [{ url: "https://custom.example", title: "Custom", highlights: ["Custom"] }],
                decisions: {
                  answers: {
                    status: {
                      type: "choice",
                      choice: "postgres://u:decChoiceLeak@db.example/app",
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (body.decisions) {
            return new Response(
              JSON.stringify({
                results: [{ url: "https://stripe.com", title: "Stripe", highlights: ["Stripe"] }],
                decisions: {
                  answers: {
                    operating_status: {
                      type: "choice",
                      choice: "bad postgres://u:decLeak1@db.example/app test_exa_key_26",
                    },
                    is_b2b: {
                      type: "noul",
                      noul: "not_a_num_decLeak2",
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
                  url: "https://example.org/redirect?next=https%3A%2F%2Falice%3AnestedPrivPass%40internal.example%2F",
                  title: "Auth Guide",
                  highlights: [
                    "Supports Bearer authentication with Bearer <b>tagCloaked99</b> and postgresql://user:abc';semiSecret@db.example/db and postgresql://user:xyz',commaSecret@db.example/db",
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        },
        judgeCase: async ({ sampleUrls, sampleSnippets }) => {
          if (!judgeUrl26) {
            judgeUrl26 = sampleUrls[0] || "";
            judgeSnip26 = sampleSnippets[0] || "";
          }
          return { overall: 89, relevance: 89, freshness: 89, actionability: 89, rationale: "ok" };
        },
      },
    );
    const errApoSep = await runSearchBenchmark(
      { name: "ErrApoSep", cases: [{ id: "eas1", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "test_tav" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              message: "Failed on postgresql://user:abc';errSemiSecret@db.example/db and postgresql://user:xyz',errCommaSecret@db.example/db",
            }),
            { status: 500 },
          ),
      },
    );
    assert.equal(r26.providers[0].cases[0].passed, true, "Bearer authentication keyword must still pass");
    assert.ok(judgeSnip26.includes("Bearer authentication"), `got snippet: ${judgeSnip26}`);
    const dump26 =
      JSON.stringify(r26) +
      JSON.stringify(errApoSep) +
      decodeURIComponent(judgeUrl26) +
      judgeUrl26 +
      judgeSnip26;
    for (const leaked of [
      "nestedPrivPass",
      "tagCloaked99",
      "semiSecret",
      "commaSecret",
      "errSemiSecret",
      "errCommaSecret",
      "decLeak1",
      "decLeak2",
      "decChoiceLeak",
      "test_exa_key_26",
    ]) {
      assert.equal(dump26.includes(leaked), false, `must not leak ${leaked}`);
    }
    assert.equal(r26.providers[0].cases[1].passed, false);
    assert.equal(r26.providers[0].cases[2].passed, false);
    assert.ok(r26.providers[0].cases[2].failures[0].includes("postgres://[REDACTED]@db.example/app"));

    // 27. URL path token & nested-URI scrubbing, scheme-relative nested URLs, base URL query/fragment rejection, and in-memory keyword matching on scrubbed prose
    let judgeUrls27 = [];
    let judgeSnips27 = [];
    const r27 = await runSearchBenchmark(
      {
        name: "PathRelAndProseKw",
        cases: [
          {
            id: "prk1",
            mode: "search",
            query: "postgres auth",
            numResults: 3,
            expectedKeywords: ["scram-sha-256"],
          },
        ],
      },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                {
                  link: "https://example.org/download/sk-pathTokenSecret123456",
                  title: "Path Token",
                  snippet: "Postgres config uses password: scram-sha-256 in pg_hba.conf",
                },
                {
                  link: "https://example.org/redirect?next=%2F%2Falice%3AschemeRelPass%40internal.example%2F",
                  title: "Scheme Relative",
                  snippet: "redirect",
                },
                {
                  link: "https://example.org/proxy/https%3A%2F%2Fbob%3ApathNestedPass%40db.internal%2F",
                  title: "Nested Path URI",
                  snippet: "proxy",
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleUrls, sampleSnippets }) => {
          judgeUrls27 = sampleUrls;
          judgeSnips27 = sampleSnippets;
          return { overall: 90, relevance: 90, freshness: 90, actionability: 90, rationale: "ok" };
        },
      },
    );
    assert.equal(r27.allPassed, true, "keyword scram-sha-256 must pass even when scrubbed from judge snippets");
    assert.equal(judgeSnips27[0].includes("scram-sha-256"), false, "judge snippet must remain scrubbed");
    const dump27 =
      JSON.stringify(r27) +
      judgeUrls27.map((u) => {
        try {
          return `${u} ${decodeURIComponent(u)}`;
        } catch {
          return u;
        }
      }).join(" ") +
      judgeSnips27.join(" ");
    for (const leaked of ["sk-pathTokenSecret123456", "schemeRelPass", "pathNestedPass"]) {
      assert.equal(dump27.includes(leaked), false, `must not leak ${leaked}`);
    }

    // Base URLs with query strings or fragments are rejected in BOTH --dry-run and live runs before any fetch
    let fetchedBadBase = false;
    const dryBadFrag = makeIo({
      BRAVE_API_KEY: "test_brv",
      BRAVE_BASE_URL: "https://proxy.example/api#section",
    });
    assert.equal(await runCli(["bench", "--providers", "brave", "--dry-run", "--json"], dryBadFrag.io), 0);
    const dryBadFragJson = JSON.parse(dryBadFrag.stdout);
    assert.equal(dryBadFragJson.ready, false);
    assert.ok(dryBadFragJson.invalidEndpoints.some((e) => e.includes("query strings and fragments")));

    const liveBadQuery = makeIo(
      { TAVILY_API_KEY: "test_tav", TAVILY_BASE_URL: "https://proxy.example/api?foo=1" },
      async () => {
        fetchedBadBase = true;
        return new Response("{}", { status: 200 });
      },
    );
    assert.equal(await runCli(["bench", "--providers", "tavily"], liveBadQuery.io), 1);
    assert.equal(fetchedBadBase, false, "must reject query-bearing base URL before fetching");

    // 28. Query parameter name scrubbing, scheme-relative credentials in excerpts/errors/judge rationale, empty `?`/`#` base URLs, ordinary slugs (`fc-barcelona`, `sk-learn-tutorial`), non-empty path `//user:pass@`, and opaque `jdbc:`/`view-source:` URIs
    let judgeUrls28 = [];
    let judgeSnips28 = [];
    const r28 = await runSearchBenchmark(
      { name: "Round5Hardening", cases: [{ id: "r5", mode: "search", query: "test", numResults: 5 }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                {
                  link: "https://example.org/download?sk-queryKeySecret123456=1&https%3A%2F%2Falice%3AqKeyPass%40host.internal=2",
                  title: "Query Key",
                  snippet: "Mirror: //alice:excerptRelPass@internal.example/docs and //TODO comment",
                },
                {
                  link: "https://example.org/fc-barcelona/sk-learn-tutorial",
                  title: "Normal Slugs",
                  snippet: "Football club fc-barcelona and sk-learn-tutorial guide",
                },
                {
                  link: "https://example.org/redirect//alice:pathSegRelPass@internal.example/doc",
                  title: "Path Double Slash",
                  snippet: "redirect",
                },
                {
                  link: "https://example.org/?dsn=jdbc:postgresql://alice:jdbcSecretPass@db.example/app&src=view-source:https://bob:viewSrcPass@site.example/",
                  title: "Opaque Nested",
                  snippet: "opaque",
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleUrls, sampleSnippets }) => {
          judgeUrls28 = sampleUrls;
          judgeSnips28 = sampleSnippets;
          return {
            overall: 90,
            relevance: 90,
            freshness: 90,
            actionability: 90,
            rationale: "Mirror //bob:judgeRelPass@internal.example/ok looks good",
          };
        },
      },
    );
    const errRel28 = await runSearchBenchmark(
      { name: "ErrRel28", cases: [{ id: "er28", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: "test_tav" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ message: "Upstream //alice:errRelPass@internal.example/fail failed" }),
            { status: 502 },
          ),
      },
    );
    assert.ok(judgeUrls28.includes("https://example.org/fc-barcelona/sk-learn-tutorial"), `slugs must survive: ${judgeUrls28.join(", ")}`);
    assert.ok(judgeSnips28[0].includes("//TODO"), `harmless //TODO must survive: ${judgeSnips28[0]}`);
    const dump28 =
      JSON.stringify(r28) +
      JSON.stringify(errRel28) +
      judgeUrls28.map((u) => {
        try {
          return `${u} ${decodeURIComponent(u)}`;
        } catch {
          return u;
        }
      }).join(" ") +
      judgeSnips28.join(" ");
    for (const leaked of [
      "sk-queryKeySecret123456",
      "qKeyPass",
      "excerptRelPass",
      "pathSegRelPass",
      "jdbcSecretPass",
      "viewSrcPass",
      "judgeRelPass",
      "errRelPass",
    ]) {
      assert.equal(dump28.includes(leaked), false, `must not leak ${leaked}`);
    }

    // Empty trailing `#` and `?` on provider AND judge base URLs are rejected in both --dry-run and live runs
    const dryEmptyHash = makeIo({
      TAVILY_API_KEY: "test_tav",
      TAVILY_BASE_URL: "https://api.tavily.com#",
    });
    assert.equal(await runCli(["bench", "--providers", "tavily", "--dry-run", "--json"], dryEmptyHash.io), 0);
    assert.equal(JSON.parse(dryEmptyHash.stdout).ready, false);

    const dryEmptyQueryJudge = makeIo({
      EXA_API_KEY: "test_exa",
      OPENAI_API_KEY: "test_oai",
      OPENAI_BASE_URL: "https://api.openai.com/v1?",
    });
    assert.equal(
      await runCli(["bench", "--providers", "exa", "--judge", "openai", "--dry-run", "--json"], dryEmptyQueryJudge.io),
      0,
    );
    assert.equal(JSON.parse(dryEmptyQueryJudge.stdout).ready, false);

    let fetchedEmptyDelim = false;
    const liveEmptyHash = makeIo(
      { TAVILY_API_KEY: "test_tav", TAVILY_BASE_URL: "https://api.tavily.com#" },
      async () => {
        fetchedEmptyDelim = true;
        return new Response("{}", { status: 200 });
      },
    );
    assert.equal(await runCli(["bench", "--providers", "tavily"], liveEmptyHash.io), 1);
    assert.equal(fetchedEmptyDelim, false);

    // 29. Inline HTML tags (incl. <wbr> and long <mark>) splitting URI passwords and configured keys across excerpts, provider errors, judge failures, and judge rationales; backtick/pipe-delimited scheme-relative creds; WeakMap isolation; --gateway normalization; malformed suite JSON non-leakage; and guarded partial provider cases
    const splitSample = ["demo", "split", "val", "9988"].join("_");
    let judgeSnips29 = [];
    const r29 = await runSearchBenchmark(
      { name: "InlineTagAndDelim", cases: [{ id: "itd1", mode: "search", query: "test", numResults: 2 }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: splitSample },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [
                {
                  link: "https://example.org/doc",
                  title: "Highlighted Creds",
                  snippet:
                    `Link https://alice:<b>hlPassSecret</b>@internal.example/docs wbr https://alice:<wbr>wbrPassSecret@internal.example/a key demo_split<wbr>_val_9988 longtag https://alice:<mark class="${"x".repeat(120)}">longTagPass</mark>@internal.example/b backtick \`//bob:btRelPass@internal.example/a\` pipe |//carol:pipeRelPass@internal.example/b| and password: scram-sha-256`,
                },
              ],
            }),
            { status: 200 },
          ),
        judgeCase: async ({ sampleSnippets }) => {
          judgeSnips29 = sampleSnippets;
          return {
            overall: 90,
            relevance: 90,
            freshness: 90,
            actionability: 90,
            rationale: "Echoed https://alice:<b>ratHlPass</b>@internal.example/r and demo_<b>split_val</b>_9988",
          };
        },
      },
    );
    const errHl29 = await runSearchBenchmark(
      { name: "ErrHl29", cases: [{ id: "eh29", mode: "search", query: "test" }] },
      { providers: ["tavily"] },
      {
        env: { TAVILY_API_KEY: splitSample },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              message: "Upstream https://alice:<b>errHlPass</b>@internal.example/e key demo_<b>split</b>_val_9988",
            }),
            { status: 502 },
          ),
      },
    );
    const judgeErrHl29 = await runSearchBenchmark(
      { name: "JudgeErrHl29", cases: [{ id: "jeh29", mode: "search", query: "test" }] },
      { providers: ["serper"] },
      {
        env: { SERPER_API_KEY: splitSample },
        fetchImpl: async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://example.org", title: "T", snippet: "ok" }] }), {
            status: 200,
          }),
        judgeCase: async () => {
          throw new Error("Judge failed on https://alice:<wbr>jErrHlPass@internal.example/j and demo_<b>split_val</b>_9988");
        },
      },
    );
    const dump29 =
      JSON.stringify(r29) + JSON.stringify(errHl29) + JSON.stringify(judgeErrHl29) + judgeSnips29.join(" ");
    for (const leaked of [
      "hlPassSecret",
      "wbrPassSecret",
      "longTagPass",
      "ratHlPass",
      "errHlPass",
      "jErrHlPass",
      splitSample,
      "btRelPass",
      "pipeRelPass",
    ]) {
      assert.equal(dump29.includes(leaked), false, `must not leak ${leaked}`);
    }

    // Malformed suite file MUST NOT echo raw file contents (e.g. sentinel secret) in CLI error output
    const dirBadSuite = mkdtempSync(join(tmpdir(), "heyalgo-bench-badjson-"));
    try {
      const sentinel = ["malformed", "suite", "sentinel", "7744"].join("_");
      const badFile = join(dirBadSuite, "bad-suite.json");
      writeFileSync(badFile, `NOT_JSON_${sentinel}=top_secret_value\n`);
      const badCap = makeIo({ EXA_API_KEY: "test_exa" });
      assert.equal(await runCli(["bench", badFile], badCap.io), 1);
      assert.equal((badCap.stdout + badCap.stderr).includes(sentinel), false, "malformed suite must not echo file text");
      assert.ok(badCap.stderr.includes("Invalid benchmark suite JSON"));
    } finally {
      rmSync(dirBadSuite, { recursive: true, force: true });
    }

    // runProviderQuery entries must NOT expose pre-scrub raw text via Object.getOwnPropertySymbols, spread, or util.inspect
    const { runProviderQuery } = await import("../src/bench.mjs");
    const { inspect } = await import("node:util");
    const pq = await runProviderQuery(
      "serper",
      { id: "pq1", mode: "search", query: "test" },
      {
        env: { SERPER_API_KEY: "test_srp" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              organic: [{ link: "https://example.org", title: "T", snippet: "password: rawWeakMapSecret" }],
            }),
            { status: 200 },
          ),
      },
    );
    const firstItem = pq.results[0];
    assert.equal(Object.getOwnPropertySymbols(firstItem).length, 0);
    const spreadAndInspect = JSON.stringify({ ...firstItem }) + inspect(firstItem, { showHidden: true });
    assert.equal(spreadAndInspect.includes("rawWeakMapSecret"), false);

    // --gateway casing/whitespace normalization matches --judge
    const gwDry = makeIo({ EXA_API_KEY: "test_exa", OPENAI_API_KEY: "test_oai" });
    assert.equal(
      await runCli(["bench", "--providers", "exa", "--judge", "openai", "--gateway", " OpenAI ", "--dry-run", "--json"], gwDry.io),
      0,
    );
    assert.equal(JSON.parse(gwDry.stdout).judge.gateway, "openai");

    // renderBenchMarkdown & renderBenchHtml guard missing p.cases on subsequent providers
    const partialProvidersReport = {
      suite: "PartialCases",
      providers: [
        { provider: "exa", label: "Exa", coreTotal: 1, corePassed: 1, corePassRate: 1, cases: [{ id: "c1", mode: "search", passed: true, status: "pass", latencyMs: 100, resultCount: 1 }] },
        { provider: "serper", label: "Serper", coreTotal: 0, corePassed: 0, corePassRate: null },
      ],
    };
    assert.ok(renderBenchMarkdown(partialProvidersReport).includes("unsupported"));
    assert.ok(renderBenchHtml(partialProvidersReport).includes("unsupported"));

    // 30. Custom suite metadata, queries (--list), and assertion failure strings scrub credentials; empty-message exception still marks errored even with minResults=0; malformed suite JSON does not trigger Sentry reporting
    const dirMeta = mkdtempSync(join(tmpdir(), "heyalgo-bench-meta-"));
    try {
      const cfgKey = ["cfg", "suite", "tok", "6123"].join("_");
      const metaSuite = {
        name: `Suite https://u:namePass@internal.example/a ${cfgKey}`,
        description: "Desc postgres://u:descPass@db.internal/app",
        cases: [
          {
            id: "case-https://u:idPass@internal.example/b",
            category: "cat-https://u:catPass@internal.example/c",
            mode: "search",
            query: "Find technical docs",
            expectedDomains: ["missing.example"],
            expectedKeywords: ["unmatched-expected-keyword"],
          },
        ],
      };
      const metaFile = join(dirMeta, "meta.json");
      writeFileSync(metaFile, JSON.stringify(metaSuite));

      // --list and --dry-run scrub suite metadata & queries
      const listCap = makeIo({ SERPER_API_KEY: cfgKey });
      assert.equal(await runCli(["bench", metaFile, "--list", "--json"], listCap.io), 0);
      const dryMetaCap = makeIo({ SERPER_API_KEY: cfgKey });
      assert.equal(await runCli(["bench", metaFile, "--providers", "serper", "--dry-run", "--json"], dryMetaCap.io), 0);

      // live run + Markdown + HTML scrub suite metadata, case id/category, and failed assertion messages
      const metaRun = await runSearchBenchmark(
        metaSuite,
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: cfgKey },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ organic: [{ link: "https://other.example", title: "Other", snippet: "other" }] }),
              { status: 200 },
            ),
        },
      );
      const metaDump =
        listCap.stdout +
        dryMetaCap.stdout +
        JSON.stringify(metaRun) +
        renderBenchMarkdown(metaRun) +
        renderBenchHtml(metaRun);
      for (const leaked of ["namePass", "descPass", "idPass", "catPass", cfgKey]) {
        assert.equal(metaDump.includes(leaked), false, `suite output must not leak ${leaked}`);
      }

      // Empty-message exception with minResults: 0 MUST still be treated as errored and skip judge
      let judgeCalledOnEmptyErr = false;
      const emptyErrReport = await runSearchBenchmark(
        { name: "EmptyErr", cases: [{ id: "ee0", mode: "search", query: "test", minResults: 0 }] },
        { providers: ["tavily"] },
        {
          env: { TAVILY_API_KEY: "test_tav" },
          fetchImpl: async () => {
            throw new Error("");
          },
          judgeCase: async () => {
            judgeCalledOnEmptyErr = true;
            return { overall: 100 };
          },
        },
      );
      assert.equal(emptyErrReport.allPassed, false);
      assert.equal(emptyErrReport.providers[0].cases[0].errored, true);
      assert.equal(emptyErrReport.providers[0].cases[0].latencyMs, null);
      assert.equal(emptyErrReport.providers[0].cases[0].failures[0], "Tavily request failed.");
      assert.equal(judgeCalledOnEmptyErr, false);

      // Malformed suite JSON classified as user-input error (no Sentry report sent even when HEYALGO_SENTRY_DSN is set)
      let sentryCalls = 0;
      const badJsonPath = join(dirMeta, "broken.json");
      writeFileSync(badJsonPath, "{broken");
      const sentryCap = makeIo(
        { EXA_API_KEY: "test_exa", HEYALGO_SENTRY_DSN: "https://public@o1.ingest.sentry.io/1" },
        async () => {
          sentryCalls++;
          return new Response("{}", { status: 200 });
        },
      );
      assert.equal(await runCli(["bench", badJsonPath], sentryCap.io), 1);
      assert.equal(sentryCalls, 0, "malformed suite JSON must not trigger Sentry error reporting");

      // 31. Suite validation errors redact secrets/URLs in case IDs, modes, and decision keys; --model rejects credentials/configured secrets across dry-run & live; partial core coverage after provider error annotates graded/coreTotal
      const valSecret = ["val", "suite", "tok", "8181"].join("_");
      const badIdSuite = join(dirMeta, "bad-id.json");
      writeFileSync(
        badIdSuite,
        JSON.stringify({
          cases: [{ id: `https://u:valIdPass@internal.example/${valSecret}`, mode: "search" }],
        }),
      );
      const badIdCap = makeIo({ EXA_API_KEY: valSecret });
      assert.equal(await runCli(["bench", badIdSuite, "--list"], badIdCap.io), 1);
      assert.equal((badIdCap.stdout + badIdCap.stderr).includes("valIdPass"), false);
      assert.equal((badIdCap.stdout + badIdCap.stderr).includes(valSecret), false);

      const badModeSuite = join(dirMeta, "bad-mode.json");
      writeFileSync(
        badModeSuite,
        JSON.stringify({
          cases: [{ id: "ok", mode: `https://u:valModePass@internal.example/${valSecret}`, query: "test" }],
        }),
      );
      const badModeCap = makeIo({ EXA_API_KEY: valSecret });
      assert.equal(await runCli(["bench", badModeSuite, "--dry-run"], badModeCap.io), 1);
      assert.equal((badModeCap.stdout + badModeCap.stderr).includes("valModePass"), false);
      assert.equal((badModeCap.stdout + badModeCap.stderr).includes(valSecret), false);

      const badDecKeySuite = join(dirMeta, "bad-dec-key.json");
      writeFileSync(
        badDecKeySuite,
        JSON.stringify({
          cases: [
            {
              id: "ok",
              mode: "decide",
              query: "test",
              expectedDecisions: {
                [`https://u:valDecPass@internal.example/${valSecret}`]: { badRuleKey: 1 },
              },
            },
          ],
        }),
      );
      const badDecCap = makeIo({ EXA_API_KEY: valSecret });
      assert.equal(await runCli(["bench", badDecKeySuite, "--dry-run"], badDecCap.io), 1);
      assert.equal((badDecCap.stdout + badDecCap.stderr).includes("valDecPass"), false);
      assert.equal((badDecCap.stdout + badDecCap.stderr).includes(valSecret), false);

      // --model with configured secret or credential URL is rejected without echoing in --dry-run or live runs
      const modelDryCap = makeIo({ EXA_API_KEY: "test_exa", OPENAI_API_KEY: valSecret });
      assert.equal(
        await runCli(["bench", "--providers", "exa", "--judge", "openai", "--model", valSecret, "--dry-run"], modelDryCap.io),
        1,
      );
      assert.equal((modelDryCap.stdout + modelDryCap.stderr).includes(valSecret), false);

      const modelUrlCap = makeIo({ EXA_API_KEY: "test_exa", OPENAI_API_KEY: "test_oai" });
      assert.equal(
        await runCli(["bench", "--providers", "exa", "--judge", "openai", "--model", "https://u:modPass@host/m"], modelUrlCap.io),
        1,
      );
      assert.equal((modelUrlCap.stdout + modelUrlCap.stderr).includes("modPass"), false);

      // Partial core coverage after provider error annotates (1/2) in Markdown and HTML judge columns
      assert.ok(renderBenchMarkdown(mixReport).includes("**87/100** (1/2)"));
      assert.ok(renderBenchHtml(mixReport).includes("87/100 (1/2)"));

      // 32. ENOENT missing-suite path scrubs configured keys & embedded URLs; falsy invalid modes fail before any fetch; `< b && kw >` comparison code preserved; identical --markdown/--html rejected; report paths & write errors redacted
      const enoentSecret = ["enoent", "tok", "4242"].join("_");
      const enoentCap = makeIo({ EXA_API_KEY: enoentSecret });
      assert.equal(
        await runCli(["bench", `https://u:enoentPass@host/${enoentSecret}.json`, "--list"], enoentCap.io),
        1,
      );
      assert.equal((enoentCap.stdout + enoentCap.stderr).includes("enoentPass"), false);
      assert.equal((enoentCap.stdout + enoentCap.stderr).includes(enoentSecret), false);

      // Falsy invalid modes ("", null, false, 0) fail validation before ANY fetch
      for (const badMode of ["", null, false, 0]) {
        let badModeFetches = 0;
        await assert.rejects(
          () =>
            runSearchBenchmark(
              { name: "BadMode", cases: [{ id: "bm", mode: badMode, query: "test" }] },
              { providers: ["serper"] },
              {
                env: { SERPER_API_KEY: "test_srp" },
                fetchImpl: async () => {
                  badModeFetches++;
                  return new Response("{}", { status: 200 });
                },
              },
            ),
          /unsupported mode/,
        );
        assert.equal(badModeFetches, 0);
      }

      // Code comparison `if (a < b && streamable > 0)` must NOT be stripped as a `<b>` tag
      const cmpReport = await runSearchBenchmark(
        {
          name: "CodeCmp",
          cases: [{ id: "cmp", mode: "search", query: "streamable", expectedKeywords: ["streamable"] }],
        },
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: "test_srp" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                organic: [{ link: "https://example.org", title: "Code", snippet: "if (a < b && streamable > 0) return;" }],
              }),
              { status: 200 },
            ),
        },
      );
      assert.equal(cmpReport.allPassed, true);

      // Identical --markdown and --html resolved paths are rejected before any fetch
      let samePathFetches = 0;
      const samePath = join(dirMeta, "same-out.md");
      const samePathCap = makeIo(
        { SERPER_API_KEY: "test_srp" },
        async () => {
          samePathFetches++;
          return new Response("{}", { status: 200 });
        },
      );
      assert.equal(
        await runCli(["bench", "--providers", "serper", "--markdown", samePath, "--html", samePath], samePathCap.io),
        1,
      );
      assert.equal(samePathFetches, 0);
      assert.ok(samePathCap.stderr.includes("cannot resolve to the same file"));

      // Configured secret in --markdown output filename is scrubbed from both successful JSON/CLI output and write-error output
      const pathSecret = ["path", "out", "tok", "5151"].join("_");
      const secretMdOut = join(dirMeta, `report-${pathSecret}.md`);
      const okWriteSuite = join(dirMeta, "ok-write.json");
      writeFileSync(okWriteSuite, JSON.stringify({ cases: [{ id: "ow1", mode: "search", query: "ok" }] }));
      const secretWriteCap = makeIo(
        { SERPER_API_KEY: pathSecret },
        async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://example.org", title: "Ok", snippet: "ok" }] }), {
            status: 200,
          }),
      );
      assert.equal(
        await runCli(["bench", okWriteSuite, "--providers", "serper", "--markdown", secretMdOut, "--json"], secretWriteCap.io),
        0,
      );
      assert.equal((secretWriteCap.stdout + secretWriteCap.stderr).includes(pathSecret), false);

      // Failing write error (parent is an existing regular file, so ENOTDIR) also scrubs pathSecret
      const blockerFile = join(dirMeta, `blocker-${pathSecret}`);
      writeFileSync(blockerFile, "x");
      const failWriteCap = makeIo(
        { SERPER_API_KEY: pathSecret },
        async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://example.org", title: "Ok", snippet: "ok" }] }), {
            status: 200,
          }),
      );
      assert.equal(
        await runCli(["bench", okWriteSuite, "--providers", "serper", "--markdown", join(blockerFile, "out.md"), "--json"], failWriteCap.io),
        1,
      );
      assert.equal((failWriteCap.stdout + failWriteCap.stderr).includes(pathSecret), false);

      // 33. Credential-bearing queries, misplaced/conflicting snapshot fields, display-ID collisions (markup & truncation), and URL-only keyword non-match all enforced cleanly
      const querySecret = ["qry", "secret", "tok", "9090"].join("_");
      let secretQueryFetches = 0;
      let secretQueryJudge = 0;
      for (const badQ of [
        `search for ${querySecret}`,
        "find postgres://u:qCredPass@db.internal/prod",
        "check Authorization: Bearer qBearerSecret99",
      ]) {
        await assert.rejects(
          () =>
            runSearchBenchmark(
              { name: "CredQ", cases: [{ id: "cq", mode: "search", query: badQ }] },
              { providers: ["serper"] },
              {
                env: { SERPER_API_KEY: querySecret },
                fetchImpl: async () => {
                  secretQueryFetches++;
                  return new Response("{}", { status: 200 });
                },
                judgeCase: async () => {
                  secretQueryJudge++;
                  return { overall: 90 };
                },
              },
            ),
          (err) => {
            assert.ok(err.message.includes("query appears to contain credentials"));
            assert.equal(err.message.includes(querySecret), false);
            assert.equal(err.message.includes("qCredPass"), false);
            assert.equal(err.message.includes("qBearerSecret99"), false);
            return true;
          },
        );
      }
      assert.equal(secretQueryFetches, 0);
      assert.equal(secretQueryJudge, 0);

      // Misplaced snapshotDaysAgo on default search mode AND conflicting snapshotAsOf+snapshotDaysAgo both fail before any fetch
      let snapMisplacedFetches = 0;
      for (const badSnapCase of [
        { id: "s1", query: "example", snapshotDaysAgo: 21 },
        { id: "s2", mode: "search", query: "example", snapshotAsOf: "2026-01-01" },
        { id: "s3", mode: "snapshot", query: "example", snapshotAsOf: "2026-01-01", snapshotDaysAgo: 7 },
      ]) {
        await assert.rejects(
          () =>
            runSearchBenchmark(
              { name: "BadSnap", cases: [badSnapCase] },
              { providers: ["exa"] },
              {
                env: { EXA_API_KEY: "test_exa" },
                fetchImpl: async () => {
                  snapMisplacedFetches++;
                  return new Response("{}", { status: 200 });
                },
              },
            ),
          /snapshotAsOf/,
        );
      }
      assert.equal(snapMisplacedFetches, 0);

      // Display-ID collisions (markup `docs` vs `<b>docs</b>` and >120-char shared prefix) are rejected during validation
      assert.throws(
        () =>
          validateBenchSuite({
            cases: [
              { id: "docs", mode: "search", query: "a" },
              { id: "<b>docs</b>", mode: "search", query: "b" },
            ],
          }),
        /Duplicate benchmark case id/,
      );
      const longPrefix = "a".repeat(125);
      assert.throws(
        () =>
          validateBenchSuite({
            cases: [
              { id: `${longPrefix}-1`, mode: "search", query: "a" },
              { id: `${longPrefix}-2`, mode: "search", query: "b" },
            ],
          }),
        /Duplicate benchmark case id/,
      );

      // Keyword assertion must NOT pass on result URL alone when title and excerpt lack the keyword
      const urlOnlyKw = await runSearchBenchmark(
        { name: "UrlOnlyKw", cases: [{ id: "uk1", mode: "search", query: "stripe", expectedKeywords: ["stripe"] }] },
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: "test_srp" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ organic: [{ link: "https://stripe.com/docs", title: "Billing API", snippet: "Usage meters" }] }),
              { status: 200 },
            ),
        },
      );
      assert.equal(urlOnlyKw.allPassed, false);
      assert.equal(urlOnlyKw.providers[0].cases[0].keywordMatched, false);

      // 34. Harmless URLs in queries accepted; HeyAlgo/Upstash/Neon opaque integration tokens rejected & redacted; decide-only `domain`/`decisions` rejected outside decide mode; judge receives allowlisted evalCase
      for (const safeUrlQuery of [
        "https://stripe.com",
        "https://stripe.com pricing",
        "https://docs.example.com/page#section",
        "https://example.com/search?q=a%20b&page=2",
      ]) {
        assert.doesNotThrow(() =>
          validateBenchSuite({ cases: [{ id: "ok-url", mode: "search", query: safeUrlQuery }] }),
        );
      }

      // Opaque non-pattern tokens from HEYALGO_SERVER_TOKEN, UPSTASH_REDIS_REST_TOKEN, UPSTASH_VECTOR_REST_TOKEN are rejected preflight & scrubbed
      const opaqueServerTok = ["opaque", "srv", "secret", "val"].join("_");
      const opaqueUpstashTok = ["opaque", "upstash", "tok", "val"].join("_");
      let opaqueFetches = 0;
      await assert.rejects(
        () =>
          runSearchBenchmark(
            { name: "OpaqueTok", cases: [{ id: "ot1", mode: "search", query: `lookup ${opaqueServerTok}` }] },
            { providers: ["serper"] },
            {
              env: {
                SERPER_API_KEY: "test_srp",
                HEYALGO_SERVER_TOKEN: opaqueServerTok,
                UPSTASH_REDIS_REST_TOKEN: opaqueUpstashTok,
              },
              fetchImpl: async () => {
                opaqueFetches++;
                return new Response("{}", { status: 200 });
              },
            },
          ),
        (err) => {
          assert.ok(err.message.includes("query appears to contain credentials"));
          assert.equal(err.message.includes(opaqueServerTok), false);
          return true;
        },
      );
      assert.equal(opaqueFetches, 0);

      // Opaque integration tokens in provider responses are also scrubbed from JSON output
      const opaqueResp = await runSearchBenchmark(
        { name: "OpaqueResp", cases: [{ id: "or1", mode: "search", query: "hello" }] },
        { providers: ["serper"] },
        {
          env: {
            SERPER_API_KEY: "test_srp",
            UPSTASH_VECTOR_REST_TOKEN: opaqueUpstashTok,
          },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                organic: [{ link: "https://example.org", title: "Ok", snippet: `leaked ${opaqueUpstashTok}` }],
              }),
              { status: 200 },
            ),
        },
      );
      assert.equal(JSON.stringify(opaqueResp).includes(opaqueUpstashTok), false);

      // Decide-only `domain` and `decisions` rejected when mode is omitted or not "decide" (zero fetches), and credentials inside `decisions`/`domain` rejected
      let decideMisplacedFetches = 0;
      for (const badDecideCase of [
        { id: "dm1", query: "stripe", domain: "stripe.com" },
        {
          id: "dm2",
          mode: "search",
          query: "stripe",
          decisions: { questions: { q1: { type: "noul", instructions: "B2B?" } } },
        },
        {
          id: "dm3",
          mode: "decide",
          query: "stripe",
          domain: `https://u:domSecret@stripe.com`,
        },
        {
          id: "dm4",
          mode: "decide",
          query: "stripe",
          decisions: { questions: { q1: { type: "noul", instructions: `Check ${opaqueServerTok}` } } },
        },
      ]) {
        await assert.rejects(
          () =>
            runSearchBenchmark(
              { name: "BadDecide", cases: [badDecideCase] },
              { providers: ["exa"] },
              {
                env: { EXA_API_KEY: "test_exa", HEYALGO_SERVER_TOKEN: opaqueServerTok },
                fetchImpl: async () => {
                  decideMisplacedFetches++;
                  return new Response("{}", { status: 200 });
                },
              },
            ),
        );
      }
      assert.equal(decideMisplacedFetches, 0);

      // Judge receives only allowlisted evalCase fields (arbitrary extra properties on testCase are dropped)
      let capturedJudgeEvalCase = null;
      await runSearchBenchmark(
        {
          name: "AllowlistJudge",
          cases: [{ id: "aj1", mode: "search", query: "docs", privateExtraNote: "doNotForwardToJudge" }],
        },
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: "test_srp" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ organic: [{ link: "https://example.org", title: "Ok", snippet: "ok" }] }),
              { status: 200 },
            ),
          judgeCase: async ({ evalCase }) => {
            capturedJudgeEvalCase = evalCase;
            return { overall: 90, relevance: 90, freshness: 90, actionability: 90, rationale: "ok" };
          },
        },
      );
      assert.equal(capturedJudgeEvalCase.privateExtraNote, undefined);
      assert.equal(capturedJudgeEvalCase.query, "docs");

      // 35. Ordinary developer/auth queries accepted by preflight; fragment-nested credential URLs rejected; assertion arrays with secrets rejected before provider/judge calls; common DB password `postgres` does not corrupt postgresql.org or reject lowercase `postgres` queries
      for (const okDevQuery of [
        "OpenAI token usage-based billing",
        "Basic TypeScript tutorial",
        "JWT token OpenID Connect",
        "access token OAuth2 flow",
        "Postgres password: scram-sha-256",
        "postgres serverless branching",
      ]) {
        assert.doesNotThrow(() =>
          validateBenchSuite(
            { cases: [{ id: "devq", mode: "search", query: okDevQuery }] },
            { env: { DATABASE_URL: "postgres://postgres:postgres@localhost:5432/db" } },
          ),
        );
      }

      // Common local DATABASE_URL password `postgres` MUST NOT corrupt https://www.postgresql.org/docs hostname
      const pgHostReport = await runSearchBenchmark(
        {
          name: "PgHost",
          cases: [{ id: "pg1", mode: "search", query: "postgres docs", expectedDomains: ["postgresql.org"] }],
        },
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: "test_srp", DATABASE_URL: "postgres://postgres:postgres@localhost:5432/db" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                organic: [{ link: "https://www.postgresql.org/docs", title: "PostgreSQL Docs", snippet: "postgres" }],
              }),
              { status: 200 },
            ),
        },
      );
      assert.equal(pgHostReport.allPassed, true);

      // Credential-bearing URL inside URL fragment AND explicit Authorization: Basic / api_key=<opaque> rejected preflight
      let fragRejectFetches = 0;
      for (const badFragOrAuth of [
        "https://example.org/#https://alice:fragPrivPass@internal.example",
        "https://example.org/#%2F%2Falice%3AfragRelPass%40internal.example",
        "Authorization: Basic dXNlcjpwYXNzd29yZA==",
        "api_key=opaqueToken12345678",
      ]) {
        await assert.rejects(
          () =>
            runSearchBenchmark(
              { name: "BadFrag", cases: [{ id: "bf", mode: "search", query: badFragOrAuth }] },
              { providers: ["serper"] },
              {
                env: { SERPER_API_KEY: "test_srp" },
                fetchImpl: async () => {
                  fragRejectFetches++;
                  return new Response("{}", { status: 200 });
                },
              },
            ),
          /query appears to contain credentials/,
        );
      }
      assert.equal(fragRejectFetches, 0);

      // Credentials in expectedDomains, expectedAnyDomain, or expectedKeywords are rejected BEFORE any provider or judge call
      let assertArrFetches = 0;
      let assertArrJudge = 0;
      const arrSec = ["arr", "sec", "tok", "7373"].join("_");
      for (const badArrField of [
        { expectedDomains: [`https://u:domSec@example.com/${arrSec}`] },
        { expectedAnyDomain: [`https://example.com/?token=${arrSec}`] },
        { expectedKeywords: [`kw-${arrSec}`] },
      ]) {
        await assert.rejects(
          () =>
            runSearchBenchmark(
              { name: "BadArr", cases: [{ id: "ba", mode: "search", query: "clean", ...badArrField }] },
              { providers: ["serper"] },
              {
                env: { SERPER_API_KEY: arrSec },
                fetchImpl: async () => {
                  assertArrFetches++;
                  return new Response("{}", { status: 200 });
                },
                judgeCase: async () => {
                  assertArrJudge++;
                  return { overall: 90 };
                },
              },
            ),
          /appears to contain credentials/,
        );
      }
      assert.equal(assertArrFetches, 0);
      assert.equal(assertArrJudge, 0);

      // 36. Ordinary auth/API docs queries pass preflight AND display verbatim in --list; POSTGRES_PASSWORD=postgres does not abort suites; fragment parameter names rejected; out-of-range noul fails assertions; top-5 judge sampling never promotes rank 6
      const authDocQueries = [
        "http bearer 401 unauthorized",
        "OAuth bearer RFC6750 spec",
        "nextauth bearer auth.js session",
        "jwt: authentication best practices",
        "id_token: validation guide",
        "Authorization: Bearer header format",
        "Basic TypeScript tutorial",
        "OpenAI token usage-based billing",
        "postgres connection pooling docs",
      ];
      const authDocSuitePath = join(dirMeta, "auth-docs.json");
      writeFileSync(
        authDocSuitePath,
        JSON.stringify({
          name: "Auth Docs Suite",
          cases: authDocQueries.map((query, idx) => ({ id: `ad-${idx + 1}`, mode: "search", query })),
        }),
      );
      const authListCap = makeIo({
        EXA_API_KEY: "test_exa",
        POSTGRES_PASSWORD: "postgres",
        MYSQL_ROOT_PASSWORD: "password",
      });
      assert.equal(await runCli(["bench", authDocSuitePath, "--list", "--json"], authListCap.io), 0);
      const authListed = JSON.parse(authListCap.stdout);
      assert.deepEqual(
        authListed.cases.map((c) => c.query),
        authDocQueries,
        "--list must preserve validated developer/auth queries verbatim without [REDACTED]",
      );

      // Fragment sensitive parameters (#key=..., #password=..., #sig=...) rejected preflight while #tab=overview passes
      assert.doesNotThrow(() =>
        validateBenchSuite({ cases: [{ id: "okfrag", mode: "search", query: "https://docs.example.com/page#tab=overview" }] }),
      );
      for (const badFragParam of [
        `https://app.example.com/#${["key=", "demo", "1234", "tok", "5678"].join("")}`,
        `https://app.example.com/#${["password=", "Hunt", "er2!"].join("")}`,
        `https://app.example.com/#${["sig=", "dead", "beef", "1234"].join("")}`,
      ]) {
        assert.throws(
          () => validateBenchSuite({ cases: [{ id: "bfp", mode: "search", query: badFragParam }] }),
          /query appears to contain credentials/,
        );
      }

      // Out-of-range noul probabilities (< 0 or > 1) fail evaluateCaseAssertions even when numerically >= minNoul
      const { evaluateCaseAssertions } = await import("../src/bench.mjs");
      const overNoul = evaluateCaseAssertions(
        { expectedDecisions: { is_b2b: { minNoul: 0.7 } } },
        [{ url: "https://example.org", title: "Ok", excerpt: "ok" }],
        { is_b2b: { type: "noul", noul: 1.2 } },
      );
      assert.ok(overNoul.failures.some((f) => f.includes("out-of-range (1.2)")));
      const underNoul = evaluateCaseAssertions(
        { expectedDecisions: { is_b2b: { maxNoul: 0.5 } } },
        [{ url: "https://example.org", title: "Ok", excerpt: "ok" }],
        { is_b2b: { type: "noul", noul: -0.1 } },
      );
      assert.ok(underNoul.failures.some((f) => f.includes("out-of-range (-0.1)")));

      // Invalid URL at rank 1 with numResults=6 MUST NOT promote rank 6 into top-5 judge sample
      let top5JudgeUrls = [];
      await runSearchBenchmark(
        { name: "Rank5Cap", cases: [{ id: "r5c", mode: "search", query: "docs", numResults: 6 }] },
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: "test_srp" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                organic: [
                  { link: "not-a-valid-url", title: "Bad Rank 1", snippet: "bad" },
                  { link: "https://rank2.example", title: "R2", snippet: "r2" },
                  { link: "https://rank3.example", title: "R3", snippet: "r3" },
                  { link: "https://rank4.example", title: "R4", snippet: "r4" },
                  { link: "https://rank5.example", title: "R5", snippet: "r5" },
                  { link: "https://rank6.example", title: "R6", snippet: "r6" },
                ],
              }),
              { status: 200 },
            ),
          judgeCase: async ({ sampleUrls }) => {
            top5JudgeUrls = sampleUrls;
            return { overall: 88, relevance: 88, freshness: 88, actionability: 88, rationale: "ok" };
          },
        },
      );
      assert.equal(top5JudgeUrls.length, 4);
      assert.equal(top5JudgeUrls.some((u) => u.includes("rank6.example")), false, "rank 6 must not be promoted into top-5 judge sample");

      // 37. Technical identifiers (`RFC6750-compliant`, `RS256Verification`), placeholder URL keys (`?key=YOUR_API_KEY`), `@user` paths, weak known-env values (`HEYALGO_SERVER_TOKEN=secret`), trimmed domain assertions, and independent Markdown/HTML report write isolation
      for (const okTechQuery of [
        "OAuth bearer RFC6750-compliant clients",
        "JWT: RS256Verification examples",
        "https://maps.googleapis.com/maps/api/js?key=YOUR_API_KEY",
        "https://r.jina.ai/?url=https://medium.com/@alice/post",
        "kubernetes secret management docs",
      ]) {
        assert.doesNotThrow(
          () =>
            validateBenchSuite(
              { cases: [{ id: "techq", mode: "search", query: okTechQuery }] },
              { env: { HEYALGO_SERVER_TOKEN: "secret" } },
            ),
          `should accept technical/placeholder query: ${okTechQuery}`,
        );
      }

      // Trimmed expectedDomains matches valid domain even with surrounding whitespace
      const trimDomReport = await runSearchBenchmark(
        { name: "TrimDom", cases: [{ id: "td", mode: "search", query: "stripe", expectedDomains: [" stripe.com "] }] },
        { providers: ["serper"] },
        {
          env: { SERPER_API_KEY: "test_srp" },
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ organic: [{ link: "https://stripe.com/docs", title: "Stripe", snippet: "ok" }] }),
              { status: 200 },
            ),
        },
      );
      assert.equal(trimDomReport.allPassed, true);

      // Independent report writes: failing --markdown does not prevent --html from being written
      const okHtmlOut = join(dirMeta, "still-written.html");
      const isolatedWriteCap = makeIo(
        { SERPER_API_KEY: "test_srp" },
        async () =>
          new Response(JSON.stringify({ organic: [{ link: "https://example.org", title: "Ok", snippet: "ok" }] }), {
            status: 200,
          }),
      );
      assert.equal(
        await runCli(
          ["bench", okWriteSuite, "--providers", "serper", "--markdown", join(blockerFile, "fail.md"), "--html", okHtmlOut],
          isolatedWriteCap.io,
        ),
        1,
      );
      assert.ok(readFileSync(okHtmlOut, "utf8").includes("Per-Case Breakdown"));

      // 38. Trailing punctuation on technical identifiers (`RFC6750-compliant?`, `RS256Verification.`), suffixed env secrets (`STRIPE_SECRET_KEY=...`, `AWS_SECRET_ACCESS_KEY=...`), linear non-backtracking TECH_IDENTIFIER_RE, and separate coreErroredCount vs capabilityErroredCount
      for (const okPunctTech of [
        "OAuth bearer RFC6750-compliant?",
        "OAuth bearer RFC6750-compliant.",
        "JWT: RS256Verification.",
        "JWT: RS256Verification?",
      ]) {
        assert.doesNotThrow(
          () => validateBenchSuite({ cases: [{ id: "tp", mode: "search", query: okPunctTech }] }),
          `must accept punctuated technical query: ${okPunctTech}`,
        );
      }

      // Suffixed secret assignments and sk_live_ tokens rejected preflight
      const fakeStripeTok = ["sk", "live", "51DemoTok99887766"].join("_");
      const fakeAwsTok = ["AwsDemoSec", "99887766", "KeyVal"].join("");
      for (const badSuffixed of [
        `STRIPE_SECRET_KEY=${fakeStripeTok}`,
        `AWS_SECRET_ACCESS_KEY=${fakeAwsTok}`,
      ]) {
        assert.throws(
          () => validateBenchSuite({ cases: [{ id: "suf", mode: "search", query: badSuffixed }] }),
          /query appears to contain credentials/,
        );
      }

      // Non-backtracking TECH_IDENTIFIER_RE finishes in < 50ms even on 80-letter non-matching tail + trailing digit
      const redosStart = Date.now();
      assert.throws(
        () =>
          validateBenchSuite({
            cases: [{ id: "rd", mode: "search", query: `Bearer RS256${"a".repeat(80)}99` }],
          }),
        /query appears to contain credentials/,
      );
      assert.ok(Date.now() - redosStart < 100, "TECH_IDENTIFIER_RE must not backtrack exponentially");

      // Capability-only error MUST NOT show up as a core search error in Markdown or HTML
      const capErrOnlyReport = {
        suite: "CapErrSplit",
        providers: [
          {
            provider: "exa",
            label: "Exa",
            coreTotal: 1,
            corePassed: 1,
            coreErroredCount: 0,
            corePassRate: 1,
            erroredCount: 1,
            capabilityEvaluated: 1,
            capabilityPassed: 0,
            capabilityErroredCount: 1,
            capabilities: { snapshot: true, decisions: true },
            cases: [],
          },
        ],
      };
      assert.equal(renderBenchMarkdown(capErrOnlyReport).includes("(1 err)"), false);
      assert.equal(renderBenchHtml(capErrOnlyReport).includes("1 err"), false);
    } finally {
      rmSync(dirMeta, { recursive: true, force: true });
    }
  });

  it("writes Markdown and HTML report files cleanly via CLI with valid within-cutoff results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "heyalgo-bench-cli-"));
    try {
      const mdOut = join(dir, "bench.md");
      const htmlOut = join(dir, "bench.html");
      const capture = makeIo(
        { EXA_API_KEY: "test_exa" },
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
          const q = String(body.query || "").toLowerCase();
          const urlMap = q.includes("openai")
            ? { url: "https://platform.openai.com/docs/api-reference/responses", title: "OpenAI Responses", highlights: ["responses"] }
            : q.includes("neon")
              ? { url: "https://neon.tech/docs/serverless", title: "Neon", highlights: ["neon"] }
              : q.includes("stripe")
                ? { url: "https://docs.stripe.com/billing", title: "Stripe", highlights: ["stripe"] }
                : q.includes("vaswani")
                  ? { url: "https://arxiv.org/abs/1706.03762", title: "Attention Is All You Need", highlights: ["attention"] }
                  : q.includes("scorecard")
                    ? { url: "https://github.com/ossf/scorecard", title: "OpenSSF Scorecard", highlights: ["scorecard"] }
                    : { url: "https://modelcontextprotocol.io/spec", title: "MCP Streamable", highlights: ["streamable"] };
          return new Response(JSON.stringify({ results: [urlMap] }), { status: 200 });
        },
      );
      const code = await runCli(["bench", "--providers", "exa", "--markdown", mdOut, "--html", htmlOut], capture.io);
      assert.equal(code, 0);
      assert.ok(readFileSync(mdOut, "utf8").includes("## Head-to-Head Core Search Summary"));
      assert.ok(readFileSync(htmlOut, "utf8").includes("Per-Case Breakdown"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
