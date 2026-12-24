import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { runCli } from "../src/cli.mjs";
import { writeWorkspaceReportFile } from "../src/report.mjs";
import { fetchStargazers, mergeRateLimit, parseLastPageFromLink } from "../src/stars/github.mjs";
import { buildStarsReport, renderStarsMarkdown, renderStarsTable } from "../src/stars/render.mjs";
import { cleanText, mdEscape, parseGitHubRepo, parseSinceWindow, redactTokens, safeHost, sanitizeProfileText, slackEscape, slackPlainText } from "../src/stars/sanitize.mjs";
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

  test("parseGitHubRepo stateless control-char check rejects back-to-back long then short control inputs", () => {
    assert.throws(() => parseGitHubRepo("a".repeat(50) + "\n/repo"), /Invalid repository/);
    assert.throws(() => parseGitHubRepo("a\nb/c"), /Invalid repository/);
    assert.throws(() => parseGitHubRepo("a/b\x00"), /Invalid repository/);
  });

  test("quiet --since window returns empty GraphQL result without triggering restricted-stargazers fallback", async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);
    const seenUrls = [];
    const result = await fetchStargazers(
      { repo: "algominds-ai/heyalgo-cli", since: "24h", limit: 10 },
      {
        env: { GITHUB_TOKEN: "fixture_tok_quiet" },
        nowMs: fixedNow,
        fetchImpl: async (url) => {
          seenUrls.push(String(url));
          return jsonResponse({
            data: {
              repository: {
                stargazerCount: 200,
                stargazers: {
                  pageInfo: { hasNextPage: true, endCursor: "c1" },
                  edges: [
                    {
                      starredAt: "2026-12-01T00:00:00Z", // older than 24h
                      node: { __typename: "User", login: "old-star" },
                    },
                  ],
                },
              },
            },
          });
        },
      },
    );
    assert.equal(result.mode, "graphql");
    assert.equal(result.profiles.length, 0);
    assert.equal(result.warnings.length, 0);
    assert.deepEqual(seenUrls, ["https://api.github.com/graphql"]);
  });

  test("community fallback preserves collected forks on secondary rate limit, paginates, and renders source-aware Markdown/Slack/table", async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);
    const mockFetch = async (url) => {
      const s = String(url);
      if (s === "https://api.github.com/graphql") {
        return jsonResponse({
          data: {
            repository: {
              stargazerCount: 500,
              stargazers: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
            },
          },
        });
      }
      if (s.includes("/forks?")) {
        return jsonResponse(
          [{ created_at: "2026-12-24T05:00:00Z", owner: { login: "fork-exec", type: "User" } }],
          200,
          { "x-ratelimit-remaining": "40", "x-ratelimit-limit": "60" },
        );
      }
      if (s.includes("/issues?")) {
        return jsonResponse(
          { message: "API rate limit exceeded" },
          403,
          { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60" },
        );
      }
      return jsonResponse({}, 404);
    };

    const io = captureIo({ GITHUB_TOKEN: "fixture_tok_rl" }, mockFetch, {
      nowMs: fixedNow,
      sleepImpl: async () => {},
      maxRetryDelayMs: 1,
    });
    const code = await runCli(["stars", "other/repo", "--limit", "5", "--hydrate", "0", "--json"], io);
    assert.equal(code, 2, "must retain fork results and exit 2 on rate-limited issues fallback");
    const parsed = JSON.parse(io.readOut());
    assert.equal(parsed.mode, "rest-community");
    assert.equal(parsed.partial, true);
    assert.equal(parsed.stargazers.length, 1);
    assert.equal(parsed.stargazers[0].login, "fork-exec");
    assert.equal(parsed.stargazers[0].signalSource, "fork");

    // Source-aware Table, Markdown, and Slack output never mislabels community fallback as stargazers
    const table = renderStarsTable(parsed);
    assert.match(table, /GitHub Community Signal Monitor/);
    assert.match(table, /via fork/);
    const md = renderStarsMarkdown(parsed);
    assert.match(md, /GitHub Community Signal Report/);
    assert.match(md, /Ranked Community Contributors/);
    assert.match(md, /\| Score \| Tier \| Source \| Handle \|/);
    assert.match(md, /restricts stargazer lists/i);
    const slack = buildSlackDigestPayload(parsed);
    assert.match(slack.text, /GitHub Community Signals/);
    assert.match(JSON.stringify(slack.blocks), /community contributor\(s\)/);
    assert.match(JSON.stringify(slack.blocks), /\[fork\]/);
    assert.match(JSON.stringify(slack.blocks), /restricts stargazer lists/i);

    // Community pagination fetches page 2 when page 1 has duplicates / fewer unique actors than limit
    let pageCalls = 0;
    const paged = await fetchStargazers(
      { repo: "other/repo", source: "forks", limit: 3, hydrate: 0 },
      {
        env: {},
        nowMs: fixedNow,
        fetchImpl: async (url) => {
          pageCalls++;
          const u = String(url);
          if (u.includes("page=1")) {
            return jsonResponse([
              { created_at: "2026-12-24T05:00:00Z", owner: { login: "dup", type: "User" } },
              { created_at: "2026-12-24T04:00:00Z", owner: { login: "dup", type: "User" } },
              { created_at: "2026-12-24T03:00:00Z", owner: { login: "u2", type: "User" } },
            ]);
          }
          if (u.includes("page=2")) {
            return jsonResponse([
              { created_at: "2026-12-24T02:00:00Z", owner: { login: "u3", type: "User" } },
            ]);
          }
          return jsonResponse([]);
        },
      },
    );
    assert.equal(pageCalls, 2);
    assert.deepEqual(paged.profiles.map((p) => p.login), ["dup", "u2", "u3"]);
  });

  test("HTTP 403 permission error is not mislabelled as rate limit, and hydration 500/timeout marks report partial with warning", async () => {
    await assert.rejects(
      () =>
        fetchStargazers(
          { repo: "org/private", source: "stargazers" },
          {
            env: { GITHUB_TOKEN: "fixture_tok_perm" },
            fetchImpl: async () =>
              jsonResponse(
                { message: "Resource not accessible by integration" },
                403,
                { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000" },
              ),
          },
        ),
      (err) => {
        assert.equal(err.code, "FORBIDDEN");
        assert.match(err.message, /access denied \(403\)/i);
        return true;
      },
    );

    const res500 = await fetchStargazers(
      { repo: "a/b", source: "forks", limit: 2, hydrate: 2 },
      {
        env: {},
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("/forks?")) {
            return jsonResponse([
              { created_at: "2026-12-24T01:00:00Z", owner: { login: "okuser", type: "User" } },
              { created_at: "2026-12-24T00:30:00Z", owner: { login: "failuser", type: "User" } },
            ]);
          }
          if (s.endsWith("/users/okuser")) {
            return jsonResponse({ login: "okuser", name: "Ok User", company: "@ok" });
          }
          if (s.endsWith("/users/failuser")) {
            return jsonResponse({ message: "Internal Server Error" }, 500);
          }
          return jsonResponse({}, 404);
        },
      },
    );
    assert.equal(res500.partial, true);
    assert.ok(res500.warnings.some((w) => /Profile hydration failed for 1\/2/.test(w)));
  });

  test("out-of-order concurrent hydration merges rate limits monotonically and never crosses reserve", async () => {
    const merged = mergeRateLimit(
      { remaining: 6, limit: 60, resetAt: "2026-12-24T13:00:00.000Z" },
      { remaining: 9, limit: 60, resetAt: "2026-12-24T13:00:00.000Z" },
    );
    assert.equal(merged.remaining, 6);

    let hydratedRequests = 0;
    let serverRemaining = 10; // reserve = 5 -> max 5 hydration requests allowed!
    const result = await fetchStargazers(
      { repo: "a/b", source: "forks", limit: 8, hydrate: 8 },
      {
        env: {},
        rateLimitReserve: 5,
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("/forks?")) {
            return jsonResponse(
              Array.from({ length: 8 }, (_, i) => ({
                created_at: `2026-12-24T0${i}:00:00Z`,
                owner: { login: `user${i}`, type: "User" },
              })),
              200,
              { "x-ratelimit-remaining": String(serverRemaining), "x-ratelimit-limit": "60", "x-ratelimit-reset": "1800000000" },
            );
          }
          hydratedRequests++;
          const myRemaining = --serverRemaining;
          // Deliberately return earlier responses slower so higher remaining arrives AFTER lower remaining
          const delayMs = myRemaining === 9 ? 25 : 2;
          await new Promise((r) => setTimeout(r, delayMs));
          return jsonResponse(
            { login: s.split("/").pop(), name: "Test" },
            200,
            { "x-ratelimit-remaining": String(myRemaining), "x-ratelimit-limit": "60", "x-ratelimit-reset": "1800000000" },
          );
        },
      },
    );
    assert.equal(hydratedRequests, 5, "must stop strictly at reserve=5 even under concurrent out-of-order responses");
    assert.equal(serverRemaining, 5);
    assert.equal(result.partial, true);
    assert.equal(result.rateLimit.remaining, 5);
  });

  test("free-form profile fields redact embedded emails and secrets across JSON, Markdown, table, and Slack, and plain_text keeps ampersands clean", () => {
    const fakeGh = ["ghp", "abcdef1234567890abcdef"].join("_");
    const fakeHook = ["https://hooks.slack.com/services/T1111/B2222", "SecretToken9999"].join("/");
    const scored = scoreStargazer({
      login: "leaky-user",
      name: "Alice & Bob <alice@secret-corp.example>",
      company: `@acme ${fakeGh}`,
      bio: `Co-Founder & CTO · email me at ceo@secret-corp.example or ${fakeHook}`,
      location: "NYC",
      websiteUrl: "https://acme.dev",
      followers: 100,
      createdAt: "2020-01-01T00:00:00Z",
      starredAt: "2026-12-24T01:00:00Z",
    });

    const report = buildStarsReport({
      fetchResult: {
        repo: { owner: "a", repo: "b", fullName: "a/b", url: "https://github.com/a/b" },
        mode: "graphql",
        totalStars: 1,
        since: null,
        partial: false,
        partialReason: null,
        rateLimit: null,
        warnings: [],
        profiles: [scored],
      },
      scoredStargazers: [scored],
    });

    const jsonText = JSON.stringify(report);
    const mdText = renderStarsMarkdown(report);
    const tableText = renderStarsTable(report);
    const slackPayload = buildSlackDigestPayload(report);
    const slackText = JSON.stringify(slackPayload);

    for (const output of [jsonText, mdText, tableText, slackText]) {
      assert.ok(!output.includes("alice@secret-corp.example"), "embedded email must be redacted");
      assert.ok(!output.includes("ceo@secret-corp.example"), "bio email must be redacted");
      assert.ok(!output.includes(fakeGh), "embedded GitHub token must be redacted");
      assert.ok(!output.includes("SecretToken9999"), "embedded Slack webhook must be redacted");
    }

    // Slack Block Kit plain_text preserves literal `&` instead of `&amp;`
    const itemBlock = slackPayload.blocks.find((b) => b.type === "section" && b.text.text.includes("Co-Founder"));
    assert.ok(itemBlock, "expected item block");
    assert.ok(itemBlock.text.text.includes("Co-Founder & CTO"));
    assert.ok(!itemBlock.text.text.includes("&amp;"));
    assert.equal(slackPlainText("Co-Founder & CTO <!channel>"), "Co-Founder & CTO");
    assert.ok(!sanitizeProfileText("reach bob@example.org").includes("bob@example.org"));
  });

  test("writeWorkspaceReportFile enforces GITHUB_WORKSPACE containment, rejects CR/LF, and blocks symlink escapes", () => {
    const ws = mkdtempSync(join(tmpdir(), "heyalgo-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "heyalgo-out-"));
    try {
      const ok = writeWorkspaceReportFile(ws, "reports/stars.md", "# Report\n");
      assert.equal(ok.relPath, "reports/stars.md");
      assert.equal(readFileSync(join(ws, "reports/stars.md"), "utf8"), "# Report\n");

      assert.throws(() => writeWorkspaceReportFile(ws, "../escape.md", "x"), /GITHUB_WORKSPACE/);
      assert.throws(() => writeWorkspaceReportFile(ws, join(outside, "abs.md"), "x"), /GITHUB_WORKSPACE/);
      assert.throws(() => writeWorkspaceReportFile(ws, "a.md\nhot_count=999", "x"), /CR, LF/);
      assert.throws(() => writeWorkspaceReportFile(ws, "a.md\r\nfoo=bar", "x"), /CR, LF/);

      const linkDir = join(ws, "linked-dir");
      symlinkSync(outside, linkDir);
      assert.throws(() => writeWorkspaceReportFile(ws, "linked-dir/sub/escape.md", "x"), /symlink/);

      const outsideFile = join(outside, "target.md");
      writeFileSync(outsideFile, "KEEP");
      const linkFile = join(ws, "linked-file.md");
      symlinkSync(outsideFile, linkFile);
      assert.throws(() => writeWorkspaceReportFile(ws, "linked-file.md", "OVERWRITE"), /symlink/);
      assert.equal(readFileSync(outsideFile, "utf8"), "KEEP");
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("bare `heyalgo stars` exits 1, rate-limited 0-fetched table surfaces reset time and GITHUB_TOKEN hint, and fallback profiles expose activityAt without fake starredAt", async () => {
    const ioBare = captureIo();
    assert.equal(await runCli(["stars"], ioBare), 1);
    assert.match(ioBare.readErr(), /Missing required repository/);

    const ioHelp = captureIo();
    assert.equal(await runCli(["stars", "--help"], ioHelp), 0);
    assert.match(ioHelp.readOut(), /GITHUB_TOKEN/);

    const emptyPartialReport = buildStarsReport({
      fetchResult: {
        repo: { owner: "a", repo: "b", fullName: "a/b", url: "https://github.com/a/b" },
        mode: "rest-community",
        totalStars: null,
        since: null,
        partial: true,
        partialReason: "Stopped fetching forks at GitHub rate-limit reserve (5 remaining).",
        rateLimit: { remaining: 5, limit: 60, resetAt: "2026-12-24T13:00:00.000Z" },
        warnings: [],
        profiles: [],
      },
      scoredStargazers: [],
    });
    const table = renderStarsTable(emptyPartialReport);
    assert.match(table, /0 profiles fetched due to GitHub API rate limit/);
    assert.match(table, /2026-12-24 13:00 UTC/);
    assert.match(table, /GITHUB_TOKEN/);
    assert.ok(!table.includes("matched the current filters"));

    const forkScored = scoreStargazer({
      login: "forker",
      starredAt: "2026-12-24T05:00:00Z",
      signalSource: "fork",
    });
    assert.equal(forkScored.starredAt, null);
    assert.equal(forkScored.activityAt, "2026-12-24T05:00:00Z");
  });

  test("GraphQL-to-REST fallback isolates rate-limit buckets, GraphQL 200 RATE_LIMITED keeps partial results, and issues 410 preserves forks", async () => {
    // 1. Different x-ratelimit-resource buckets never compare across each other
    const cross = mergeRateLimit(
      { resource: "graphql", remaining: 4999, limit: 5000, resetAt: "2026-12-24T15:00:00.000Z" },
      { resource: "core", remaining: 4, limit: 60, resetAt: "2026-12-24T14:00:00.000Z" },
    );
    assert.equal(cross.resource, "core");
    assert.equal(cross.remaining, 4);

    // 2. GraphQL fallback with later resetAt does NOT mask REST reserve, and issues 410 keeps forks
    let hydratedUsers = 0;
    const fallbackRes = await fetchStargazers(
      { repo: "other/no-issues", limit: 5, hydrate: 5 },
      {
        env: { GITHUB_TOKEN: ["test", "tok", "bucket"].join("-") },
        rateLimitReserve: 5,
        fetchImpl: async (url) => {
          const s = String(url);
          if (s === "https://api.github.com/graphql") {
            return jsonResponse(
              {
                data: {
                  repository: {
                    stargazerCount: 100,
                    stargazers: { pageInfo: { hasNextPage: false, endCursor: null }, edges: [] },
                  },
                },
              },
              200,
              {
                "x-ratelimit-resource": "graphql",
                "x-ratelimit-remaining": "4990",
                "x-ratelimit-limit": "5000",
                "x-ratelimit-reset": "1900000000", // later than REST reset!
              },
            );
          }
          if (s.includes("/forks?")) {
            return jsonResponse(
              [{ created_at: "2026-12-24T01:00:00Z", owner: { login: "fork-owner", type: "User" } }],
              200,
              {
                "x-ratelimit-resource": "core",
                "x-ratelimit-remaining": "5", // right at reserve!
                "x-ratelimit-limit": "5000",
                "x-ratelimit-reset": "1800000000",
              },
            );
          }
          if (s.includes("/users/")) {
            hydratedUsers++;
            return jsonResponse({ login: "fork-owner" });
          }
          return jsonResponse({ message: "Issues are disabled for this repo" }, 410);
        },
      },
    );
    assert.equal(hydratedUsers, 0, "REST reserve must NOT be bypassed by GraphQL rateLimit");
    assert.equal(fallbackRes.partial, true);
    assert.equal(fallbackRes.profiles.length, 1);
    assert.equal(fallbackRes.rateLimit.remaining, 5);

    // 3. GraphQL HTTP 200 errors: [{ type: "RATE_LIMITED" }] preserves already-collected page 1 stargazers
    let pageCalls = 0;
    const gqlPartial = await fetchStargazers(
      { repo: "me/repo", limit: 5 },
      {
        env: { GITHUB_TOKEN: ["test", "tok", "gql"].join("-") },
        fetchImpl: async () => {
          pageCalls++;
          if (pageCalls === 1) {
            return jsonResponse({
              data: {
                repository: {
                  stargazerCount: 10,
                  stargazers: {
                    pageInfo: { hasNextPage: true, endCursor: "c1" },
                    edges: [{ starredAt: "2026-12-24T01:00:00Z", node: { __typename: "User", login: "star1" } }],
                  },
                },
              },
            });
          }
          return jsonResponse({ errors: [{ type: "RATE_LIMITED", message: "API rate limit already exceeded" }] }, 200);
        },
      },
    );
    assert.equal(gqlPartial.partial, true);
    assert.equal(gqlPartial.profiles.length, 1);
    assert.equal(gqlPartial.profiles[0].login, "star1");
  });

  test("Round 3 regressions: invalid JSON 200 rejected, all-endpoints-failed throws, issues 410 keeps forks cleanly, secondary rate limit skips hydration, bidi-split secrets redacted, and CLI --since parsed", async () => {
    // 1. Malformed JSON on HTTP 200 is rejected (never treated as empty page)
    await assert.rejects(
      () =>
        fetchStargazers(
          { repo: "a/b", source: "forks" },
          { env: {}, fetchImpl: async () => new Response("{not-json", { status: 200 }) },
        ),
      /malformed or empty JSON/i,
    );

    // 2. All community endpoints failing in auto mode throws (does not return fake partial exit 2)
    await assert.rejects(
      () =>
        fetchStargazers(
          { repo: "other/down", limit: 5 },
          {
            env: { GITHUB_TOKEN: ["test", "tok", "down"].join("-") },
            fetchImpl: async (url) => {
              const s = String(url);
              if (s === "https://api.github.com/graphql") {
                return jsonResponse({
                  data: { repository: { stargazerCount: 50, stargazers: { pageInfo: { hasNextPage: false }, edges: [] } } },
                });
              }
              return jsonResponse({ message: "Bad Gateway" }, 502);
            },
          },
        ),
      /GitHub API error \(502\)/,
    );

    // 3. Separate issues-410 test with ample quota actually reaches /issues and keeps forks without marking partial
    let issuesCalled = false;
    const issuesDisabled = await fetchStargazers(
      { repo: "other/no-issues", limit: 5, hydrate: 0 },
      {
        env: { GITHUB_TOKEN: ["test", "tok", "410"].join("-") },
        fetchImpl: async (url) => {
          const s = String(url);
          if (s === "https://api.github.com/graphql") {
            return jsonResponse({
              data: { repository: { stargazerCount: 25, stargazers: { pageInfo: { hasNextPage: false }, edges: [] } } },
            });
          }
          if (s.includes("/forks?")) {
            return jsonResponse(
              [{ created_at: "2026-12-24T01:00:00Z", owner: { login: "forker-ok", type: "User" } }],
              200,
              { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4900", "x-ratelimit-limit": "5000" },
            );
          }
          if (s.includes("/issues?")) {
            issuesCalled = true;
            return jsonResponse({ message: "Issues are disabled for this repo" }, 410);
          }
          return jsonResponse({}, 404);
        },
      },
    );
    assert.equal(issuesCalled, true, "issues endpoint must be reached");
    assert.equal(issuesDisabled.partial, false, "disabled issues (410) must not mark forks run partial");
    assert.equal(issuesDisabled.profiles.length, 1);
    assert.ok(issuesDisabled.warnings.some((w) => /Issues are disabled/i.test(w)));

    // 4. Secondary rate limit with high primary remaining still skips hydration
    let hydratedOnSecondary = 0;
    const secondaryRes = await fetchStargazers(
      { repo: "other/sec-rl", limit: 5, hydrate: 5 },
      {
        env: { GITHUB_TOKEN: ["test", "tok", "sec"].join("-") },
        sleepImpl: async () => {},
        maxRetryDelayMs: 1,
        fetchImpl: async (url) => {
          const s = String(url);
          if (s === "https://api.github.com/graphql") {
            return jsonResponse({
              data: { repository: { stargazerCount: 100, stargazers: { pageInfo: { hasNextPage: false }, edges: [] } } },
            });
          }
          if (s.includes("/forks?")) {
            return jsonResponse(
              [{ created_at: "2026-12-24T01:00:00Z", owner: { login: "fork-sec", type: "User" } }],
              200,
              { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4950", "x-ratelimit-limit": "5000" },
            );
          }
          if (s.includes("/issues?")) {
            return jsonResponse(
              { message: "You have exceeded a secondary rate limit" },
              403,
              { "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4949", "x-ratelimit-limit": "5000" },
            );
          }
          if (s.includes("/users/")) {
            hydratedOnSecondary++;
            return jsonResponse({ login: "fork-sec" });
          }
          return jsonResponse({}, 404);
        },
      },
    );
    assert.equal(hydratedOnSecondary, 0, "secondary rate limit must skip all subsequent hydration calls");
    assert.equal(secondaryRes.partial, true);
    assert.equal(secondaryRes.profiles.length, 1);

    // 5. Control/bidi chars splitting an email or token are stripped BEFORE redaction
    const splitEmail = "alice@\u202eexample.org";
    const splitTok = ["ghp", "_", "\u202e", "abcdef1234567890abcdef"].join("");
    const scored = scoreStargazer({
      login: "tricky-user",
      name: `Alice ${splitEmail}`,
      bio: `Founder ${splitTok}`,
      starredAt: "not-a-real-date",
    });
    assert.ok(!scored.name.includes("alice@example.org"), "bidi-split email must be redacted");
    assert.ok(!scored.bio.includes("abcdef1234567890"), "bidi-split token must be redacted");
    assert.equal(sortScoredStargazers([scored, { ...scored, login: "aaa", starredAt: "2026-12-24T00:00:00Z" }]).length, 2);

    // 6. CLI parses both `--since 7d` and `--since=24h` cleanly
    const mockOk = async () =>
      jsonResponse({
        data: {
          repository: {
            stargazerCount: 1,
            stargazers: {
              pageInfo: { hasNextPage: false, endCursor: null },
              edges: [{ starredAt: "2026-12-24T10:00:00Z", node: { __typename: "User", login: "recent1" } }],
            },
          },
        },
      });
    const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);
    const io1 = captureIo({ GITHUB_TOKEN: ["test", "tok", "cli"].join("-") }, mockOk, { nowMs: fixedNow });
    assert.equal(await runCli(["stars", "algominds-ai/heyalgo-cli", "--since", "7d", "--json"], io1), 0, io1.readErr());
    assert.equal(JSON.parse(io1.readOut()).since, "7d");

    const io2 = captureIo({ GITHUB_TOKEN: ["test", "tok", "cli"].join("-") }, mockOk, { nowMs: fixedNow });
    assert.equal(await runCli(["stars", "--since=24h", "--json", "--", "algominds-ai/heyalgo-cli"], io2), 0, io2.readErr());
    assert.equal(JSON.parse(io2.readOut()).since, "24h");
  });

  test("Round 4 regressions: reserve-aware retry, hydration login mismatch, malformed GraphQL connection, connection-string redaction, backtick host, and community cap partial", async () => {
    // 1. Retryable 429 at rate-limit reserve does NOT retry and preserves reserve
    let retry429Calls = 0;
    const atReserve = await fetchStargazers(
      { repo: "a/b", source: "stargazers", limit: 1, hydrate: 0 },
      {
        env: {},
        rateLimitReserve: 5,
        sleepImpl: async () => {},
        maxRetryDelayMs: 1,
        fetchImpl: async () => {
          retry429Calls++;
          return jsonResponse(
            { message: "rate limit" },
            429,
            { "retry-after": "1", "x-ratelimit-remaining": "5", "x-ratelimit-limit": "60" },
          );
        },
      },
    );
    assert.equal(retry429Calls, 1, "must NOT retry 429 when remaining <= reserve");
    assert.equal(atReserve.partial, true);

    // 2. Hydration returning {} or wrong login keeps original identity and marks report partial
    const badHydrate = await fetchStargazers(
      { repo: "a/b", source: "forks", limit: 1, hydrate: 1 },
      {
        env: {},
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("/forks?")) {
            return jsonResponse([{ created_at: "2026-12-24T01:00:00Z", owner: { login: "real-user", type: "User" } }]);
          }
          if (s.endsWith("/users/real-user")) {
            return jsonResponse({});
          }
          return jsonResponse({}, 404);
        },
      },
    );
    assert.equal(badHydrate.partial, true);
    assert.equal(badHydrate.profiles[0].login, "real-user", "original login must be preserved on malformed hydration");
    assert.ok(badHydrate.warnings.some((w) => /Profile hydration failed for 1\/1/.test(w)));

    // 3. Malformed GraphQL stargazers connection (missing edges/pageInfo) throws INVALID_RESPONSE instead of fallback
    await assert.rejects(
      () =>
        fetchStargazers(
          { repo: "me/repo", limit: 5 },
          {
            env: { GITHUB_TOKEN: ["test", "tok", "shape"].join("-") },
            fetchImpl: async () =>
              jsonResponse({ data: { repository: { stargazerCount: 50, stargazers: {} } } }),
          },
        ),
      /missing required connection or pageInfo/i,
    );

    // 4. Connection strings with credentials are redacted across JSON, Markdown, table, and Slack; backtick host rejected
    const connUrl = ["postgresql://", "admin", ":", "supersecretpw", "@127.0.0.1:5432/prod"].join("");
    const scored = scoreStargazer({
      login: "db-leaker",
      name: "Db User",
      bio: `Founder using ${connUrl}`,
      websiteUrl: "https://a`*x*`.com",
      starredAt: "2026-12-24T01:00:00Z",
    });
    assert.equal(scored.websiteHost, null, "backtick host must be rejected by safeHost");
    const report = buildStarsReport({
      fetchResult: {
        repo: { owner: "a", repo: "b", fullName: "a/b", url: "https://github.com/a/b" },
        mode: "graphql",
        totalStars: 1,
        since: null,
        partial: false,
        partialReason: null,
        rateLimit: null,
        warnings: [],
        profiles: [scored],
      },
      scoredStargazers: [scored],
    });
    for (const out of [
      JSON.stringify(report),
      renderStarsMarkdown(report),
      renderStarsTable(report),
      JSON.stringify(buildSlackDigestPayload(report)),
    ]) {
      assert.ok(!out.includes("supersecretpw"), "connection string credentials must be redacted");
    }

    // 5. Community 10-page scan cap with duplicate authors marks partial: true
    const capped = await fetchStargazers(
      { repo: "a/b", source: "issues", limit: 5, hydrate: 0 },
      {
        env: {},
        fetchImpl: async () =>
          jsonResponse(
            Array.from({ length: 5 }, () => ({
              created_at: "2026-12-24T01:00:00Z",
              user: { login: "repeat-author", type: "User" },
            })),
          ),
      },
    );
    assert.equal(capped.partial, true);
    assert.match(capped.partialReason || "", /10-page community activity scan cap/);
  });

  test("Round 5 regressions: delayed hydration retry aborts when peer exhausts quota, REST >400 cap marks partial, and token-only userinfo URLs redact cleanly", async () => {
    // 1. Concurrent hydration: request A hits 429 and sleeps; request B drops remaining to reserve; A must NOT fire a 2nd request
    let userACalls = 0;
    let releaseSleep;
    const sleepPromise = new Promise((r) => { releaseSleep = r; });
    const concurrentRetry = await fetchStargazers(
      { repo: "a/b", source: "forks", limit: 2, hydrate: 2 },
      {
        env: {},
        rateLimitReserve: 5,
        maxRetryDelayMs: 50,
        sleepImpl: async () => sleepPromise,
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("/forks?")) {
            return jsonResponse(
              [
                { created_at: "2026-12-24T02:00:00Z", owner: { login: "userA", type: "User" } },
                { created_at: "2026-12-24T01:00:00Z", owner: { login: "userB", type: "User" } },
              ],
              200,
              { "x-ratelimit-remaining": "10", "x-ratelimit-limit": "60", "x-ratelimit-reset": "1800000000" },
            );
          }
          if (s.endsWith("/users/userA")) {
            userACalls++;
            return jsonResponse(
              { message: "secondary rate limit" },
              429,
              { "retry-after": "1", "x-ratelimit-remaining": "9", "x-ratelimit-limit": "60", "x-ratelimit-reset": "1800000000" },
            );
          }
          if (s.endsWith("/users/userB")) {
            // Peer response hits rate-limit reserve while userA is sleeping, then wakes userA!
            const resp = jsonResponse(
              { login: "userB", name: "User B" },
              200,
              { "x-ratelimit-remaining": "5", "x-ratelimit-limit": "60", "x-ratelimit-reset": "1800000000" },
            );
            queueMicrotask(() => releaseSleep());
            return resp;
          }
          return jsonResponse({}, 404);
        },
      },
    );
    assert.equal(userACalls, 1, "delayed hydration retry must abort when peer exhausted quota during sleep");
    assert.equal(concurrentRetry.partial, true);

    // 2. REST lastPage > 400 marks report partial even when --since yields 0 matches on page 400
    const truncated = await fetchStargazers(
      { repo: "huge/repo", source: "stargazers", since: "24h", limit: 10, hydrate: 0 },
      {
        env: {},
        nowMs: Date.UTC(2026, 11, 24, 12, 0, 0),
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes("page=1")) {
            return jsonResponse(
              [{ starred_at: "2020-01-01T00:00:00Z", user: { login: "old1", type: "User" } }],
              200,
              { link: '<https://api.github.com/repos/huge/repo/stargazers?per_page=100&page=650>; rel="last"' },
            );
          }
          return jsonResponse([
            { starred_at: "2025-01-01T00:00:00Z", user: { login: "mid-star", type: "User" } },
            { starred_at: "2025-01-02T00:00:00Z", user: null },
          ]);
        },
      },
    );
    assert.equal(truncated.partial, true, "REST lastPage > 400 must mark report partial");
    assert.equal(truncated.profiles.length, 0);
    assert.match(truncated.partialReason || "", /page 400/);

    // 3. Token-only userinfo URLs (opaque & percent-encoded, no colon) are redacted across every renderer
    const opaqueUrl = ["https://", "opaqueAccessToken98765", "@example.org/private"].join("");
    const encodedUrl = ["https://", "tok%2Fsecret%3D1", "@internal-host/api"].join("");
    const scored = scoreStargazer({
      login: "userinfo-user",
      name: `Pat ${opaqueUrl}`,
      bio: `Founder ${encodedUrl}`,
      starredAt: "2026-12-24T01:00:00Z",
    });
    const rep = buildStarsReport({
      fetchResult: {
        repo: { owner: "a", repo: "b", fullName: "a/b", url: "https://github.com/a/b" },
        mode: "graphql",
        totalStars: 1,
        since: null,
        partial: false,
        partialReason: null,
        rateLimit: null,
        warnings: [],
        profiles: [scored],
      },
      scoredStargazers: [scored],
    });
    for (const out of [
      JSON.stringify(rep),
      renderStarsMarkdown(rep),
      renderStarsTable(rep),
      JSON.stringify(buildSlackDigestPayload(rep)),
    ]) {
      assert.ok(!out.includes("opaqueAccessToken98765"), "token-only userinfo URL must be redacted");
      assert.ok(!out.includes("tok%2Fsecret%3D1"), "percent-encoded userinfo URL must be redacted");
    }
  });
});
