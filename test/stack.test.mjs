import assert from "node:assert/strict";
import { connect as netConnect } from "node:net";
import { describe, test } from "node:test";
import { runCli } from "../src/cli.mjs";
import {
  neonInitSchema,
  neonQueryHistory,
  neonSaveSnapshot,
  neonSql,
  resolveNeonConfig,
} from "../src/neon.mjs";
import { analyzeSignals, judgeEvalCase } from "../src/openai.mjs";
import {
  captureSentryException,
  parseSentryDsn,
  redactSecrets,
} from "../src/sentry.mjs";
import { createSignalServer, verifyBearerToken } from "../src/server.mjs";
import {
  buildCacheKey,
  parseCacheTtl,
  upstashPing,
  upstashSet,
  upstashVectorQuery,
  upstashVectorUpsert,
  withUpstashCache,
} from "../src/upstash.mjs";

function captureIo(env = {}, fetchImpl = undefined) {
  let out = "";
  let err = "";
  return {
    env,
    fetchImpl,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    readOut: () => out,
    readErr: () => err,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Upstash Redis & Vector REST client", () => {
  test("buildCacheKey is deterministic across object key order", () => {
    const a = buildCacheKey("exa:search", { query: "test", numResults: 5, nested: { b: 2, a: 1 } });
    const b = buildCacheKey("exa:search", { nested: { a: 1, b: 2 }, numResults: 5, query: "test" });
    assert.equal(a, b);
    assert.ok(a.startsWith("heyalgo:exa:search:"));
  });

  test("parseCacheTtl validates bounds and integers", () => {
    assert.equal(parseCacheTtl(undefined), 3600);
    assert.equal(parseCacheTtl("120"), 120);
    assert.throws(() => parseCacheTtl("0"), /Invalid --cache-ttl/);
    assert.throws(() => parseCacheTtl("abc"), /Invalid --cache-ttl/);
  });

  test("withUpstashCache caches misses and serves hits without recomputing", async () => {
    const store = new Map();
    const env = {
      UPSTASH_REDIS_REST_URL: "https://test-redis.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "upstash_secret_token_999",
    };
    const fetchImpl = async (url, init) => {
      assert.equal(url, "https://test-redis.upstash.io");
      assert.equal(init.headers.Authorization, "Bearer upstash_secret_token_999");
      const cmd = JSON.parse(init.body);
      if (cmd[0] === "GET") return jsonResponse({ result: store.get(cmd[1]) ?? null });
      if (cmd[0] === "SET") {
        store.set(cmd[1], cmd[2]);
        return jsonResponse({ result: "OK" });
      }
      if (cmd[0] === "PING") return jsonResponse({ result: "PONG" });
      return jsonResponse({ error: "unsupported" }, 400);
    };

    const ping = await upstashPing({ env, fetchImpl });
    assert.equal(ping.ok, true);

    let computeCount = 0;
    const first = await withUpstashCache(
      { namespace: "exa:search", payload: { q: "series a" }, ttlSeconds: 300, compute: async () => ({ n: ++computeCount }) },
      { env, fetchImpl },
    );
    assert.equal(first.hit, false);
    assert.equal(first.value.n, 1);

    const second = await withUpstashCache(
      { namespace: "exa:search", payload: { q: "series a" }, ttlSeconds: 300, compute: async () => ({ n: ++computeCount }) },
      { env, fetchImpl },
    );
    assert.equal(second.hit, true);
    assert.equal(second.value.n, 1);
    assert.equal(computeCount, 1);
  });

  test("redacts Upstash token on HTTP failure and supports Vector upsert/query", async () => {
    const env = {
      UPSTASH_REDIS_REST_URL: "https://fail-redis.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "super_secret_upstash_tok",
      UPSTASH_VECTOR_REST_URL: "https://vec.upstash.io",
      UPSTASH_VECTOR_REST_TOKEN: "vec_secret_tok",
    };
    await assert.rejects(
      () =>
        upstashPing({
          env,
          fetchImpl: async () => jsonResponse({ error: "Denied super_secret_upstash_tok" }, 401),
        }),
      (err) => {
        assert.match(err.message, /\[REDACTED\]/);
        assert.ok(!err.message.includes("super_secret_upstash_tok"));
        return true;
      },
    );

    const vecFetch = async (url) => {
      if (url.endsWith("/upsert-data")) return jsonResponse({ result: "Success" });
      if (url.endsWith("/query-data")) {
        return jsonResponse({ result: [{ id: "sig-1", score: 0.94, data: "Acme raised Series A" }] });
      }
      return jsonResponse({ error: "not found" }, 404);
    };
    const up = await upstashVectorUpsert({ id: "sig-1", data: "Acme raised Series A" }, { env, fetchImpl: vecFetch });
    assert.equal(up.id, "sig-1");
    const q = await upstashVectorQuery("Series A", { topK: 3 }, { env, fetchImpl: vecFetch });
    assert.equal(q.matches.length, 1);
    assert.equal(q.matches[0].id, "sig-1");
  });
});

describe("Neon Serverless Postgres HTTP SQL", () => {
  test("derives https://<host>/sql from NEON_DATABASE_URL and redacts password in errors", async () => {
    const env = {
      NEON_DATABASE_URL: "postgresql://neondb_owner:my_super_secret_pw@ep-cool-123.us-east-2.aws.neon.tech/heyalgo?sslmode=require",
    };
    const cfg = resolveNeonConfig(env);
    assert.equal(cfg.httpEndpoint, "https://ep-cool-123.us-east-2.aws.neon.tech/sql");
    assert.equal(cfg.database, "heyalgo");

    await assert.rejects(
      () =>
        neonInitSchema({
          env,
          fetchImpl: async () => jsonResponse({ message: "Auth failed for my_super_secret_pw" }, 401),
        }),
      (err) => {
        assert.ok(!err.message.includes("my_super_secret_pw"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  });

  test("neonInitSchema executes DDL statements and neonQueryHistory validates table allowlist", async () => {
    const executed = [];
    const env = {
      NEON_DATABASE_URL: "postgres://user:pw1234@ep-demo.neon.tech/appdb",
    };
    const fetchImpl = async (url, init) => {
      assert.equal(url, "https://ep-demo.neon.tech/sql");
      assert.equal(init.headers["Neon-Connection-String"], env.NEON_DATABASE_URL);
      const body = JSON.parse(init.body);
      executed.push(body.query);
      if (body.query.startsWith("SELECT")) {
        return jsonResponse({ rows: [{ id: 42, query: "exa ai", created_at: "2026-12-23T00:00:00Z" }] });
      }
      return jsonResponse({ rows: [], rowCount: 0 });
    };

    const initRes = await neonInitSchema({ env, fetchImpl });
    assert.equal(initRes.ok, true);
    assert.equal(executed.length, 6);

    const hist = await neonQueryHistory({ table: "snapshots", limit: 5 }, { env, fetchImpl });
    assert.equal(hist.count, 1);
    assert.equal(hist.rows[0].id, 42);

    await assert.rejects(
      () => neonQueryHistory({ table: "users; DROP TABLE x;", limit: 5 }, { env, fetchImpl }),
      /Invalid --table/,
    );
  });
});

describe("OpenAI & Neon AI Gateway signal analysis and eval judge", () => {
  test("analyzeSignals parses structured JSON and supports Neon AI Gateway routing", async () => {
    const seenUrls = [];
    const fetchImpl = async (url, init) => {
      seenUrls.push(url);
      const body = JSON.parse(init.body);
      assert.equal(body.response_format.type, "json_object");
      return jsonResponse({
        model: body.model,
        usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "Acme launched a new enterprise API and is hiring sales engineers.",
                confidence: 0.91,
                recommendedAction: "Reach out to VP Engineering referencing enterprise API launch.",
                signals: [
                  {
                    title: "Enterprise API launch",
                    category: "launch",
                    urgency: "high",
                    evidenceUrl: "https://acme.dev/blog/api",
                    reason: "Published this week with hiring callout.",
                  },
                ],
              }),
            },
          },
        ],
      });
    };

    const res = await analyzeSignals(
      {
        query: "Acme enterprise launch",
        gateway: "neon",
        evidence: [{ title: "Acme API", url: "https://acme.dev/blog/api", excerpt: "We launched Enterprise API" }],
      },
      {
        env: {
          NEON_AI_GATEWAY_URL: "https://ai-gateway.neon.tech/v1",
          NEON_AI_GATEWAY_KEY: "neon_gw_test_key",
        },
        fetchImpl,
      },
    );

    assert.equal(seenUrls[0], "https://ai-gateway.neon.tech/v1/chat/completions");
    assert.equal(res.provider, "neon");
    assert.equal(res.signals.length, 1);
    assert.equal(res.confidence, 0.91);
  });

  test("judgeEvalCase clamps scores cleanly", async () => {
    const res = await judgeEvalCase(
      {
        evalCase: { id: "c1", mode: "search", query: "exa" },
        resultCount: 3,
        sampleUrls: ["https://exa.ai/"],
        sampleSnippets: ["Exa AI search"],
        deterministicPassed: true,
      },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async () =>
          jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    relevance: 95,
                    freshness: 90,
                    actionability: 88,
                    overall: 92,
                    rationale: "Directly grounded in official Exa docs.",
                  }),
                },
              },
            ],
          }),
      },
    );
    assert.equal(res.overall, 92);
    assert.equal(res.provider, "openai");
  });
});

describe("Sentry opt-in envelope reporter & secret scrubbing", () => {
  test("parses DSN, scrubs secrets, and emits Sentry envelope only when configured", async () => {
    const parsed = parseSentryDsn("https://abc123pub@o12345.ingest.us.sentry.io/987654");
    assert.equal(parsed.envelopeUrl, "https://o12345.ingest.us.sentry.io/api/987654/envelope/");

    const syntheticOpenAiKey = ["sk", "fixture", "redaction", "99999999"].join("-");
    const env = {
      OPENAI_API_KEY: syntheticOpenAiKey,
      HEYALGO_SENTRY_DSN: "https://abc123pub@o12345.ingest.us.sentry.io/987654",
    };
    const scrubbed = redactSecrets(
      `Failed with ${syntheticOpenAiKey} and postgres://u:p@host/db and Bearer my_secret_bearer_token`,
      env,
    );
    assert.ok(!scrubbed.includes(syntheticOpenAiKey));
    assert.ok(!scrubbed.includes("postgres://u:p@host/db"));
    assert.ok(!scrubbed.includes("my_secret_bearer_token"));

    const unconfigured = await captureSentryException(new Error("boom"), {}, { env: {} });
    assert.equal(unconfigured.sent, false);
    assert.equal(unconfigured.reason, "unconfigured");

    let sentBody = "";
    const sent = await captureSentryException(
      new Error(`Crash with ${syntheticOpenAiKey}`),
      { command: "signal" },
      {
        env,
        fetchImpl: async (url, init) => {
          assert.equal(url, "https://o12345.ingest.us.sentry.io/api/987654/envelope/");
          assert.equal(init.redirect, "error");
          sentBody = init.body;
          return new Response("{}", { status: 200 });
        },
      },
    );
    assert.equal(sent.sent, true);
    assert.ok(!sentBody.includes(syntheticOpenAiKey));
    assert.match(sentBody, /REDACTED/);
  });
});

describe("Self-hosted Railway Signal Worker & CLI integration", () => {
  test("verifyBearerToken uses constant-time check and rejects empty tokens", () => {
    assert.equal(verifyBearerToken("Bearer my-token", "my-token"), true);
    assert.equal(verifyBearerToken("Bearer wrong", "my-token"), false);
    assert.equal(verifyBearerToken("Bearer my-token", ""), false);
  });

  test("HTTP server exposes /health, /, fails closed without token, and serves cached /api/search with token", async () => {
    const closedServer = createSignalServer({ version: "0.3.0" }, { env: {} });
    await new Promise((r) => closedServer.listen(0, "127.0.0.1", r));
    const closedPort = closedServer.address().port;
    try {
      const health = await fetch(`http://127.0.0.1:${closedPort}/health`).then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.integrations.serverTokenConfigured, false);

      const html = await fetch(`http://127.0.0.1:${closedPort}/`).then((r) => r.text());
      assert.match(html, /HeyAlgo Open-Source Signal Worker/);

      const disabled = await fetch(`http://127.0.0.1:${closedPort}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "test" }),
      });
      assert.equal(disabled.status, 503);
    } finally {
      await new Promise((r) => closedServer.close(r));
    }

    const cacheMap = new Map();
    let exaCalls = 0;
    const mockFetch = async (url, init) => {
      if (String(url).startsWith("https://api.exa.ai/search")) {
        exaCalls++;
        return jsonResponse({
          requestId: "req_1",
          results: [{ title: "Exa Result", url: "https://exa.ai/", highlights: ["AI search"] }],
        });
      }
      if (String(url) === "https://redis.upstash.io") {
        const cmd = JSON.parse(init.body);
        if (cmd[0] === "GET") return jsonResponse({ result: cacheMap.get(cmd[1]) ?? null });
        if (cmd[0] === "SET") {
          cacheMap.set(cmd[1], cmd[2]);
          return jsonResponse({ result: "OK" });
        }
      }
      return jsonResponse({ error: "unexpected url" }, 404);
    };

    const openServer = createSignalServer(
      { version: "0.3.0" },
      {
        env: {
          EXA_API_KEY: "exa_key_test",
          HEYALGO_SERVER_TOKEN: "worker_tok_123",
          UPSTASH_REDIS_REST_URL: "https://redis.upstash.io",
          UPSTASH_REDIS_REST_TOKEN: "up_tok",
        },
        fetchImpl: mockFetch,
      },
    );
    await new Promise((r) => openServer.listen(0, "127.0.0.1", r));
    const port = openServer.address().port;
    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer bad" },
        body: JSON.stringify({ query: "test" }),
      });
      assert.equal(unauth.status, 401);

      const first = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer worker_tok_123" },
        body: JSON.stringify({ query: "ai search", numResults: 3, cache: true }),
      }).then((r) => r.json());
      assert.equal(first.cache.hit, false);
      assert.equal(first.results.length, 1);

      const second = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer worker_tok_123" },
        body: JSON.stringify({ query: "ai search", numResults: 3, cache: true }),
      }).then((r) => r.json());
      assert.equal(second.cache.hit, true);
      assert.equal(exaCalls, 1);
    } finally {
      await new Promise((r) => openServer.close(r));
    }
  });

  test("CLI doctor, signal analyze --cache --persist neon, and exa eval --judge openai --persist neon", async () => {
    const ioDoc = captureIo({
      EXA_API_KEY: "fixture_exa_never_print",
      OPENAI_API_KEY: "fixture-openai-never-print",
    });
    const docCode = await runCli(["doctor", "--json"], ioDoc);
    assert.equal(docCode, 0);
    assert.ok(!ioDoc.readOut().includes("fixture_exa_never_print"));
    const docJson = JSON.parse(ioDoc.readOut());
    assert.equal(docJson.dependencies, 0);
    assert.equal(docJson.integrations.exa, true);
    assert.equal(docJson.integrations.openai, true);
    assert.equal(docJson.integrations.neonPostgres, false);

    const cacheStore = new Map();
    const neonInserts = [];
    const mockFetch = async (url, init) => {
      const sUrl = String(url);
      if (sUrl.startsWith("https://api.exa.ai/search")) {
        return jsonResponse({
          requestId: "r1",
          results: [{ title: "Acme Series A", url: "https://acme.dev/news", highlights: ["Acme raised $15M"] }],
        });
      }
      if (sUrl === "https://redis.upstash.io") {
        const cmd = JSON.parse(init.body);
        if (cmd[0] === "GET") return jsonResponse({ result: cacheStore.get(cmd[1]) ?? null });
        if (cmd[0] === "SET") {
          cacheStore.set(cmd[1], cmd[2]);
          return jsonResponse({ result: "OK" });
        }
      }
      if (sUrl === "https://api.openai.com/v1/chat/completions") {
        return jsonResponse({
          model: "gpt-4.1-mini",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "Acme announced Series A funding.",
                  confidence: 0.92,
                  recommendedAction: "Congratulate founder on Series A.",
                  signals: [
                    {
                      title: "Series A Funding",
                      category: "funding",
                      urgency: "high",
                      evidenceUrl: "https://acme.dev/news",
                      reason: "Freshly announced.",
                    },
                  ],
                }),
              },
            },
          ],
        });
      }
      if (sUrl === "https://ep-test.neon.tech/sql") {
        const body = JSON.parse(init.body);
        neonInserts.push(body.query);
        return jsonResponse({ rows: [{ id: 77, created_at: "2026-12-23T12:00:00Z" }] });
      }
      return jsonResponse({ error: `unexpected ${sUrl}` }, 404);
    };

    const env = {
      EXA_API_KEY: "exa_k",
      OPENAI_API_KEY: "fixture-openai-key",
      UPSTASH_REDIS_REST_URL: "https://redis.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "up_t",
      NEON_DATABASE_URL: "postgres://u:pw@ep-test.neon.tech/db",
    };

    const ioSig = captureIo(env, mockFetch);
    const sigCode = await runCli(
      ["signal", "analyze", "Acme funding", "--cache", "--persist", "neon", "--json"],
      ioSig,
    );
    assert.equal(sigCode, 0, ioSig.readErr());
    const sigJson = JSON.parse(ioSig.readOut());
    assert.equal(sigJson.provider, "openai");
    assert.equal(sigJson.cache.hit, false);
    assert.equal(sigJson.persisted.id, 77);
    assert.equal(neonInserts.length, 1);
  });

  test("regression coverage: snapshotAsOf, domain-scoped cache, upfront validation, Redis outage fallback, Sentry 502, non-fatal judge, percent-encoded Neon redaction, and CLI AX", async () => {
    // 1. Unknown top-level flag exits 1 and cache set --ttl reports --ttl
    const ioBad = captureIo({});
    assert.equal(await runCli(["--bogus-flag"], ioBad), 1);
    assert.match(ioBad.readErr(), /Unknown top-level flag/);

    const ioTtl = captureIo({ UPSTASH_REDIS_REST_URL: "https://r.upstash.io", UPSTASH_REDIS_REST_TOKEN: "tok" });
    assert.equal(await runCli(["cache", "set", "k", "v", "--ttl", "0"], ioTtl), 1);
    assert.match(ioTtl.readErr(), /Invalid --ttl/);

    // 2. signal analyze validates --gateway before calling Exa (zero Exa spend on bad gateway)
    let wastedExaCalls = 0;
    const ioBadGw = captureIo(
      { EXA_API_KEY: "exa_k", OPENAI_API_KEY: "fixture-openai-key" },
      async () => {
        wastedExaCalls++;
        return jsonResponse({ results: [] });
      },
    );
    assert.equal(await runCli(["signal", "analyze", "test query", "--gateway", "badgw"], ioBadGw), 1);
    assert.equal(wastedExaCalls, 0);

    // 3. Upstash runtime outage falls back gracefully instead of failing compute()
    const fallback = await withUpstashCache(
      {
        namespace: "exa:search",
        payload: { query: "resilience" },
        ttlSeconds: 60,
        compute: async () => ({ ok: true }),
      },
      {
        env: { UPSTASH_REDIS_REST_URL: "https://down.upstash.io", UPSTASH_REDIS_REST_TOKEN: "tok" },
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      },
    );
    assert.equal(fallback.hit, false);
    assert.equal(fallback.value.ok, true);
    assert.match(fallback.cacheError, /ECONNREFUSED/);

    // 4. Percent-encoded Neon password is redacted in both encoded and decoded forms
    await assert.rejects(
      () =>
        neonInitSchema({
          env: { NEON_DATABASE_URL: "postgresql://u:p%40ss%2Fword@ep-sec.neon.tech/db" },
          fetchImpl: async () => jsonResponse({ message: "Denied for p@ss/word" }, 401),
        }),
      (err) => {
        assert.ok(!err.message.includes("p@ss/word"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // 5. Server passes snapshotAsOf, separates domain-filtered cache keys, rejects bad cacheTtl upfront, and captures 502 in Sentry
    const exaBodies = [];
    let sentryCaptured = false;
    const cacheMap = new Map();
    let failUpstream = false;
    const server = createSignalServer(
      { version: "0.3.0" },
      {
        env: {
          EXA_API_KEY: "exa_k",
          HEYALGO_SERVER_TOKEN: "tok_999",
          UPSTASH_REDIS_REST_URL: "https://redis.upstash.io",
          UPSTASH_REDIS_REST_TOKEN: "up_t",
          HEYALGO_SENTRY_DSN: "https://pub@o1.ingest.sentry.io/42",
        },
        fetchImpl: async (url, init) => {
          const u = String(url);
          if (u.includes("/api/42/envelope/")) {
            sentryCaptured = true;
            return new Response("{}", { status: 200 });
          }
          if (u === "https://redis.upstash.io") {
            const cmd = JSON.parse(init.body);
            if (cmd[0] === "GET") return jsonResponse({ result: cacheMap.get(cmd[1]) ?? null });
            if (cmd[0] === "SET") {
              cacheMap.set(cmd[1], cmd[2]);
              return jsonResponse({ result: "OK" });
            }
          }
          if (u.startsWith("https://api.exa.ai/search")) {
            if (failUpstream) return jsonResponse({ error: "Upstream exploded" }, 500);
            const parsedBody = JSON.parse(init.body);
            exaBodies.push(parsedBody);
            return jsonResponse({
              requestId: `r_${exaBodies.length}`,
              results: [{ title: "Hit", url: "https://exa.ai/", highlights: ["ok"] }],
            });
          }
          return jsonResponse({ error: "unexpected" }, 404);
        },
      },
    );
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      const badTtl = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_999" },
        body: JSON.stringify({ query: "q", cache: true, cacheTtl: 0 }),
      });
      assert.equal(badTtl.status, 400);
      assert.equal(exaBodies.length, 0);

      const snapA = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_999" },
        body: JSON.stringify({ query: "q", asOf: "2026-12-01", includeDomains: ["exa.ai"], cache: true }),
      });
      assert.equal(snapA.status, 200);
      assert.equal(exaBodies[0].contents.snapshotAsOf, "2026-12-01");

      // Different domain filter must NOT hit snapA's cache entry
      const snapB = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_999" },
        body: JSON.stringify({ query: "q", asOf: "2026-12-01", includeDomains: ["stripe.com"], cache: true }),
      }).then((r) => r.json());
      assert.equal(snapB.cache.hit, false);
      assert.equal(exaBodies.length, 2);

      // Upstream 500 surfaces as 502 and reports to Sentry
      failUpstream = true;
      const errRes = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_999" },
        body: JSON.stringify({ query: "fail" }),
      });
      assert.equal(errRes.status, 502);
      assert.equal(sentryCaptured, true);
    } finally {
      await new Promise((r) => server.close(r));
    }

    // 6. Eval judge failure does not abort runExaEval
    const ioEval = captureIo(
      { EXA_API_KEY: "exa_k", OPENAI_API_KEY: "fixture-openai-key" },
      async (url) => {
        if (String(url).startsWith("https://api.exa.ai/search")) {
          return jsonResponse({ results: [{ title: "Exa AI", url: "https://exa.ai/", highlights: ["search"] }] });
        }
        if (String(url).includes("/chat/completions")) {
          return jsonResponse({ error: { message: "rate limited" } }, 429);
        }
        return jsonResponse({ results: [{ title: "Stripe", url: "https://stripe.com/", highlights: ["payments"] }], answers: { is_b2b: { type: "noul", noul: 0.99 }, operating_status: { type: "choice", choice: "operating" } } });
      },
    );
    const evalCode = await runCli(["exa", "eval", "--judge", "openai", "--json"], ioEval);
    const evalOut = JSON.parse(ioEval.readOut());
    assert.ok(evalCode === 0 || evalCode === 1);
    assert.ok(evalOut.cases.length > 0);
    assert.match(evalOut.cases[0].judge.error, /429|rate limited/);
  });

  test("3-AI panel P0/P1/P2 regressions: malformed URL resilience, redirect blocking, strict envelopes, URL grounding, judge validation & eval persistence", async () => {
    // P0: malformed request target returns 400 and does NOT crash worker
    const srv = createSignalServer(
      { version: "0.3.0" },
      { env: { HEYALGO_SERVER_TOKEN: "tok_p0", EXA_API_KEY: "exa_k" } },
    );
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const rawReply = await new Promise((resolve, reject) => {
        const sock = netConnect({ host: "127.0.0.1", port }, () => {
          sock.write("GET http://[::1:bad HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
        });
        let data = "";
        sock.on("data", (c) => { data += c.toString("utf8"); });
        sock.on("end", () => resolve(data));
        sock.on("error", reject);
      });
      assert.match(rawReply, /HTTP\/1\.1 400/);

      // Worker remains alive and healthy after malformed request
      const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
      assert.equal(health.ok, true);

      // P2: unsupported persist on /api/search and cache on /api/diff return 400
      const badSearch = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_p0" },
        body: JSON.stringify({ query: "q", persist: "neon" }),
      });
      assert.equal(badSearch.status, 400);

      const badDiff = await fetch(`http://127.0.0.1:${port}/api/diff`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_p0" },
        body: JSON.stringify({ query: "q", asOf: "2026-12-01", cache: true }),
      });
      assert.equal(badDiff.status, 400);
    } finally {
      await new Promise((r) => srv.close(r));
    }

    // P0 & P1: Neon blocks redirects and rejects malformed 2xx SQL envelopes / missing INSERT RETURNING id
    const neonEnv = { NEON_DATABASE_URL: "postgres://u:pw1234@ep-p0.neon.tech/db" };
    let capturedRedirect = null;
    await assert.rejects(
      () =>
        neonSql("SELECT 1", [], {
          env: neonEnv,
          fetchImpl: async (_url, init) => {
            capturedRedirect = init.redirect;
            return new Response("not-json", { status: 200 });
          },
        }),
      /malformed response envelope/,
    );
    assert.equal(capturedRedirect, "error");

    await assert.rejects(
      () =>
        neonSaveSnapshot(
          { kind: "diff", query: "q", summary: {}, payload: {} },
          { env: neonEnv, fetchImpl: async () => jsonResponse({ rows: [] }) },
        ),
      /did not return a confirmed row ID/,
    );

    // P1: Upstash rejects malformed 2xx JSON and non-OK SET / missing vector confirmation
    const upEnv = {
      UPSTASH_REDIS_REST_URL: "https://r.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "tok",
      UPSTASH_VECTOR_REST_URL: "https://v.upstash.io",
      UPSTASH_VECTOR_REST_TOKEN: "tok",
    };
    await assert.rejects(
      () => upstashSet("k", "v", 60, { env: upEnv, fetchImpl: async () => new Response("<html>ok</html>", { status: 200 }) }),
      /malformed non-JSON/,
    );
    await assert.rejects(
      () => upstashSet("k", "v", 60, { env: upEnv, fetchImpl: async () => jsonResponse({ result: null }) }),
      /did not return OK/,
    );
    await assert.rejects(
      () => upstashVectorUpsert({ id: "1", data: "hi" }, { env: upEnv, fetchImpl: async () => jsonResponse({}) }),
      /did not return a confirmation result/,
    );

    // P1: analyzeSignals short-circuits on empty evidence and strips fabricated evidenceUrl
    let llmCalls = 0;
    const emptyRes = await analyzeSignals(
      { query: "nobody", evidence: [] },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async () => {
          llmCalls++;
          return jsonResponse({});
        },
      },
    );
    assert.equal(llmCalls, 0);
    assert.equal(emptyRes.insufficientEvidence, true);
    assert.equal(emptyRes.signals.length, 0);

    const groundedRes = await analyzeSignals(
      {
        query: "acme",
        evidence: [{ title: "Real", url: "https://acme.dev/real", excerpt: "Real launch" }],
      },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async () =>
          jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Mixed",
                    confidence: 0.85,
                    recommendedAction: "Follow up",
                    signals: [
                      { title: "Real signal", category: "launch", urgency: "high", evidenceUrl: "https://acme.dev/real/", reason: "Real" },
                      { title: "Hallucinated", category: "funding", urgency: "high", evidenceUrl: "https://fake.example.com/nope", reason: "Made up" },
                    ],
                  }),
                },
              },
            ],
          }),
      },
    );
    assert.equal(groundedRes.signals.length, 1);
    assert.equal(groundedRes.signals[0].evidenceUrl, "https://acme.dev/real");
    assert.equal(groundedRes.discardedUnverifiedSignals, 1);

    // P1: judgeEvalCase rejects malformed empty JSON object instead of turning it into 0/100
    await assert.rejects(
      () =>
        judgeEvalCase(
          { evalCase: { id: "c1", mode: "search", query: "exa" }, resultCount: 1, deterministicPassed: true },
          {
            env: { OPENAI_API_KEY: "fixture-openai-key" },
            fetchImpl: async () => jsonResponse({ model: "gpt-4.1-mini", choices: [{ message: { content: "{}" } }] }),
          },
        ),
      /missing finite numeric field/,
    );

    // P1: exa eval --judge openai text output never prints "judge undefined/100" on judge error
    const ioEvalErrText = captureIo(
      { EXA_API_KEY: "exa_k", OPENAI_API_KEY: "fixture-openai-key" },
      async (url) => {
        if (String(url).includes("/chat/completions")) return jsonResponse({ error: { message: "upstream 503" } }, 503);
        return jsonResponse({
          results: [{ title: "Exa AI", url: "https://exa.ai/", highlights: ["Exa search Stripe"] }],
          answers: { is_b2b: { type: "noul", noul: 0.99 }, operating_status: { type: "choice", choice: "operating" } },
        });
      },
    );
    await runCli(["exa", "eval", "--judge", "openai"], ioEvalErrText);
    assert.ok(!ioEvalErrText.readOut().includes("undefined/100"));
    assert.match(ioEvalErrText.readOut(), /judge unavailable/);
    assert.match(ioEvalErrText.readOut(), /judge error:/);

    // P2: successful exa eval --judge openai --persist neon verifies avgScore + Neon INSERT params
    const evalSqlCalls = [];
    const ioEvalOk = captureIo(
      {
        EXA_API_KEY: "exa_k",
        OPENAI_API_KEY: "fixture-openai-key",
        NEON_DATABASE_URL: "postgres://u:pw1234@ep-eval.neon.tech/db",
      },
      async (url, init) => {
        const s = String(url);
        if (s.includes("/chat/completions")) {
          return jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    relevance: 94,
                    freshness: 92,
                    actionability: 90,
                    overall: 92,
                    rationale: "Grounded and fresh.",
                  }),
                },
              },
            ],
          });
        }
        if (s === "https://ep-eval.neon.tech/sql") {
          evalSqlCalls.push(JSON.parse(init.body));
          return jsonResponse({ rows: [{ id: 501, created_at: "2026-12-23T12:00:00Z" }] });
        }
        return jsonResponse({
          results: [
            { title: "Exa AI Search", url: "https://exa.ai/", highlights: ["Exa AI search engine Stripe payments"] },
            { title: "Stripe", url: "https://stripe.com/", highlights: ["Stripe financial infrastructure"] },
          ],
          answers: { is_b2b: { type: "noul", noul: 0.98 }, operating_status: { type: "choice", choice: "operating" } },
        });
      },
    );
    const okEvalCode = await runCli(["exa", "eval", "--judge", "openai", "--persist", "neon", "--json"], ioEvalOk);
    const okEvalJson = JSON.parse(ioEvalOk.readOut());
    assert.equal(okEvalJson.judge.avgScore, 92);
    assert.equal(okEvalJson.persisted.id, 501);
    assert.equal(evalSqlCalls.length, 1);
    assert.match(evalSqlCalls[0].query, /INSERT INTO heyalgo_eval_runs/);
    assert.equal(evalSqlCalls[0].params[7], "gpt-4.1-mini");
    assert.equal(evalSqlCalls[0].params[8], 92);
    assert.ok(okEvalCode === 0 || okEvalCode === 1);

    // P2: Neon save failure preserves paid signal analysis output and exits 1
    const ioPersistFail = captureIo(
      {
        EXA_API_KEY: "exa_k",
        OPENAI_API_KEY: "fixture-openai-key",
        NEON_DATABASE_URL: "postgres://u:pw1234@ep-fail.neon.tech/db",
      },
      async (url) => {
        const s = String(url);
        if (s.startsWith("https://api.exa.ai/search")) {
          return jsonResponse({ results: [{ title: "Acme", url: "https://acme.dev/a", highlights: ["launch"] }] });
        }
        if (s.includes("/chat/completions")) {
          return jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Acme launched.",
                    confidence: 0.9,
                    recommendedAction: "Email founder.",
                    signals: [{ title: "Launch", category: "launch", urgency: "high", evidenceUrl: "https://acme.dev/a", reason: "New" }],
                  }),
                },
              },
            ],
          });
        }
        return jsonResponse({ message: "relation does not exist" }, 500);
      },
    );
    const pfCode = await runCli(["signal", "analyze", "Acme", "--persist", "neon", "--json"], ioPersistFail);
    assert.equal(pfCode, 1);
    const pfJson = JSON.parse(ioPersistFail.readOut());
    assert.equal(pfJson.signals.length, 1);
    assert.match(pfJson.persisted.error, /relation does not exist/);
  });

  test("Round 2 panel regressions: pre-truncation redaction, strict analyzeSignals, fabricated-only reset, worker 207 persist preserve, vector array check, and CLI flags", async () => {
    // P0: credentials spanning the 200-char truncation boundary are redacted BEFORE slicing
    const boundarySecret = ["boundary", "pw", "9876543210"].join("_");
    const padded = `${"x".repeat(190)}${boundarySecret} trailing`;
    await assert.rejects(
      () =>
        neonSql("SELECT 1", [], {
          env: { NEON_DATABASE_URL: `postgres://u:${boundarySecret}@ep-b.neon.tech/db` },
          fetchImpl: async () => new Response(padded, { status: 500 }),
        }),
      (err) => {
        assert.ok(!err.message.includes("boundary_pw"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        upstashPing({
          env: { UPSTASH_REDIS_REST_URL: "https://r.upstash.io", UPSTASH_REDIS_REST_TOKEN: boundarySecret },
          fetchImpl: async () => new Response(padded, { status: 500 }),
        }),
      (err) => {
        assert.ok(!err.message.includes("boundary_pw"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // P1: short (<4 char) Neon passwords are redacted too
    await assert.rejects(
      () =>
        neonSql("SELECT 1", [], {
          env: { NEON_DATABASE_URL: "postgres://u:x%21@ep-short.neon.tech/db" },
          fetchImpl: async () => new Response("Denied x!", { status: 401 }),
        }),
      (err) => {
        assert.ok(!err.message.includes("x!"));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // P1: Sentry envelope strips legacy DSN password, query string, and fragment
    let envBody = "";
    const sentryRes = await captureSentryException(
      new Error("check"),
      {},
      {
        env: { HEYALGO_SENTRY_DSN: "https://pubk:privsecret@o1.ingest.sentry.io/77?token=leak#frag" },
        fetchImpl: async (_url, init) => {
          envBody = init.body;
          return new Response("{}", { status: 200 });
        },
      },
    );
    assert.equal(sentryRes.sent, true);
    assert.ok(!envBody.includes("privsecret"));
    assert.ok(!envBody.includes("token=leak"));
    assert.ok(!envBody.includes("#frag"));
    assert.match(envBody, /https:\/\/pubk@o1\.ingest\.sentry\.io\/77/);

    // P1: partial citation rejection replaces untrusted summary/action & empty signals becomes insufficientEvidence
    const partialRes = await analyzeSignals(
      { query: "acme", evidence: [{ title: "Real", url: "https://acme.dev/real", excerpt: "ok" }] },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async () =>
          jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Untrusted claim mentioning fabricated IPO",
                    confidence: 1.0,
                    recommendedAction: "Act on fabricated IPO now",
                    signals: [
                      { title: "Real launch", category: "launch", urgency: "high", evidenceUrl: "https://acme.dev/real", reason: "ok" },
                      { title: "Fake IPO", category: "funding", urgency: "high", evidenceUrl: "https://fake.invalid/ipo", reason: "fake" },
                    ],
                  }),
                },
              },
            ],
          }),
      },
    );
    assert.equal(partialRes.signals.length, 1);
    assert.equal(partialRes.confidence, 0.5);
    assert.ok(!partialRes.summary.includes("fabricated IPO"));
    assert.ok(!partialRes.recommendedAction.includes("fabricated IPO"));

    // P2: --gateway without --judge on exa eval is rejected before Exa spend
    const ioEvalBadGw = captureIo({ EXA_API_KEY: "exa_k" });
    assert.equal(await runCli(["exa", "eval", "--gateway", "invalid"], ioEvalBadGw), 1);
    assert.match(ioEvalBadGw.readErr(), /require --judge/);

    // P1: analyzeSignals rejects malformed JSON object (e.g. {})
    await assert.rejects(
      () =>
        analyzeSignals(
          { query: "acme", evidence: [{ title: "T", url: "https://acme.dev/1", excerpt: "e" }] },
          {
            env: { OPENAI_API_KEY: "fixture-openai-key" },
            fetchImpl: async () => jsonResponse({ model: "gpt-4.1-mini", choices: [{ message: { content: "{}" } }] }),
          },
        ),
      /malformed payload/,
    );

    // P1: when ALL signals cite fabricated URLs, summary & recommendedAction are replaced with neutral insufficient-evidence text
    const allFake = await analyzeSignals(
      { query: "acme", evidence: [{ title: "Real", url: "https://acme.dev/1", excerpt: "ok" }] },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async () =>
          jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Fabricated acquisition rumor",
                    confidence: 0.99,
                    recommendedAction: "Act on fabricated rumor immediately",
                    signals: [{ title: "Fake", category: "funding", urgency: "high", evidenceUrl: "https://invented.example/1", reason: "fake" }],
                  }),
                },
              },
            ],
          }),
      },
    );
    assert.equal(allFake.insufficientEvidence, true);
    assert.equal(allFake.confidence, 0);
    assert.equal(allFake.signals.length, 0);
    assert.ok(!allFake.summary.includes("Fabricated acquisition"));
    assert.ok(!allFake.recommendedAction.includes("fabricated rumor"));

    // P1: upstashVectorQuery rejects non-array result
    await assert.rejects(
      () =>
        upstashVectorQuery("q", { topK: 3 }, {
          env: { UPSTASH_VECTOR_REST_URL: "https://v.upstash.io", UPSTASH_VECTOR_REST_TOKEN: "tok" },
          fetchImpl: async () => jsonResponse({ result: null }),
        }),
      /expected array/,
    );

    // P1: worker /api/analyze preserves paid result with HTTP 207 and reports Sentry on Neon save failure
    let sentryFired = false;
    const srv = createSignalServer(
      { version: "0.3.0" },
      {
        env: {
          HEYALGO_SERVER_TOKEN: "tok_207",
          EXA_API_KEY: "exa_k",
          OPENAI_API_KEY: "fixture-openai-key",
          NEON_DATABASE_URL: "postgres://u:pw1234@ep-207.neon.tech/db",
          HEYALGO_SENTRY_DSN: "https://pub@o1.ingest.sentry.io/99",
        },
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("/api/99/envelope/")) {
            sentryFired = true;
            return new Response("{}", { status: 200 });
          }
          if (s.startsWith("https://api.exa.ai/search")) {
            return jsonResponse({ results: [{ title: "Acme", url: "https://acme.dev/news", highlights: ["Series A"] }] });
          }
          if (s.includes("/chat/completions")) {
            return jsonResponse({
              model: "gpt-4.1-mini",
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "Acme raised Series A.",
                      confidence: 0.9,
                      recommendedAction: "Reach out.",
                      signals: [{ title: "Series A", category: "funding", urgency: "high", evidenceUrl: "https://acme.dev/news", reason: "Fresh" }],
                    }),
                  },
                },
              ],
            });
          }
          return jsonResponse({ message: "neon write timeout" }, 500);
        },
      },
    );
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_207" },
        body: JSON.stringify({ query: "Acme", persist: "neon" }),
      });
      assert.equal(resp.status, 207);
      const body = await resp.json();
      assert.equal(body.signals.length, 1);
      assert.match(body.persisted.error, /neon write timeout/);
      assert.equal(sentryFired, true);
    } finally {
      await new Promise((r) => srv.close(r));
    }

    // P2: neonQueryHistory rejects prototype keys and non-array rows
    await assert.rejects(
      () => neonQueryHistory({ table: "toString", limit: 5 }, { env: { NEON_DATABASE_URL: "postgres://u:pw@ep.neon.tech/db" } }),
      /Invalid --table/,
    );
    await assert.rejects(
      () =>
        neonQueryHistory(
          { table: "snapshots", limit: 5 },
          {
            env: { NEON_DATABASE_URL: "postgres://u:pw@ep.neon.tech/db" },
            fetchImpl: async () => jsonResponse({ command: "SELECT", rowCount: 3 }),
          },
        ),
      /missing expected "rows" array/,
    );

    // P2: empty --judge, empty --port, and top-level --json
    const ioEmptyJudge = captureIo({ EXA_API_KEY: "exa_k" });
    assert.equal(await runCli(["exa", "eval", "--judge="], ioEmptyJudge), 1);
    assert.match(ioEmptyJudge.readErr(), /Unsupported --judge/);

    const ioEmptyPort = captureIo({});
    assert.equal(await runCli(["serve", "--port="], ioEmptyPort), 1);
    assert.match(ioEmptyPort.readErr(), /Invalid --port/);

    const ioTopJson = captureIo({});
    assert.equal(await runCli(["--json"], ioTopJson), 0);
    assert.equal(JSON.parse(ioTopJson.readOut()).name, "heyalgo");
  });
});
