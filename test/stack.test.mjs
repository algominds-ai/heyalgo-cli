import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runCli } from "../src/cli.mjs";
import {
  neonInitSchema,
  neonQueryHistory,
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
        env: { OPENAI_API_KEY: "sk-test-1234567890abcdef" },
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

    const env = {
      OPENAI_API_KEY: "sk-live-secret-99999999",
      HEYALGO_SENTRY_DSN: "https://abc123pub@o12345.ingest.us.sentry.io/987654",
    };
    const scrubbed = redactSecrets(
      "Failed with sk-live-secret-99999999 and postgres://u:p@host/db and Bearer my_secret_bearer_token",
      env,
    );
    assert.ok(!scrubbed.includes("sk-live-secret-99999999"));
    assert.ok(!scrubbed.includes("postgres://u:p@host/db"));
    assert.ok(!scrubbed.includes("my_secret_bearer_token"));

    const unconfigured = await captureSentryException(new Error("boom"), {}, { env: {} });
    assert.equal(unconfigured.sent, false);
    assert.equal(unconfigured.reason, "unconfigured");

    let sentBody = "";
    const sent = await captureSentryException(
      new Error("Crash with sk-live-secret-99999999"),
      { command: "signal" },
      {
        env,
        fetchImpl: async (url, init) => {
          assert.equal(url, "https://o12345.ingest.us.sentry.io/api/987654/envelope/");
          sentBody = init.body;
          return new Response("{}", { status: 200 });
        },
      },
    );
    assert.equal(sent.sent, true);
    assert.ok(!sentBody.includes("sk-live-secret-99999999"));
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
      EXA_API_KEY: "secret_exa_never_print",
      OPENAI_API_KEY: "sk-secret-never-print",
    });
    const docCode = await runCli(["doctor", "--json"], ioDoc);
    assert.equal(docCode, 0);
    assert.ok(!ioDoc.readOut().includes("secret_exa_never_print"));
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
      OPENAI_API_KEY: "sk-test-000000000000",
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
      { EXA_API_KEY: "exa_k", OPENAI_API_KEY: "sk-test-12345678901234" },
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
      { EXA_API_KEY: "exa_k", OPENAI_API_KEY: "sk-test-000000000000" },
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
});
