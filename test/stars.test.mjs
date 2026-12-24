import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runCli } from "../src/cli.mjs";
import { fetchStargazers, parseLastPageFromLink } from "../src/stars/github.mjs";
import { buildStarsReport, renderStarsMarkdown, renderStarsTable } from "../src/stars/render.mjs";
import { cleanText, mdEscape, parseGitHubRepo, parseSinceWindow, redactTokens, safeHost, slackEscape } from "../src/stars/sanitize.mjs";
import { SCORING_VERSION, scoreStargazer, sortScoredStargazers } from "../src/stars/score.mjs";
import { buildSlackDigestPayload, postSlackDigest, validateSlackWebhook } from "../src/stars/slack.mjs";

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

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("heyalgo stars — repo parsing, window parsing, and sanitization", () => {
  test("parseGitHubRepo accepts shorthand and canonical GitHub URLs and rejects unsafe inputs", () => {
    assert.deepEqual(parseGitHubRepo("algominds-ai/heyalgo-cli"), {
      owner: "algominds-ai",
      repo: "heyalgo-cli",
      fullName: "algominds-ai/heyalgo-cli",
      url: "https://github.com/algominds-ai/heyalgo-cli",
    });
    assert.equal(parseGitHubRepo("https://www.github.com/algominds-ai/heyalgo-cli.git").fullName, "algominds-ai/heyalgo-cli");
    assert.equal(parseGitHubRepo("https://github.com/algominds-ai/heyalgo-cli/").fullName, "algominds-ai/heyalgo-cli");
    assert.equal(parseGitHubRepo("github.com/algominds-ai/heyalgo-cli").fullName, "algominds-ai/heyalgo-cli");

    for (const bad of [
      "",
      "http://github.com/a/b",
      "https://gitlab.com/a/b",
      "https://github.com.evil.com/a/b",
      "https://evil.com/github.com/a/b",
      "https://user@github.com/a/b",
      "https://github.com:443/a/b",
      "https://github.com/a/b?foo=1",
      "https://github.com/a/b/tree/main",
      "a/..",
      "a/.",
      `${"a".repeat(40)}/repo`,
      "javascript:alert(1)/x",
    ]) {
      assert.throws(() => parseGitHubRepo(bad), `expected reject for ${bad}`);
    }
  });

  test("parseSinceWindow supports relative hours/days and ISO dates and rejects invalid/future dates", () => {
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    const w24 = parseSinceWindow("24h", now);
    assert.equal(w24.cutoffMs, now - 24 * 3600 * 1000);
    const w7d = parseSinceWindow("7d", now);
    assert.equal(w7d.cutoffMs, now - 7 * 86400 * 1000);
    const wIso = parseSinceWindow("2026-12-01", now);
    assert.equal(wIso.cutoffIso, "2026-12-01T00:00:00.000Z");

    assert.throws(() => parseSinceWindow("0d", now), /Invalid --since/);
    assert.throws(() => parseSinceWindow("999d", now), /Invalid --since/);
    assert.throws(() => parseSinceWindow("2026-02-30", now), /Invalid --since date/);
    assert.throws(() => parseSinceWindow("2027-01-01", now), /future/);
    assert.throws(() => parseSinceWindow("yesterday", now), /Invalid --since/);
  });

  test("cleanText, mdEscape, slackEscape, and safeHost neutralize ANSI, bidi, mentions, links, and broadcasts", () => {
    const hostile = "\x1b[31mEvil\x1b[0m \u202eAdmin\u202c | [click](https://evil.invalid) @octocat #42 <!channel> <https://evil.invalid|free>";
    const cleaned = cleanText(hostile, 160);
    assert.ok(!cleaned.includes("\x1b"));
    assert.ok(!cleaned.includes("\u202e"));

    const md = mdEscape(hostile, 200);
    assert.ok(!md.includes("\x1b"));
    assert.match(md, /&#64;octocat/);
    assert.match(md, /&#35;42/);
    assert.match(md, /\\\|/);
    assert.match(md, /\\\[click\\\]/);

    const sl = slackEscape(hostile, 200);
    assert.ok(!sl.includes("<!channel>"));
    assert.ok(!sl.includes("<https://evil.invalid"));
    assert.ok(sl.includes("free"));

    assert.equal(safeHost("https://acme.dev/about"), "acme.dev");
    assert.equal(safeHost("acme.dev"), "acme.dev");
    assert.equal(safeHost("javascript:alert(1)"), null);
    assert.equal(safeHost("http://localhost:3000"), null);
    assert.equal(safeHost("https://127.0.0.1/x"), null);
  });

  test("redactTokens removes explicit secrets, GitHub PATs, and Slack webhook URLs", () => {
    const fakeGh = ["ghp", "1234567890abcdef123456"].join("_");
    const fakeHook = ["https://hooks.slack.com/services/T111/B222", "SecretToken999"].join("/");
    const text = `Failed token=${fakeGh} hook=${fakeHook}`;
    const out = redactTokens(text, [fakeGh, fakeHook]);
    assert.ok(!out.includes(fakeGh));
    assert.ok(!out.includes("SecretToken999"));
    assert.match(out, /\[REDACTED\]/);
  });
});

describe("heyalgo stars — deterministic scoring engine", () => {
  const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);

  test("scores founder, staff engineer, bot, empty, and fresh accounts deterministically", () => {
    const founder = scoreStargazer(
      {
        login: "alex-founder",
        name: "Alex Chen",
        company: "@acme-ai",
        bio: "Co-Founder & CTO building developer tools",
        websiteUrl: "https://acme.dev",
        twitterUsername: "alexchen",
        followers: 420,
        publicRepos: 22,
        createdAt: "2020-04-01T00:00:00Z",
        starredAt: "2026-12-23T18:00:00Z",
      },
      { nowMs: fixedNow },
    );
    assert.equal(founder.tier, "hot");
    assert.ok(founder.score >= 80);

    const staff = scoreStargazer(
      {
        login: "sam-staff",
        name: "Sam Patel",
        company: "Stripe",
        bio: "Staff Engineer working on infra",
        websiteUrl: "https://www.linkedin.com/in/sampatel",
        followers: 80,
        publicRepos: 10,
        createdAt: "2019-01-01T00:00:00Z",
        starredAt: "2026-12-23T15:00:00Z",
      },
      { nowMs: fixedNow },
    );
    assert.equal(staff.tier, "warm");
    assert.ok(staff.score >= 45 && staff.score < 80);

    const bot = scoreStargazer(
      { login: "dependabot[bot]", type: "Bot", company: "@github", bio: "Founder bot", followers: 9999 },
      { nowMs: fixedNow },
    );
    assert.equal(bot.score, 0);
    assert.equal(bot.tier, "cold");
    assert.deepEqual(bot.reasons, ["Bot account"]);

    const emptyFresh = scoreStargazer(
      { login: "freshuser1", createdAt: "2026-12-20T00:00:00Z", starredAt: "2026-12-23T12:00:00Z" },
      { nowMs: fixedNow },
    );
    assert.equal(emptyFresh.score, 0);
    assert.equal(emptyFresh.tier, "cold");

    const sorted = sortScoredStargazers([emptyFresh, staff, founder, bot]);
    assert.deepEqual(
      sorted.map((s) => s.login),
      ["alex-founder", "sam-staff", "freshuser1", "dependabot[bot]"],
    );
    assert.equal(SCORING_VERSION, 1);
  });
});

describe("heyalgo stars — GitHub GraphQL/REST fetching, rate limits, Slack, and CLI integration", () => {
  test("GraphQL path fetches hydrated stargazers without querying email and stops at since cutoff", async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);
    let capturedQuery = "";
    const fakeToken = ["fixture", "gh", "tok", "12345"].join("_");
    const result = await fetchStargazers(
      { repo: "algominds-ai/heyalgo-cli", since: "24h", limit: 10 },
      {
        env: { GITHUB_TOKEN: fakeToken },
        nowMs: fixedNow,
        fetchImpl: async (url, init) => {
          assert.equal(url, "https://api.github.com/graphql");
          assert.equal(init.redirect, "error");
          const body = JSON.parse(init.body);
          capturedQuery = body.query;
          return jsonResponse(
            {
              data: {
                repository: {
                  stargazerCount: 150,
                  stargazers: {
                    pageInfo: { hasNextPage: true, endCursor: "c1" },
                    edges: [
                      {
                        starredAt: "2026-12-24T10:00:00Z",
                        node: {
                          __typename: "User",
                          login: "maya-cto",
                          name: "Maya Lin",
                          company: "@northstar",
                          bio: "CTO building AI agents",
                          websiteUrl: "https://northstar.dev",
                          twitterUsername: "mayalin",
                          location: "London",
                          createdAt: "2021-01-01T00:00:00Z",
                          followers: { totalCount: 300 },
                          repositories: { totalCount: 14 },
                        },
                      },
                      {
                        starredAt: "2026-12-20T00:00:00Z", // outside 24h cutoff
                        node: { __typename: "User", login: "older-user" },
                      },
                    ],
                  },
                },
              },
            },
            200,
            { "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000" },
          );
        },
      },
    );

    assert.equal(result.mode, "graphql");
    assert.equal(result.partial, false);
    assert.equal(result.profiles.length, 1);
    assert.equal(result.profiles[0].login, "maya-cto");
    assert.ok(!/\bemail\b/.test(capturedQuery), "GraphQL query must never request email");
  });

  test("REST fallback parses Link rel=last, walks backwards, strips email, caps hydrate, and handles rate-limit reserve with exit 2", async () => {
    assert.equal(
      parseLastPageFromLink('<https://api.github.com/repos/a/b/stargazers?per_page=100&page=2>; rel="next", <https://api.github.com/repos/a/b/stargazers?per_page=100&page=5>; rel="last"'),
      5,
    );

    const seenUrls = [];
    const mockFetch = async (url, init) => {
      seenUrls.push(String(url));
      assert.equal(init.redirect, "error");
      const s = String(url);
      if (s.includes("/stargazers?per_page=100&page=1")) {
        return jsonResponse(
          [{ starred_at: "2026-11-01T00:00:00Z", user: { login: "old1", type: "User" } }],
          200,
          {
            link: '<https://api.github.com/repos/a/b/stargazers?per_page=100&page=2>; rel="last"',
            "x-ratelimit-remaining": "10",
            "x-ratelimit-limit": "60",
          },
        );
      }
      if (s.includes("/stargazers?per_page=100&page=2")) {
        return jsonResponse(
          [
            { starred_at: "2026-12-23T01:00:00Z", user: { login: "new1", type: "User" } },
            { starred_at: "2026-12-24T01:00:00Z", user: { login: "new2", type: "User" } },
          ],
          200,
          { "x-ratelimit-remaining": "6", "x-ratelimit-limit": "60" },
        );
      }
      if (s.endsWith("/users/new2")) {
        return jsonResponse(
          {
            login: "new2",
            type: "User",
            name: "Jordan Founder",
            company: "@acme",
            bio: "Founder & CEO",
            blog: "https://acme.dev",
            email: "private-never-export@acme.dev",
            followers: 250,
            public_repos: 12,
            created_at: "2020-01-01T00:00:00Z",
          },
          200,
          { "x-ratelimit-remaining": "4", "x-ratelimit-limit": "60" }, // triggers reserve (<= 5) before new1
        );
      }
      return jsonResponse({ message: "unexpected" }, 404);
    };

    const io = captureIo({}, mockFetch, { nowMs: Date.UTC(2026, 11, 24, 12, 0, 0) });
    const code = await runCli(["stars", "a/b", "--limit", "2", "--hydrate", "2", "--json"], io);
    assert.equal(code, 2, "partial rate-limited result must exit 2");
    const out = io.readOut();
    assert.ok(!out.includes("private-never-export@acme.dev"), "email must never appear in output");
    const parsed = JSON.parse(out);
    assert.equal(parsed.partial, true);
    assert.equal(parsed.mode, "rest");
    assert.equal(parsed.stargazers[0].login, "new2");
    assert.ok(seenUrls.some((u) => u.includes("page=2")));
  });

  test("handles 429 single retry, 404 message, and moved-repo redirect error", async () => {
    let tries = 0;
    const retried = await fetchStargazers(
      { repo: "a/b", limit: 1, hydrate: 0 },
      {
        env: {},
        sleepImpl: async () => {},
        maxRetryDelayMs: 1,
        fetchImpl: async () => {
          tries++;
          if (tries === 1) return jsonResponse({ message: "secondary rate limit" }, 429, { "retry-after": "1" });
          return jsonResponse([{ starred_at: "2026-12-24T00:00:00Z", user: { login: "u1" } }], 200);
        },
      },
    );
    assert.equal(tries, 2);
    assert.equal(retried.profiles.length, 1);

    await assert.rejects(
      () => fetchStargazers({ repo: "a/missing", source: "stargazers" }, { env: {}, fetchImpl: async () => jsonResponse({}, 404) }),
      /not found \(404\)/,
    );

    // Auto mode falls back gracefully to public forks & issues when GitHub restricts third-party /stargazers
    const autoFallback = await fetchStargazers(
      { repo: "other/popular", limit: 5, hydrate: 1 },
      {
        env: { GITHUB_TOKEN: "fixture_tok" },
        fetchImpl: async (url) => {
          const s = String(url);
          if (s === "https://api.github.com/graphql") {
            return jsonResponse({
              data: {
                repository: {
                  stargazerCount: 2500,
                  stargazers: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
                },
              },
            });
          }
          if (s.includes("/forks?")) {
            return jsonResponse([
              { created_at: "2026-12-24T01:00:00Z", owner: { login: "fork-founder", type: "User" } },
            ]);
          }
          if (s.includes("/issues?")) {
            return jsonResponse([]);
          }
          if (s.endsWith("/users/fork-founder")) {
            return jsonResponse({
              login: "fork-founder",
              type: "User",
              name: "Fork Founder",
              company: "@forkco",
              bio: "Founder & CEO",
              blog: "https://forkco.dev",
              followers: 120,
              created_at: "2020-01-01T00:00:00Z",
            });
          }
          return jsonResponse({}, 404);
        },
      },
    );
    assert.equal(autoFallback.mode, "rest-community");
    assert.equal(autoFallback.profiles.length, 1);
    assert.equal(autoFallback.profiles[0].login, "fork-founder");
    assert.match(autoFallback.warnings[0], /restricts stargazer lists/i);

    await assert.rejects(
      () =>
        fetchStargazers(
          { repo: "a/moved" },
          {
            env: {},
            fetchImpl: async () => {
              throw new TypeError("fetch failed: unexpected redirect");
            },
          },
        ),
      /moved or redirected/,
    );
  });

  test("validateSlackWebhook enforces strict hooks.slack.com URL and postSlackDigest redacts URL on error", async () => {
    const validHook = ["https://hooks.slack.com/services", "T01234ABC", "B01234DEF", "SecretToken123456"].join("/");
    assert.equal(validateSlackWebhook(validHook), validHook);

    for (const bad of [
      "",
      "http://hooks.slack.com/services/T1/B2/tok",
      "https://evil.com/services/T1/B2/tok",
      "https://hooks.slack.com.evil.com/services/T1/B2/tok",
      "https://hooks.slack.com:443/services/T1/B2/tok",
      "https://u:p@hooks.slack.com/services/T1/B2/tok",
      "https://hooks.slack.com/services/T1/B2/tok?x=1",
      "https://hooks.slack.com/services/T1/B2/tok#frag",
      "https://hooks.slack.com/other/T1/B2/tok",
    ]) {
      assert.throws(() => validateSlackWebhook(bad), `expected webhook reject for ${bad}`);
    }

    await assert.rejects(
      () =>
        postSlackDigest(
          { text: "hi", blocks: [] },
          {
            env: { SLACK_WEBHOOK_URL: validHook },
            fetchImpl: async (_url, init) => {
              assert.equal(init.redirect, "error");
              return new Response(`Denied for ${validHook}`, { status: 500 });
            },
          },
        ),
      (err) => {
        assert.match(err.message, /HTTP 500/);
        assert.ok(!err.message.includes("SecretToken123456"));
        assert.match(err.message, /REDACTED/);
        return true;
      },
    );
  });

  test("CLI stars renders table/md, writes symlink-safe --out & --markdown, and supports --slack-dry-run", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "heyalgo-stars-"));
    try {
      const mdPath = join(tmp, "stars.md");
      const mockFetch = async () =>
        jsonResponse({
          data: {
            repository: {
              stargazerCount: 12,
              stargazers: {
                pageInfo: { hasNextPage: false, endCursor: null },
                edges: [
                  {
                    starredAt: "2026-12-24T01:00:00Z",
                    node: {
                      __typename: "User",
                      login: "nina-founder",
                      name: "Nina | Founder",
                      company: "@acme",
                      bio: "Co-founder <!channel> @everyone #99",
                      websiteUrl: "https://acme.dev",
                      twitterUsername: "nina",
                      createdAt: "2020-01-01T00:00:00Z",
                      followers: { totalCount: 150 },
                      repositories: { totalCount: 8 },
                    },
                  },
                ],
              },
            },
          },
        });

      const io = captureIo({ GITHUB_TOKEN: "fixture_tok_999" }, mockFetch, {
        nowMs: Date.UTC(2026, 11, 24, 12, 0, 0),
      });
      const code = await runCli(
        ["stars", "algominds-ai/heyalgo-cli", "--format", "table", "--markdown", mdPath],
        io,
      );
      assert.equal(code, 0, io.readErr());
      assert.match(io.readOut(), /nina-founder/);
      assert.match(io.readOut(), /heyalgo\.ai\/open-source/);
      assert.ok(!io.readOut().includes("fixture_tok_999"));

      const mdText = readFileSync(mdPath, "utf8");
      assert.match(mdText, /Stargazer Signal Report/);
      assert.match(mdText, /&#64;acme/);
      assert.ok(!mdText.includes("#99 "));

      // Slack dry run outputs Block Kit payload without posting
      const ioDry = captureIo({ GITHUB_TOKEN: "fixture_tok_999" }, mockFetch, {
        nowMs: Date.UTC(2026, 11, 24, 12, 0, 0),
      });
      assert.equal(await runCli(["stars", "algominds-ai/heyalgo-cli", "--slack-dry-run"], ioDry), 0);
      const slackPayload = JSON.parse(ioDry.readOut());
      assert.equal(slackPayload.link_names, false);
      assert.ok(!JSON.stringify(slackPayload).includes("<!channel>"));

      // Symlink --out is refused cleanly
      const outside = join(tmp, "outside.txt");
      writeFileSync(outside, "KEEP");
      const link = join(tmp, "link.md");
      symlinkSync(outside, link);
      const ioSym = captureIo({ GITHUB_TOKEN: "fixture_tok_999" }, mockFetch);
      assert.equal(await runCli(["stars", "algominds-ai/heyalgo-cli", "--out", link], ioSym), 1);
      assert.equal(readFileSync(outside, "utf8"), "KEEP");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("composite GitHub Action, workflow template, and package.json uphold security & zero-dependency invariants", () => {
    const actionYml = readFileSync(new URL("../actions/stargazer-alerts/action.yml", import.meta.url), "utf8");
    const runSection = actionYml.slice(actionYml.indexOf("run: |"));
    assert.ok(!runSection.includes("${{ inputs."), "run block must not interpolate inputs directly");
    assert.ok(!runSection.includes("npx "), "composite action must invoke bundled CLI, not npx");
    assert.match(actionYml, /package-manager-cache:\s*false/);
    assert.match(actionYml, /set -euo pipefail/);

    const tplYml = readFileSync(new URL("../templates/github/stargazer-alerts.yml", import.meta.url), "utf8");
    assert.match(tplYml, /contents:\s*read/);
    assert.match(tplYml, /concurrency:/);

    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.equal(pkg.dependencies, undefined, "heyalgo-cli must keep 0 runtime dependencies");
    assert.ok(pkg.files.includes("actions"));
    assert.ok(pkg.files.includes("templates"));
  });
});
