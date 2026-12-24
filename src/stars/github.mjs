import { parseGitHubRepo, parseSinceWindow, redactTokens } from "./sanitize.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const RATE_LIMIT_RESERVE = 5;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const DEFAULT_HYDRATE = 25;
const MAX_HYDRATE = 50;
const HYDRATE_CONCURRENCY = 4;
const MAX_RETRY_AFTER_MS = 60_000;

const GRAPHQL_STARGAZERS_QUERY = `
query Stargazers($owner: String!, $repo: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    stargazerCount
    stargazers(first: $first, after: $after, orderBy: { field: STARRED_AT, direction: DESC }) {
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        starredAt
        node {
          __typename
          login
          name
          company
          bio
          websiteUrl
          twitterUsername
          location
          createdAt
          followers { totalCount }
          repositories(privacy: PUBLIC) { totalCount }
        }
      }
    }
  }
}
`;

export function parseBoundedInt(raw, fallback, min, max, flagName) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected an integer between ${min} and ${max}.`);
  }
  const n = Number(s);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected an integer between ${min} and ${max}.`);
  }
  return n;
}

const VALID_SOURCES = new Set(["auto", "stargazers", "forks", "issues"]);

export function parseSourceMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return "auto";
  const mode = String(raw).trim().toLowerCase();
  if (!VALID_SOURCES.has(mode)) {
    throw new Error(`Invalid --source "${raw}". Expected "auto", "stargazers", "forks", or "issues".`);
  }
  return mode;
}

export function resolveGitHubToken(env = process.env) {
  return env?.GITHUB_TOKEN?.trim() || env?.GH_TOKEN?.trim() || null;
}

function parseRateLimitHeaders(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  const remainingRaw = headers.get("x-ratelimit-remaining");
  const limitRaw = headers.get("x-ratelimit-limit");
  const resetRaw = headers.get("x-ratelimit-reset");
  if (remainingRaw === null && limitRaw === null) return null;
  const remaining = remainingRaw !== null ? Number(remainingRaw) : null;
  const limit = limitRaw !== null ? Number(limitRaw) : null;
  const resetAt = resetRaw !== null && Number.isFinite(Number(resetRaw))
    ? new Date(Number(resetRaw) * 1000).toISOString()
    : null;
  return {
    remaining: Number.isFinite(remaining) ? remaining : null,
    limit: Number.isFinite(limit) ? limit : null,
    resetAt,
  };
}

export function parseLastPageFromLink(linkHeader) {
  if (typeof linkHeader !== "string" || !linkHeader) return 1;
  const match = /<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/i.exec(linkHeader);
  if (!match) return 1;
  const page = Number(match[1]);
  return Number.isInteger(page) && page >= 1 ? page : 1;
}

async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`GitHub API response exceeded ${maxBytes} bytes.`);
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`GitHub API response exceeded ${maxBytes} bytes.`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`GitHub API response exceeded ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function isRedirectFetchError(err) {
  const msg = `${err?.message || ""} ${err?.cause?.message || ""}`.toLowerCase();
  return msg.includes("redirect");
}

async function githubFetch(url, init, { fetchImpl, token, timeoutMs, sleepImpl, maxRetryDelayMs }) {
  const headers = {
    "User-Agent": "heyalgo-cli",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init?.headers || {}),
  };

  let attempt = 0;
  while (true) {
    attempt++;
    let res;
    try {
      res = await fetchImpl(url, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (isRedirectFetchError(err)) {
        const moved = new Error("Repository appears to have moved or redirected; rerun with the current owner/repo.");
        moved.code = "REPO_MOVED";
        throw moved;
      }
      throw new Error(
        `GitHub API request failed: ${redactTokens(err instanceof Error ? err.message : String(err), [token]).slice(0, 200)}`,
      );
    }

    const rateLimit = parseRateLimitHeaders(res.headers);
    const retryAfterRaw = res.headers?.get?.("retry-after");

    if ((res.status === 429 || (res.status === 403 && retryAfterRaw)) && attempt === 1) {
      const parsedSeconds = Number(retryAfterRaw);
      const waitMs = Number.isFinite(parsedSeconds) && parsedSeconds > 0
        ? Math.min(parsedSeconds * 1000, maxRetryDelayMs)
        : Math.min(2_000, maxRetryDelayMs);
      await sleepImpl(waitMs);
      continue;
    }

    const rawText = await readBoundedResponseText(res);
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }

    if (!res.ok) {
      if (res.status === 404) {
        throw new Error("GitHub repository not found (404). Check owner/repo spelling or set GITHUB_TOKEN for private repos.");
      }
      if (res.status === 401) {
        throw new Error("GitHub API authentication failed (401). Check your GITHUB_TOKEN or GH_TOKEN.");
      }
      if (res.status === 403 || res.status === 429) {
        const err = new Error(
          `GitHub API rate limit hit (${res.status}): ${redactTokens(data?.message || rawText || "rate limited", [token]).slice(0, 160)}`,
        );
        err.code = "RATE_LIMITED";
        err.rateLimit = rateLimit;
        throw err;
      }
      throw new Error(
        `GitHub API error (${res.status}): ${redactTokens(data?.message || rawText || `HTTP ${res.status}`, [token]).slice(0, 180)}`,
      );
    }

    return { res, data, rateLimit };
  }
}

function normalizeGraphQlProfile(edge) {
  const node = edge?.node || {};
  return {
    login: node.login || "",
    type: node.__typename || "User",
    name: node.name || "",
    company: node.company || "",
    bio: node.bio || "",
    websiteUrl: node.websiteUrl || "",
    twitterUsername: node.twitterUsername || "",
    location: node.location || "",
    followers: node.followers?.totalCount ?? 0,
    publicRepos: node.repositories?.totalCount ?? 0,
    createdAt: node.createdAt || null,
    starredAt: edge?.starredAt || null,
  };
}

function normalizeRestUserProfile(user, starredAt, signalSource = "stargazer") {
  // Explicitly omit email to comply with GitHub Acceptable Use Policy.
  return {
    login: user?.login || "",
    type: user?.type || "User",
    name: user?.name || "",
    company: user?.company || "",
    bio: user?.bio || "",
    websiteUrl: user?.blog || "",
    twitterUsername: user?.twitter_username || "",
    location: user?.location || "",
    followers: user?.followers ?? 0,
    publicRepos: user?.public_repos ?? 0,
    createdAt: user?.created_at || null,
    starredAt: starredAt || null,
    signalSource,
  };
}

async function hydrateRestProfiles(collected, { hydrate, net, rateLimit, reserve }) {
  const warnings = [];
  let partial = false;
  let partialReason = null;
  let latestRateLimit = rateLimit;

  const toHydrateCount = Math.min(collected.length, hydrate);
  if (collected.length > toHydrateCount) {
    warnings.push(
      `Hydrated ${toHydrateCount}/${collected.length} profiles (--hydrate ${hydrate}, max ${MAX_HYDRATE}).`,
    );
  }

  const hydratedProfiles = new Array(collected.length);
  for (let i = 0; i < collected.length; i++) {
    hydratedProfiles[i] = normalizeRestUserProfile(
      collected[i],
      collected[i].starredAt,
      collected[i].signalSource || "stargazer",
    );
  }

  let nextIdx = 0;
  let stopHydrating = false;

  async function hydrateWorker() {
    while (!stopHydrating) {
      const idx = nextIdx++;
      if (idx >= toHydrateCount) break;
      if (typeof latestRateLimit?.remaining === "number" && latestRateLimit.remaining <= reserve) {
        partial = true;
        partialReason = `Stopped profile hydration at GitHub rate-limit reserve (${latestRateLimit.remaining} remaining). Set GITHUB_TOKEN for 5,000 req/hr access.`;
        stopHydrating = true;
        break;
      }
      const item = collected[idx];
      if (!item?.login) continue;
      try {
        const userUrl = `https://api.github.com/users/${encodeURIComponent(item.login)}`;
        const resp = await githubFetch(userUrl, { method: "GET", headers: { Accept: "application/vnd.github+json" } }, net);
        if (resp.rateLimit) latestRateLimit = resp.rateLimit;
        if (resp.data && typeof resp.data === "object") {
          hydratedProfiles[idx] = normalizeRestUserProfile(resp.data, item.starredAt, item.signalSource || "stargazer");
        }
      } catch (err) {
        if (err?.code === "RATE_LIMITED") {
          partial = true;
          partialReason = err.message;
          if (err.rateLimit) latestRateLimit = err.rateLimit;
          stopHydrating = true;
          break;
        }
        // Individual deleted/suspended user lookup failure is non-fatal.
      }
    }
  }

  if (toHydrateCount > 0) {
    const nearReserve = typeof latestRateLimit?.remaining === "number" && latestRateLimit.remaining <= reserve + HYDRATE_CONCURRENCY;
    const workerCount = nearReserve ? 1 : Math.min(HYDRATE_CONCURRENCY, toHydrateCount);
    const workers = Array.from({ length: workerCount }, () => hydrateWorker());
    await Promise.all(workers);
  }

  return { profiles: hydratedProfiles, rateLimit: latestRateLimit, partial, partialReason, warnings };
}

async function fetchPublicActivity({ repo, source, limit, since, hydrate, net, rateLimit, reserve }) {
  const restHeaders = { Accept: "application/vnd.github+json" };
  const collected = [];
  const seenLogins = new Set();
  const warnings = [];
  let latestRateLimit = rateLimit;
  let partial = false;
  let partialReason = null;

  const endpoints = [];
  if (source === "forks" || source === "auto") {
    endpoints.push({
      kind: "fork",
      url: `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/forks?per_page=${Math.min(100, limit)}&sort=newest`,
    });
  }
  if (source === "issues" || source === "auto") {
    endpoints.push({
      kind: "issue",
      url: `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues?state=all&per_page=${Math.min(100, limit)}&sort=created&direction=desc`,
    });
  }

  for (const ep of endpoints) {
    if (collected.length >= limit) break;
    if (typeof latestRateLimit?.remaining === "number" && latestRateLimit.remaining <= reserve) {
      partial = true;
      partialReason = `Stopped fetching ${ep.kind}s at GitHub rate-limit reserve (${latestRateLimit.remaining} remaining).`;
      break;
    }
    const resp = await githubFetch(ep.url, { method: "GET", headers: restHeaders }, net);
    if (resp.rateLimit) latestRateLimit = resp.rateLimit;
    const rows = Array.isArray(resp.data) ? resp.data : [];
    for (const row of rows) {
      const actor = ep.kind === "fork" ? row?.owner : row?.user;
      const login = actor?.login || "";
      if (!login || seenLogins.has(login.toLowerCase())) continue;
      const createdAt = row?.created_at || null;
      if (since && createdAt) {
        const ts = Date.parse(createdAt);
        if (Number.isFinite(ts) && ts < since.cutoffMs) continue;
      }
      seenLogins.add(login.toLowerCase());
      collected.push({
        login,
        type: actor?.type || "User",
        starredAt: createdAt,
        signalSource: ep.kind === "fork" ? "fork" : row?.pull_request ? "pr" : "issue",
      });
      if (collected.length >= limit) break;
    }
  }

  const hydrated = await hydrateRestProfiles(collected, {
    hydrate,
    net,
    rateLimit: latestRateLimit,
    reserve,
  });

  return {
    repo,
    mode: source === "auto" ? "rest-community" : `rest-${source}`,
    totalStars: null,
    since,
    partial: partial || hydrated.partial,
    partialReason: partialReason || hydrated.partialReason,
    rateLimit: hydrated.rateLimit,
    warnings: [...warnings, ...hydrated.warnings],
    profiles: hydrated.profiles,
  };
}

export async function fetchStargazers(
  { repo: rawRepo, limit: rawLimit, since: rawSince, hydrate: rawHydrate, source: rawSource },
  ctx = {},
) {
  const repo = parseGitHubRepo(rawRepo);
  const source = parseSourceMode(rawSource);
  const nowMs = ctx.nowMs ?? Date.now();
  const limit = parseBoundedInt(rawLimit, DEFAULT_LIMIT, 1, MAX_LIMIT, "--limit");
  const hydrate = parseBoundedInt(rawHydrate, DEFAULT_HYDRATE, 0, MAX_HYDRATE, "--hydrate");
  const since = parseSinceWindow(rawSince, nowMs);
  const token = resolveGitHubToken(ctx.env);
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = ctx.timeoutMs || DEFAULT_TIMEOUT_MS;
  const sleepImpl = ctx.sleepImpl || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const maxRetryDelayMs = ctx.maxRetryDelayMs ?? MAX_RETRY_AFTER_MS;
  const reserve = ctx.rateLimitReserve ?? RATE_LIMIT_RESERVE;

  const net = { fetchImpl, token, timeoutMs, sleepImpl, maxRetryDelayMs };
  const warnings = [];
  let rateLimit = null;
  let partial = false;
  let partialReason = null;
  let totalStars = null;

  if (source === "forks" || source === "issues") {
    return fetchPublicActivity({ repo, source, limit, since, hydrate, net, rateLimit, reserve });
  }

  if (token) {
    const profiles = [];
    let cursor = null;
    let hasNext = true;

    while (hasNext && profiles.length < limit) {
      const pageSize = Math.min(100, limit - profiles.length);
      let resp;
      try {
        resp = await githubFetch(
          "https://api.github.com/graphql",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              query: GRAPHQL_STARGAZERS_QUERY,
              variables: { owner: repo.owner, repo: repo.repo, first: pageSize, after: cursor },
            }),
          },
          net,
        );
      } catch (err) {
        if (err?.code === "RATE_LIMITED" && profiles.length > 0) {
          partial = true;
          partialReason = err.message;
          if (err.rateLimit) rateLimit = err.rateLimit;
          break;
        }
        throw err;
      }

      if (resp.rateLimit) rateLimit = resp.rateLimit;
      if (Array.isArray(resp.data?.errors) && resp.data.errors.length > 0) {
        const msg = redactTokens(resp.data.errors[0]?.message || "GraphQL error", [token]).slice(0, 180);
        throw new Error(`GitHub GraphQL error: ${msg}`);
      }
      const repoNode = resp.data?.data?.repository;
      if (!repoNode) {
        throw new Error(`GitHub repository "${repo.fullName}" not found.`);
      }
      totalStars = typeof repoNode.stargazerCount === "number" ? repoNode.stargazerCount : totalStars;
      const conn = repoNode.stargazers || {};
      const edges = Array.isArray(conn.edges) ? conn.edges : [];
      let hitSinceCutoff = false;

      for (const edge of edges) {
        if (since && edge?.starredAt) {
          const ts = Date.parse(edge.starredAt);
          if (Number.isFinite(ts) && ts < since.cutoffMs) {
            hitSinceCutoff = true;
            break;
          }
        }
        profiles.push(normalizeGraphQlProfile(edge));
        if (profiles.length >= limit) break;
      }

      hasNext = Boolean(conn.pageInfo?.hasNextPage) && !hitSinceCutoff && edges.length > 0;
      cursor = conn.pageInfo?.endCursor || null;

      if (hasNext && profiles.length < limit && typeof rateLimit?.remaining === "number" && rateLimit.remaining <= reserve) {
        partial = true;
        partialReason = `Stopped at GitHub API rate-limit reserve (${rateLimit.remaining} remaining).`;
        break;
      }
    }

    if (profiles.length === 0 && typeof totalStars === "number" && totalStars > 0) {
      const restrictedNote =
        `GitHub restricts stargazer lists to repository maintainers (repo has ${totalStars.toLocaleString("en-US")} stars, 0 returned).`;
      if (source === "auto") {
        const fallback = await fetchPublicActivity({
          repo,
          source: "auto",
          limit,
          since,
          hydrate,
          net,
          rateLimit,
          reserve,
        });
        return {
          ...fallback,
          totalStars,
          warnings: [
            `${restrictedNote} Automatically switched to public forks & recent issue/PR contributors.`,
            ...fallback.warnings,
          ],
        };
      }
      warnings.push(`${restrictedNote} Run with --source forks or --source issues for public repos you do not maintain.`);
    }

    return {
      repo,
      mode: "graphql",
      totalStars,
      since,
      partial,
      partialReason,
      rateLimit,
      warnings,
      profiles,
    };
  }

  // Unauthenticated REST fallback: read Link rel="last" and walk backwards for newest stargazers.
  const restHeaders = { Accept: "application/vnd.github.star+json" };
  const firstUrl = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/stargazers?per_page=100&page=1`;
  let firstResp;
  try {
    firstResp = await githubFetch(firstUrl, { method: "GET", headers: restHeaders }, net);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (source === "auto" && /\(401\)|\(404\)/.test(msg)) {
      const fallback = await fetchPublicActivity({
        repo,
        source: "auto",
        limit,
        since,
        hydrate,
        net,
        rateLimit,
        reserve,
      });
      return {
        ...fallback,
        warnings: [
          "GitHub requires maintainer authentication (GITHUB_TOKEN) for /stargazers; switched to public forks & recent issue/PR contributors.",
          ...fallback.warnings,
        ],
      };
    }
    throw err;
  }
  if (firstResp.rateLimit) rateLimit = firstResp.rateLimit;
  const lastPage = parseLastPageFromLink(firstResp.res.headers?.get?.("link"));

  if (lastPage >= 400) {
    warnings.push("Unauthenticated GitHub REST stargazer pagination caps around 40,000 stars; set GITHUB_TOKEN for GraphQL newest-first access.");
  }

  const collected = [];
  let page = lastPage;
  let hitCutoff = false;

  while (page >= 1 && collected.length < limit && !hitCutoff) {
    let pageItems;
    if (page === 1) {
      pageItems = Array.isArray(firstResp.data) ? firstResp.data : [];
    } else {
      if (typeof rateLimit?.remaining === "number" && rateLimit.remaining <= reserve) {
        partial = true;
        partialReason = `Stopped fetching stargazer pages at GitHub rate-limit reserve (${rateLimit.remaining} remaining). Set GITHUB_TOKEN for 5,000 req/hr GraphQL access.`;
        break;
      }
      const pageUrl = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/stargazers?per_page=100&page=${page}`;
      try {
        const resp = await githubFetch(pageUrl, { method: "GET", headers: restHeaders }, net);
        if (resp.rateLimit) rateLimit = resp.rateLimit;
        pageItems = Array.isArray(resp.data) ? resp.data : [];
      } catch (err) {
        if (err?.code === "RATE_LIMITED" && collected.length > 0) {
          partial = true;
          partialReason = err.message;
          if (err.rateLimit) rateLimit = err.rateLimit;
          break;
        }
        throw err;
      }
    }

    // Reverse each page so newest stargazers come first.
    for (let i = pageItems.length - 1; i >= 0; i--) {
      const entry = pageItems[i];
      const starredAt = entry?.starred_at || null;
      if (since && starredAt) {
        const ts = Date.parse(starredAt);
        if (Number.isFinite(ts) && ts < since.cutoffMs) {
          hitCutoff = true;
          break;
        }
      }
      collected.push({
        login: entry?.user?.login || "",
        type: entry?.user?.type || "User",
        starredAt,
        signalSource: "stargazer",
      });
      if (collected.length >= limit) break;
    }

    page--;
  }

  const hydrated = await hydrateRestProfiles(collected, { hydrate, net, rateLimit, reserve });

  return {
    repo,
    mode: "rest",
    totalStars,
    since,
    partial: partial || hydrated.partial,
    partialReason: partialReason || hydrated.partialReason,
    rateLimit: hydrated.rateLimit,
    warnings: [...warnings, ...hydrated.warnings],
    profiles: hydrated.profiles,
  };
}
