import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runCli } from "../src/cli.mjs";
import { codexDoctor, codexInit } from "../src/codex.mjs";
import { analyzeSignals, callChatCompletionsJson, resolveAiApiMode } from "../src/openai.mjs";
import { renderEvalHtml, renderEvalJUnit, renderEvalMarkdown, writeReportFile } from "../src/report.mjs";
import { captureSentryException, scrubValue } from "../src/sentry.mjs";
import { createSignalServer } from "../src/server.mjs";

function captureIo(env = {}, fetchImpl = undefined, extra = {}) {
  let out = "";
  let err = "";
  return {
    env,
    fetchImpl,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    readOut: () => out,
    readErr: () => err,
    ...extra,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("v0.4.0 OpenAI Responses API, Codex helpers, scorecards, and hardening", () => {
  test("resolveAiApiMode defaults to responses for openai, chat for neon or custom OPENAI_BASE_URL, and rejects invalid modes", () => {
    assert.equal(resolveAiApiMode(undefined, "openai", {}), "responses");
    assert.equal(resolveAiApiMode(undefined, "openai", { OPENAI_BASE_URL: "https://proxy.example.com/v1" }), "chat");
    assert.equal(resolveAiApiMode("responses", "openai", { OPENAI_BASE_URL: "https://proxy.example.com/v1" }), "responses");
    assert.equal(resolveAiApiMode(undefined, "neon", {}), "chat");
    assert.equal(resolveAiApiMode("chat", "openai", {}), "chat");
    assert.equal(resolveAiApiMode("responses", "neon", {}), "responses");
    assert.throws(() => resolveAiApiMode("legacy", "openai", {}), /Invalid --api/);
  });

  test("callChatCompletionsJson preserves full multi-turn messages array verbatim", async () => {
    const turns = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "Reply 1" },
      { role: "user", content: "Turn 2" },
    ];
    let sentMessages = null;
    const res = await callChatCompletionsJson(
      { messages: turns, model: "gpt-4.1-mini" },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async (url, init) => {
          assert.equal(url, "https://api.openai.com/v1/chat/completions");
          sentMessages = JSON.parse(init.body).messages;
          return jsonResponse({
            model: "gpt-4.1-mini",
            choices: [{ message: { content: JSON.stringify({ ok: true }) } }],
          });
        },
      },
    );
    assert.deepEqual(sentMessages, turns);
    assert.deepEqual(res.data, { ok: true });
  });

  test("analyzeSignals parses nested output[].content[] Responses API payload, handles refusals, and checks grounding past index 10", async () => {
    // Nested output array (no top-level output_text)
    const nestedRes = await analyzeSignals(
      {
        query: "acme launch",
        evidence: [{ title: "Acme", url: "https://acme.dev/launch", excerpt: "Launched v2" }],
      },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async (url, init) => {
          assert.equal(url, "https://api.openai.com/v1/responses");
          const body = JSON.parse(init.body);
          assert.equal(body.store, false);
          assert.equal(body.text.format.type, "json_schema");
          assert.equal(body.text.format.strict, true);
          assert.equal(init.redirect, "error");
          return jsonResponse({
            model: "gpt-4.1-mini",
            output: [
              {
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "Internal chain of thought (not JSON)" }],
              },
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify({
                      summary: "Acme launched v2.",
                      confidence: 0.94,
                      recommendedAction: "Send launch congratulations.",
                      signals: [
                        {
                          title: "Acme v2 launch",
                          category: "launch",
                          urgency: "high",
                          evidenceUrl: "https://acme.dev/launch",
                          reason: "Official blog announcement.",
                        },
                      ],
                    }),
                  },
                ],
              },
            ],
          });
        },
      },
    );
    assert.equal(nestedRes.api, "responses");
    assert.equal(nestedRes.signals.length, 1);
    assert.equal(nestedRes.confidence, 0.94);

    // Incomplete, failed, and refused Responses API outputs redact echoed credentials before throwing
    const syntheticEchoKey = ["fixture", "echo", "cred", "99887766"].join("-");
    await assert.rejects(
      () =>
        analyzeSignals(
          { query: "truncated", evidence: [{ title: "Doc", url: "https://acme.dev/doc", excerpt: "text" }] },
          {
            env: { OPENAI_API_KEY: syntheticEchoKey },
            fetchImpl: async () =>
              jsonResponse({
                model: "gpt-4.1-mini",
                status: "incomplete",
                incomplete_details: { reason: `max_output_tokens for ${syntheticEchoKey}` },
                output_text: '{"summary":"cut',
              }),
          },
        ),
      (err) => {
        assert.match(err.message, /incomplete output \(max_output_tokens/);
        assert.ok(!err.message.includes(syntheticEchoKey));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    await assert.rejects(
      () =>
        analyzeSignals(
          { query: "failed", evidence: [{ title: "Doc", url: "https://acme.dev/doc", excerpt: "text" }] },
          {
            env: { OPENAI_API_KEY: syntheticEchoKey },
            fetchImpl: async () =>
              jsonResponse({
                model: "gpt-4.1-mini",
                status: "failed",
                error: { message: `backend error with ${syntheticEchoKey}` },
              }),
          },
        ),
      (err) => {
        assert.match(err.message, /failed status/);
        assert.ok(!err.message.includes(syntheticEchoKey));
        return true;
      },
    );

    // Explicit model refusal surfaces clean redacted error
    await assert.rejects(
      () =>
        analyzeSignals(
          { query: "restricted", evidence: [{ title: "Doc", url: "https://acme.dev/doc", excerpt: "text" }] },
          {
            env: { OPENAI_API_KEY: syntheticEchoKey },
            fetchImpl: async () =>
              jsonResponse({
                model: "gpt-4.1-mini",
                output: [
                  {
                    type: "message",
                    content: [{ type: "refusal", refusal: `Cannot fulfill for ${syntheticEchoKey}` }],
                  },
                ],
              }),
          },
        ),
      (err) => {
        assert.match(err.message, /Model refused structured output request/);
        assert.ok(!err.message.includes(syntheticEchoKey));
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );

    // Full-array grounding check catches fabricated URL at index 11 (> 10)
    const tenGoodSignals = Array.from({ length: 10 }, (_, idx) => ({
      title: `Real signal ${idx + 1}`,
      category: "launch",
      urgency: "medium",
      evidenceUrl: "https://acme.dev/launch",
      reason: "Verified.",
    }));
    const fullCheckRes = await analyzeSignals(
      {
        query: "acme",
        evidence: [{ title: "Acme", url: "https://acme.dev/launch", excerpt: "Launched v2" }],
      },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async () =>
          jsonResponse({
            model: "gpt-4.1-mini",
            output_text: JSON.stringify({
              summary: "Untrusted summary with unverified 11th signal",
              confidence: 1.0,
              recommendedAction: "Untrusted action",
              signals: [
                ...tenGoodSignals,
                {
                  title: "Fabricated 11th signal",
                  category: "funding",
                  urgency: "high",
                  evidenceUrl: "https://fabricated.invalid/round",
                  reason: "Not in supplied evidence.",
                },
              ],
            }),
          }),
      },
    );
    assert.equal(fullCheckRes.discardedUnverifiedSignals, 1);
    assert.equal(fullCheckRes.signals.length, 10);
    assert.ok(fullCheckRes.confidence < 1.0);
    assert.ok(!fullCheckRes.summary.includes("Untrusted summary"));
  });

  test("analyzeSignals supports explicit --api chat fallback for OpenAI-compatible gateways", async () => {
    let seenUrl = "";
    const res = await analyzeSignals(
      {
        query: "acme",
        api: "chat",
        evidence: [{ title: "Acme", url: "https://acme.dev/a", excerpt: "news" }],
      },
      {
        env: { OPENAI_API_KEY: "fixture-openai-key" },
        fetchImpl: async (url) => {
          seenUrl = String(url);
          return jsonResponse({
            model: "gpt-4.1-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Acme news.",
                    confidence: 0.8,
                    recommendedAction: "Monitor.",
                    signals: [{ title: "News", category: "other", urgency: "low", evidenceUrl: "https://acme.dev/a", reason: "Mentioned." }],
                  }),
                },
              },
            ],
          });
        },
      },
    );
    assert.equal(seenUrl, "https://api.openai.com/v1/chat/completions");
    assert.equal(res.api, "chat");
  });

  test("codex doctor & codex init inspect config safely and scaffold non-destructively", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "heyalgo-codex-"));
    try {
      const fakeHome = join(tmp, "home");
      const fakeRepo = join(tmp, "repo");
      mkdirSync(join(fakeHome, ".codex"), { recursive: true });
      mkdirSync(fakeRepo, { recursive: true });
      writeFileSync(
        join(fakeHome, ".codex", "config.toml"),
        '[mcp_servers.exa]\nurl = "https://mcp.exa.ai/mcp"\n[mcp_servers.heyalgo]\nurl = "https://app.heyalgo.ai/api/mcp"\n',
      );

      const doc = codexDoctor({
        env: { OPENAI_API_KEY: "fixture-secret-key-never-leak", EXA_API_KEY: "fixture-exa" },
        cwd: fakeRepo,
        home: fakeHome,
        exec: () => "codex-cli 0.120.0\n",
      });
      assert.equal(doc.codexCli.installed, true);
      assert.equal(doc.codexCli.version, "codex-cli 0.120.0");
      assert.equal(doc.codexConfig.exists, true);
      assert.equal(doc.codexConfig.hasExaMcp, true);
      assert.equal(doc.codexConfig.hasHeyalgoMcp, true);
      assert.equal(doc.repository.hasAgentsMd, false);
      assert.ok(!JSON.stringify(doc).includes("fixture-secret-key-never-leak"));

      // First init writes AGENTS.md + .codex/eval-suite.json + workflow
      const firstInit = codexInit({ cwd: fakeRepo, includeWorkflow: true });
      assert.equal(firstInit.files.length, 3);
      assert.ok(firstInit.files.every((f) => f.status === "written"));
      assert.ok(existsSync(join(fakeRepo, "AGENTS.md")));
      assert.ok(existsSync(join(fakeRepo, ".codex", "eval-suite.json")));
      assert.ok(existsSync(join(fakeRepo, ".github", "workflows", "heyalgo-evals.yml")));

      // Second init without --force skips existing files cleanly
      writeFileSync(join(fakeRepo, "AGENTS.md"), "# Custom AGENTS.md\n");
      const secondInit = codexInit({ cwd: fakeRepo, includeWorkflow: true });
      assert.ok(secondInit.files.every((f) => f.status === "skipped"));
      assert.equal(readFileSync(join(fakeRepo, "AGENTS.md"), "utf8"), "# Custom AGENTS.md\n");

      // CLI codex doctor & codex init --force work via runCli
      const ioDoc = captureIo({ OPENAI_API_KEY: "fixture-k" }, undefined, {
        cwd: fakeRepo,
        home: fakeHome,
        exec: () => { throw new Error("ENOENT"); },
      });
      assert.equal(await runCli(["codex", "doctor", "--json"], ioDoc), 0);
      const parsedDoc = JSON.parse(ioDoc.readOut());
      assert.equal(parsedDoc.codexCli.installed, false);
      assert.equal(parsedDoc.repository.hasAgentsMd, true);

      const ioInit = captureIo({}, undefined, { cwd: fakeRepo });
      assert.equal(await runCli(["codex", "init", "--force", "--json"], ioInit), 0);
      const parsedInit = JSON.parse(ioInit.readOut());
      assert.equal(parsedInit.files.length, 2);
      assert.ok(parsedInit.files.every((f) => f.status === "written"));

      // Dangling symlink attack is refused even with --force
      const symlinkRepo = join(tmp, "symlink-repo");
      const outsideTarget = join(tmp, "outside-pwned.md");
      mkdirSync(symlinkRepo, { recursive: true });
      symlinkSync(outsideTarget, join(symlinkRepo, "AGENTS.md"));
      assert.throws(
        () => codexInit({ cwd: symlinkRepo, force: true }),
        /Refusing to write through symlink/,
      );
      assert.equal(existsSync(outsideTarget), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("JUnit reports preserve counts, latency, failure text and judge scores with XML escaping", () => {
    const xml = renderEvalJUnit({
      suite: "Suite <&> \"' 🎉",
      cases: [
        { id: 'case "<&>\x00', passed: false, latencyMs: 125, failures: ["Failure <&> \"'\nnext\u0001"], judge: { overall: 87 } },
        { id: "passing", passed: true, latencyMs: 375 },
      ],
    }, { generatedAt: "2026-12-24T00:00:00Z" });
    assert.match(xml, /tests="2" failures="1" errors="0" time="0.500"/);
    assert.match(xml, /name="Suite &lt;&amp;&gt; &quot;&#39; 🎉"/);
    assert.match(xml, /name="case &quot;&lt;&amp;&gt;�" time="0.125"/);
    assert.ok(xml.includes('<failure message="Failure &lt;&amp;&gt; &quot;&#39;&#10;next�">Failure &lt;&amp;&gt; &quot;&#39;&#10;next�</failure>'));
    assert.ok(xml.includes("<system-out>LLM Judge score: 87/100</system-out>"));
    assert.match(xml, /name="passing" time="0.375"/);
    assert.equal((xml.match(/<failure /g) || []).length, 1);
    assert.ok(!xml.includes("\x00") && !xml.includes("\u0001"));
  });

  test("eval scorecards escape XSS/Markdown, and CLI writes --markdown and --html even when eval fails", async () => {
    const sampleReport = {
      suite: 'Eval <script>alert(1)</script> | Pipe ![img](https://evil.invalid/x) `code`',
      totalCases: 1,
      passed: 0,
      failed: 1,
      passRate: 0,
      p50LatencyMs: 120,
      p95LatencyMs: 120,
      totalCostDollars: 0.005,
      judge: { provider: "openai", api: "responses", model: "gpt-4.1-mini", avgScore: 85 },
      cases: [
        {
          id: "xss-case",
          mode: "search",
          passed: false,
          resultCount: 0,
          latencyMs: 120,
          failures: ["Expected >= 1 result <img onerror=alert(1)>"],
          judge: { overall: 85, relevance: 85, freshness: 85, actionability: 85, rationale: "Line 1\rLine 2 | [link](https://evil.invalid)" },
        },
      ],
    };

    const md = renderEvalMarkdown(sampleReport, { generatedAt: "2026-12-24T00:00:00Z" });
    assert.match(md, /\\\| Pipe/);
    assert.match(md, /\\!\\\[img\\\]/);
    assert.match(md, /\\<script\\>/);
    assert.match(md, /\\\[link\\\]/);
    assert.match(md, /gpt-4\.1-mini via responses/);
    assert.ok(!md.includes("\r"));
    assert.ok(!md.includes("Line 1\nLine 2"));

    const html = renderEvalHtml(sampleReport, { generatedAt: "2026-12-24T00:00:00Z" });
    assert.ok(!html.includes("<script>alert(1)</script>"));
    assert.ok(!html.includes("<img onerror=alert(1)>"));
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

    const tmp = mkdtempSync(join(tmpdir(), "heyalgo-report-"));
    try {
      const mdPath = join(tmp, "out", "scorecard.md");
      const htmlPath = join(tmp, "out", "scorecard.html");
      const junitPath = join(tmp, "out", "scorecard.xml");
      const io = captureIo(
        { EXA_API_KEY: "exa_k" },
        async () => jsonResponse({ results: [] }),
      );
      // Fails deterministic minResults assertion, yet MUST still write both scorecards before exiting 1
      const exitCode = await runCli(["exa", "eval", "--markdown", mdPath, "--html", htmlPath, "--junit", junitPath, "--json"], io);
      assert.equal(exitCode, 1);
      assert.ok(existsSync(mdPath));
      assert.ok(existsSync(htmlPath));
      assert.ok(existsSync(junitPath));
      assert.match(readFileSync(junitPath, "utf8"), /<failure message=/);
      assert.equal(JSON.parse(io.readOut()).reports.junit, junitPath);
      assert.match(readFileSync(mdPath, "utf8"), /Case Breakdown/);
      assert.match(readFileSync(htmlPath, "utf8"), /<!doctype html>/);

      // Action-style --flag=value and bare -- positional suite path work end-to-end
      const customSuite = join(tmp, "suite.json");
      const actionMd = join(tmp, "action-scorecard.md");
      const actionJUnit = join(tmp, "action-scorecard.xml");
      writeFileSync(
        customSuite,
        JSON.stringify({ name: "Action Suite", cases: [{ id: "a1", mode: "search", query: "exa", minResults: 1 }] }),
      );
      const ioAction = captureIo(
        { EXA_API_KEY: "exa_k" },
        async () => jsonResponse({ results: [{ title: "Exa", url: "https://exa.ai/", highlights: ["ok"] }] }),
      );
      const actionCode = await runCli(["exa", "eval", `--markdown=${actionMd}`, `--junit=${actionJUnit}`, "--", customSuite], ioAction);
      assert.equal(actionCode, 0, ioAction.readErr());
      assert.ok(existsSync(actionMd));
      assert.match(readFileSync(actionJUnit, "utf8"), /failures="0"/);

      // writeReportFile refuses existing symlink, dangling symlink, and symlinked parent directory
      const outside = join(tmp, "outside-target.txt");
      writeFileSync(outside, "DO_NOT_TOUCH");
      const existingLink = join(tmp, "existing-link.md");
      symlinkSync(outside, existingLink);
      assert.throws(() => writeReportFile(existingLink, "pwned"), /Refusing to write report through symlink/);
      assert.equal(readFileSync(outside, "utf8"), "DO_NOT_TOUCH");

      const danglingTarget = join(tmp, "dangling-target.txt");
      const danglingLink = join(tmp, "dangling-link.md");
      symlinkSync(danglingTarget, danglingLink);
      assert.throws(() => writeReportFile(danglingLink, "pwned"), /Refusing to write report through symlink/);
      assert.equal(existsSync(danglingTarget), false);

      const outsideDir = join(tmp, "outside-dir");
      mkdirSync(join(outsideDir, "deep"), { recursive: true });
      const linkedDir = join(tmp, "..reports", "linked-dir");
      mkdirSync(join(tmp, "..reports"), { recursive: true });
      symlinkSync(outsideDir, linkedDir);
      assert.throws(
        () => writeReportFile(join(linkedDir, "deep", "nested.md"), "pwned"),
        /Refusing to write report through symlink/,
      );
      assert.equal(existsSync(join(outsideDir, "deep", "nested.md")), false);

      // Legitimate dot-prefixed directory without symlinks works cleanly
      const dotDirReport = join(tmp, "..reports", "real-sub", "ok.md");
      writeReportFile(dotDirReport, "# ok\n");
      assert.equal(readFileSync(dotDirReport, "utf8"), "# ok\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Sentry recursively scrubs nested objects/arrays and CLI skips Sentry on user-input errors", async () => {
    const syntheticKey = ["sk", "nested", "secret", "1234567890"].join("-");
    const env = {
      OPENAI_API_KEY: syntheticKey,
      HEYALGO_SENTRY_DSN: "https://pub@o1.ingest.sentry.io/123",
    };

    const cyclic = { ok: true };
    cyclic.self = cyclic;
    const sharedDag = { tag: "shared-node" };
    const nestedErr = new Error(`boom ${syntheticKey}`);
    nestedErr.name = `CustomErr_${syntheticKey}`;
    const scrubbed = scrubValue(
      {
        nested: {
          list: [`leak ${syntheticKey}`, { token: "raw-bearer-tok", openaiApiKey: "raw-camel-key", userToken: "raw-user-tok", ok: true }],
          dbUrl: "postgresql://u:pw@host/db",
          err: nestedErr,
        },
        sharedA: sharedDag,
        sharedB: sharedDag,
        cyclic,
      },
      env,
    );
    assert.ok(!JSON.stringify(scrubbed).includes(syntheticKey));
    assert.ok(!JSON.stringify(scrubbed).includes("raw-bearer-tok"));
    assert.ok(!JSON.stringify(scrubbed).includes("raw-camel-key"));
    assert.ok(!JSON.stringify(scrubbed).includes("raw-user-tok"));
    assert.ok(!JSON.stringify(scrubbed).includes("postgresql://u:pw"));
    assert.equal(scrubbed.nested.list[1].token, "[REDACTED]");
    assert.equal(scrubbed.nested.list[1].openaiApiKey, "[REDACTED]");
    assert.equal(scrubbed.nested.list[1].userToken, "[REDACTED]");
    assert.equal(scrubbed.nested.list[1].ok, true);
    assert.match(scrubbed.nested.err.name, /REDACTED/);
    assert.deepEqual(scrubbed.sharedA, { tag: "shared-node" });
    assert.deepEqual(scrubbed.sharedB, { tag: "shared-node" });
    assert.equal(scrubbed.cyclic.self, "[Circular]");

    let sentryCalls = 0;
    await captureSentryException(
      new Error("boom"),
      {
        nested: { deep: [`token ${syntheticKey}`] },
        credentials: [{ value: "opaque-nested-cred" }],
        cookies: ["opaque-session-cookie"],
      },
      {
        env,
        fetchImpl: async (_url, init) => {
          sentryCalls++;
          assert.ok(!init.body.includes(syntheticKey));
          assert.ok(!init.body.includes("opaque-nested-cred"));
          assert.ok(!init.body.includes("opaque-session-cookie"));
          return new Response("{}", { status: 200 });
        },
      },
    );
    assert.equal(sentryCalls, 1);

    // CLI user-input error (missing/invalid flag) must NOT trigger Sentry
    let cliSentryCalls = 0;
    const ioUserErr = captureIo(
      { HEYALGO_SENTRY_DSN: "https://pub@o1.ingest.sentry.io/123" },
      async () => {
        cliSentryCalls++;
        return new Response("{}", { status: 200 });
      },
    );
    assert.equal(await runCli(["signal", "analyze", "q", "--gateway", "bad"], ioUserErr), 1);
    assert.equal(cliSentryCalls, 0);
  });

  test("server supports HEYALGO_HIDE_HEALTH_DETAILS=true and returns 503 on server env misconfiguration", async () => {
    let sentryReported = false;
    const srv = createSignalServer(
      { version: "0.4.0" },
      {
        env: {
          HEYALGO_SERVER_TOKEN: "tok_secret",
          HEYALGO_HIDE_HEALTH_DETAILS: "true",
          HEYALGO_SENTRY_DSN: "https://pub@o1.ingest.sentry.io/55",
          // Deliberately omit EXA_API_KEY and OPENAI_API_KEY
        },
        fetchImpl: async (url) => {
          if (String(url).includes("/api/55/envelope/")) {
            sentryReported = true;
            return new Response("{}", { status: 200 });
          }
          return jsonResponse({ error: "unexpected" }, 404);
        },
      },
    );
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      // Public /health omits integrations when HEYALGO_HIDE_HEALTH_DETAILS=true
      const publicHealth = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json());
      assert.equal(publicHealth.ok, true);
      assert.equal("integrations" in publicHealth, false);

      // Authenticated /health includes integrations
      const authedHealth = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: "Bearer tok_secret" },
      }).then((r) => r.json());
      assert.equal(authedHealth.integrations.serverTokenConfigured, true);

      // Public / omits integration table
      const publicHtml = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
      assert.match(publicHtml, /HEYALGO_HIDE_HEALTH_DETAILS=true/);

      // Invalid client api mode -> 400 (NOT 503)
      const badApi = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_secret" },
        body: JSON.stringify({ query: "acme", api: "bogus" }),
      });
      assert.equal(badApi.status, 400);
      assert.equal(sentryReported, false);

      // Missing server OPENAI_API_KEY -> 503 and reported to Sentry
      const missingOpenAi = await fetch(`http://127.0.0.1:${port}/api/analyze`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_secret" },
        body: JSON.stringify({ query: "acme" }),
      });
      assert.equal(missingOpenAi.status, 503);
      assert.equal(sentryReported, true);

      // Missing server EXA_API_KEY on /api/search -> 503
      const missingExa = await fetch(`http://127.0.0.1:${port}/api/search`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: "Bearer tok_secret" },
        body: JSON.stringify({ query: "acme" }),
      });
      assert.equal(missingExa.status, 503);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
