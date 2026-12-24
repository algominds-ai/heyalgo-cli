import { parseGitHubRepo, parseSinceWindow, redactTokens } from "./sanitize.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const RATE_LIMIT_RESERVE = 5;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const DEFAULT_HYDRATE = 25;
const MAX_HYDRATE = 50;
const HYDRATE_CONCURRENCY = 4;
const MAX_COMMUNITY_PAGES = 10;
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
  const resourceRaw = headers.get("x-ratelimit-resource");
  if (remainingRaw === null && limitRaw === null) return null;
  const remaining = remainingRaw !== null ? Number(remainingRaw) : null;
  const limit = limitRaw !== null ? Number(limitRaw) : null;
  const resetAt = resetRaw !== null && Number.isFinite(Number(resetRaw))
    ? new Date(Number(resetRaw) * 1000).toISOString()
    : null;
  return {
    resource: resourceRaw ? String(resourceRaw).trim().toLowerCase() : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    limit: Number.isFinite(limit) ? limit : null,
    resetAt,
  };
}

export function mergeRateLimit(current, next) {
  if (!next) return current || null;
  if (!current) return next;
  if (current.resource && next.resource && current.resource !== next.resource) {
    return next;
  }
  const curReset = current.resetAt ? Date.parse(current.resetAt) : NaN;
  const nextReset = next.resetAt ? Date.parse(next.resetAt) : NaN;
  if (Number.isFinite(curReset) && Number.isFinite(nextReset)) {
    if (nextReset > curReset) return next;
    if (curReset > nextReset) return current;
  }
  const curRem = typeof current.remaining === "number" ? current.remaining : Infinity;
  const nextRem = typeof next.remaining === "number" ? next.remaining : Infinity;
  if (curRem === Infinity && nextRem === Infinity) return next;
  return nextRem <= curRem ? next : current;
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
    const err = new Error(`GitHub API response exceeded ${maxBytes} bytes.`);
    err.code = "RESPONSE_TOO_LARGE";
    throw err;
  }
  if (!res.body || typeof res.body.getReader !== "function") {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      const err = new Error(`GitHub API response exceeded ${maxBytes} bytes.`);
      err.code = "RESPONSE_TOO_LARGE";
      throw err;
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
        const err = new Error(`GitHub API response exceeded ${maxBytes} bytes.`);
        err.code = "RESPONSE_TOO_LARGE";
        throw err;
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

function isRateLimitForbidden(res, rateLimit, retryAfterRaw, bodyText) {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  if (rateLimit?.remaining === 0) return true;
  if (retryAfterRaw !== null && retryAfterRaw !== undefined && String(retryAfterRaw).trim() !== "") return true;
  return /rate limit|secondary rate|abuse detection/i.test(String(bodyText || ""));
}

async function githubFetch(url, init, { fetchImpl, token, timeoutMs, sleepImpl, maxRetryDelayMs, reserve = RATE_LIMIT_RESERVE, canRetry }) {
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
      const wrapped = new Error(
        `GitHub API request failed: ${redactTokens(err instanceof Error ? err.message : String(err), [token]).slice(0, 200)}`,
      );
      wrapped.code = err?.name === "TimeoutError" || err?.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
      throw wrapped;
    }

    const rateLimit = parseRateLimitHeaders(res.headers);
    const retryAfterRaw = res.headers?.get?.("retry-after");

    const retryableStatus = res.status === 429 || (res.status === 403 && Boolean(retryAfterRaw));
    const hasReserveForRetry =
      (typeof rateLimit?.remaining !== "number" || rateLimit.remaining > reserve) &&
      (typeof canRetry !== "function" || canRetry(rateLimit));

    if (retryableStatus && attempt === 1 && hasReserveForRetry) {
      await res.body?.cancel?.().catch(() => {});
      const parsedSeconds = Number(retryAfterRaw);
      const waitMs = Number.isFinite(parsedSeconds) && parsedSeconds > 0
        ? Math.min(parsedSeconds * 1000, maxRetryDelayMs)
        : Math.min(2_000, maxRetryDelayMs);
      await sleepImpl(waitMs);
      // Recheck shared budget/stop signal after sleeping so concurrent quota exhaustion stops the retry.
      if (typeof canRetry === "function" && !canRetry(null)) {
        const err = new Error(`GitHub API rate limit hit (${res.status}): aborted delayed retry after shared quota reached reserve.`);
        err.code = "RATE_LIMITED";
        err.status = res.status;
        err.rateLimit = rateLimit;
        throw err;
      }
      continue;
    }

    let rawText;
    try {
      rawText = await readBoundedResponseText(res);
    } catch (err) {
      if (err?.code === "RESPONSE_TOO_LARGE") throw err;
      const wrapped = new Error(
        `GitHub API response read failed: ${redactTokens(err instanceof Error ? err.message : String(err), [token]).slice(0, 200)}`,
      );
      wrapped.code = err?.name === "TimeoutError" || err?.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
      throw wrapped;
    }
    let data = null;
    let jsonParseError = false;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
        jsonParseError = true;
      }
    }

    if (!res.ok) {
      const detail = redactTokens(data?.message || rawText || `HTTP ${res.status}`, [token]).slice(0, 180);
      if (res.status === 404) {
        const err = new Error("GitHub repository or resource not found (404). Check owner/repo spelling or set GITHUB_TOKEN for private repos.");
        err.code = "NOT_FOUND";
        err.status = 404;
        err.rateLimit = rateLimit;
        throw err;
      }
      if (res.status === 401) {
        const msg = token
          ? "GitHub API authentication failed (401). Check your GITHUB_TOKEN or GH_TOKEN."
          : "GitHub API requires authentication (401) for /stargazers. Set GITHUB_TOKEN (e.g. GITHUB_TOKEN=$(gh auth token)) or rerun with --source forks or --source issues.";
        const err = new Error(msg);
        err.code = "UNAUTHORIZED";
        err.status = 401;
        err.rateLimit = rateLimit;
        throw err;
      }
      if (isRateLimitForbidden(res, rateLimit, retryAfterRaw, data?.message || rawText)) {
        const err = new Error(`GitHub API rate limit hit (${res.status}): ${detail.slice(0, 160)}`);
        err.code = "RATE_LIMITED";
        err.status = res.status;
        err.rateLimit = rateLimit;
        throw err;
      }
      if (res.status === 403) {
        const err = new Error(`GitHub API access denied (403): ${detail.slice(0, 160)}`);
        err.code = "FORBIDDEN";
        err.status = 403;
        err.rateLimit = rateLimit;
        throw err;
      }
      const err = new Error(`GitHub API error (${res.status}): ${detail}`);
      err.code = "HTTP_ERROR";
      err.status = res.status;
      err.rateLimit = rateLimit;
      throw err;
    }

    if (jsonParseError || data === null) {
      const err = new Error("GitHub API returned malformed or empty JSON on a successful response.");
      err.code = "INVALID_RESPONSE";
      err.status = res.status;
      err.rateLimit = rateLimit;
      throw err;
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
    signalSource: "stargazer",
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
  let fatalError = null;
  let hydratedSuccessCount = 0;
  let failedHydrations = 0;
  let firstFailureMsg = null;
  const active = new Set();

  const launchOne = (idx) => {
    const item = collected[idx];
    const p = (async () => {
      if (!item?.login) return;
      try {
        const userUrl = `https://api.github.com/users/${encodeURIComponent(item.login)}`;
        const resp = await githubFetch(
          userUrl,
          { method: "GET", headers: { Accept: "application/vnd.github+json" } },
          {
            ...net,
            reserve,
            canRetry: (rl) => {
              if (rl) latestRateLimit = mergeRateLimit(latestRateLimit, rl);
              if (stopHydrating) return false;
              if (typeof latestRateLimit?.remaining !== "number") return true;
              // Require strictly > reserve even after accounting for all currently active requests.
              return latestRateLimit.remaining - active.size > reserve;
            },
          },
        );
        latestRateLimit = mergeRateLimit(latestRateLimit, resp.rateLimit);
        if (
          !resp.data ||
          typeof resp.data !== "object" ||
          Array.isArray(resp.data) ||
          typeof resp.data.login !== "string" ||
          resp.data.login.trim().toLowerCase() !== item.login.toLowerCase()
        ) {
          const invalidErr = new Error("GitHub user profile endpoint returned an unexpected or mismatched JSON payload.");
          invalidErr.code = "INVALID_RESPONSE";
          throw invalidErr;
        }
        hydratedProfiles[idx] = normalizeRestUserProfile(resp.data, item.starredAt, item.signalSource || "stargazer");
        hydratedSuccessCount++;
      } catch (err) {
        if (err?.rateLimit) {
          latestRateLimit = mergeRateLimit(latestRateLimit, err.rateLimit);
        }
        if (err?.code === "RATE_LIMITED") {
          partial = true;
          partialReason = err.message;
          stopHydrating = true;
          return;
        }
        if (err?.code === "NOT_FOUND") {
          // Deleted or suspended user account — expected and non-fatal.
          return;
        }
        if (err?.code === "UNAUTHORIZED" || err?.code === "FORBIDDEN") {
          fatalError = err;
          stopHydrating = true;
          return;
        }
        // Unexpected transport/timeout/5xx error: preserve partial report and warn clearly.
        failedHydrations++;
        if (!firstFailureMsg) {
          firstFailureMsg = err instanceof Error ? err.message : String(err);
        }
        partial = true;
        if (!partialReason) {
          partialReason = `Profile hydration failed for one or more users (${firstFailureMsg}).`;
        }
      }
    })();
    active.add(p);
    p.finally(() => active.delete(p));
    return p;
  };

  while (!stopHydrating && nextIdx < toHydrateCount) {
    // Dynamically bound concurrent in-flight requests so remaining - inFlight never crosses reserve.
    let availableBudget = HYDRATE_CONCURRENCY - active.size;
    if (typeof latestRateLimit?.remaining === "number") {
      const quotaSlack = latestRateLimit.remaining - reserve - active.size;
      if (quotaSlack <= 0) {
        if (active.size > 0) {
          await Promise.race(active);
          continue;
        }
        partial = true;
        partialReason = `Stopped profile hydration at GitHub rate-limit reserve (${latestRateLimit.remaining} remaining). Set GITHUB_TOKEN for 5,000 req/hr access.`;
        stopHydrating = true;
        break;
      }
      availableBudget = Math.min(availableBudget, quotaSlack);
    }

    if (availableBudget <= 0) {
      await Promise.race(active);
      continue;
    }

    while (!stopHydrating && nextIdx < toHydrateCount && availableBudget > 0) {
      launchOne(nextIdx++);
      availableBudget--;
    }

    if (active.size > 0 && (nextIdx < toHydrateCount || active.size >= HYDRATE_CONCURRENCY)) {
      await Promise.race(active);
    }
  }

  if (active.size > 0) {
    await Promise.all(active);
  }

  if (fatalError) {
    throw fatalError;
  }

  if (failedHydrations > 0) {
    warnings.push(
      `Profile hydration failed for ${failedHydrations}/${toHydrateCount} user(s) (succeeded: ${hydratedSuccessCount}); affected profiles scored from partial metadata.`,
    );
  }
  if (hydrate > 0 && collected.length > toHydrateCount) {
    warnings.push(
      `Hydrated ${hydratedSuccessCount}/${collected.length} profiles (--hydrate cap ${hydrate}, max ${MAX_HYDRATE}).`,
    );
  }

  return {
    profiles: hydratedProfiles,
    hydratedCount: hydratedSuccessCount,
    rateLimit: latestRateLimit,
    partial,
    partialReason,
    warnings,
  };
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
      buildUrl: (page, perPage) =>
        `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/forks?per_page=${perPage}&page=${page}&sort=newest`,
    });
  }
  if (source === "issues" || source === "auto") {
    endpoints.push({
      kind: "issue",
      buildUrl: (page, perPage) =>
        `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues?state=all&per_page=${perPage}&page=${page}&sort=created&direction=desc`,
    });
  }

  let stopFetching = false;
  let hitRateLimit = false;
  let hitScanCap = false;
  let scanCapReason = null;
  let succeededEndpoints = 0;
  let firstNonRateLimitError = null;
  for (const ep of endpoints) {
    if (stopFetching || collected.length >= limit) break;
    const perPage = Math.min(100, limit);
    let epSucceeded = false;
    for (let page = 1; page <= MAX_COMMUNITY_PAGES && collected.length < limit; page++) {
      if (typeof latestRateLimit?.remaining === "number" && latestRateLimit.remaining <= reserve) {
        partial = true;
        hitRateLimit = true;
        partialReason = `Stopped fetching ${ep.kind}s at GitHub rate-limit reserve (${latestRateLimit.remaining} remaining).`;
        stopFetching = true;
        break;
      }
      let resp;
      try {
        resp = await githubFetch(ep.buildUrl(page, perPage), { method: "GET", headers: restHeaders }, net);
        latestRateLimit = mergeRateLimit(latestRateLimit, resp.rateLimit);
        if (!Array.isArray(resp.data)) {
          const shapeErr = new Error(`GitHub ${ep.kind}s endpoint returned non-array JSON.`);
          shapeErr.code = "INVALID_RESPONSE";
          throw shapeErr;
        }
      } catch (err) {
        if (err?.rateLimit) {
          latestRateLimit = mergeRateLimit(latestRateLimit, err.rateLimit);
        }
        if (err?.code === "RATE_LIMITED") {
          partial = true;
          hitRateLimit = true;
          partialReason = err.message;
          stopFetching = true;
          break;
        }
        if (source === "auto" && ep.kind === "issue" && err?.status === 410) {
          // Issues permanently disabled on repo: warn cleanly without marking partial when forks succeeded.
          warnings.push("Issues are disabled on this repository; skipped issues scan.");
          break;
        }
        if (source === "auto" && err?.code !== "UNAUTHORIZED" && err?.code !== "NOT_FOUND") {
          if (!firstNonRateLimitError) firstNonRateLimitError = err;
          warnings.push(`Skipped remaining ${ep.kind}s after error: ${err instanceof Error ? err.message : String(err)}`);
          partial = true;
          if (!partialReason) partialReason = err instanceof Error ? err.message : String(err);
          break;
        }
        throw err;
      }
      if (!epSucceeded) {
        epSucceeded = true;
        succeededEndpoints++;
      }
      const rows = resp.data;
      if (rows.length === 0) break;

      let hitSinceCutoff = false;
      for (const row of rows) {
        const createdAt = row?.created_at || null;
        if (since && createdAt) {
          const ts = Date.parse(createdAt);
          if (Number.isFinite(ts) && ts < since.cutoffMs) {
            hitSinceCutoff = true;
            break;
          }
        }
        const actor = ep.kind === "fork" ? row?.owner : row?.user;
        const login = actor?.login || "";
        if (!login || seenLogins.has(login.toLowerCase())) continue;
        seenLogins.add(login.toLowerCase());
        collected.push({
          login,
          type: actor?.type || "User",
          starredAt: createdAt,
          signalSource: ep.kind === "fork" ? "fork" : row?.pull_request ? "pr" : "issue",
        });
        if (collected.length >= limit) break;
      }

      if (hitSinceCutoff || rows.length < perPage) break;
      if (page === MAX_COMMUNITY_PAGES && collected.length < limit) {
        const capMsg = `Reached ${MAX_COMMUNITY_PAGES}-page community activity scan cap for ${ep.kind}s before filling --limit ${limit}.`;
        warnings.push(capMsg);
        hitScanCap = true;
        if (!scanCapReason) scanCapReason = capMsg;
      }
    }
  }

  // Only mark scan cap as partial if total collected profiles still fell short of --limit.
  if (hitScanCap && collected.length < limit) {
    partial = true;
    if (!partialReason) partialReason = scanCapReason;
  }

  // If every community endpoint failed with a non-rate-limit error, propagate the error instead of masking an outage.
  if (succeededEndpoints === 0 && !hitRateLimit && firstNonRateLimitError) {
    throw firstNonRateLimitError;
  }

  // Never launch hydration calls after hitting a primary or secondary rate limit during listing.
  const hydrated = hitRateLimit
    ? {
        profiles: collected.map((c) => normalizeRestUserProfile(c, c.starredAt, c.signalSource || "stargazer")),
        rateLimit: latestRateLimit,
        partial: true,
        partialReason,
        warnings: [],
      }
    : await hydrateRestProfiles(collected, {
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

  const net = { fetchImpl, token, timeoutMs, sleepImpl, maxRetryDelayMs, reserve };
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
    let sawAnyEdge = false;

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
        if (err?.rateLimit) rateLimit = mergeRateLimit(rateLimit, err.rateLimit);
        if (err?.code === "RATE_LIMITED") {
          partial = true;
          partialReason = err.message;
          break;
        }
        throw err;
      }

      rateLimit = mergeRateLimit(rateLimit, resp.rateLimit);
      if (typeof resp.data !== "object" || Array.isArray(resp.data)) {
        throw new Error("GitHub GraphQL endpoint returned an unexpected JSON shape.");
      }
      if (Array.isArray(resp.data?.errors) && resp.data.errors.length > 0) {
        const rateErr = resp.data.errors.find(
          (e) => e?.type === "RATE_LIMITED" || /rate limit/i.test(String(e?.message || "")),
        );
        if (rateErr) {
          partial = true;
          partialReason = `GitHub GraphQL rate limit hit: ${redactTokens(rateErr.message || "RATE_LIMITED", [token]).slice(0, 160)}`;
          break;
        }
        const msg = redactTokens(resp.data.errors[0]?.message || "GraphQL error", [token]).slice(0, 180);
        throw new Error(`GitHub GraphQL error: ${msg}`);
      }
      const repoNode = resp.data?.data?.repository;
      if (!repoNode || typeof repoNode !== "object") {
        throw new Error(`GitHub repository "${repo.fullName}" not found.`);
      }
      totalStars = typeof repoNode.stargazerCount === "number" ? repoNode.stargazerCount : totalStars;
      const conn = repoNode.stargazers;
      if (!conn || typeof conn !== "object" || !Array.isArray(conn.edges) || !conn.pageInfo || typeof conn.pageInfo !== "object") {
        const shapeErr = new Error("GitHub GraphQL stargazers response is missing required connection or pageInfo fields.");
        shapeErr.code = "INVALID_RESPONSE";
        throw shapeErr;
      }
      const edges = conn.edges;
      if (edges.length > 0) sawAnyEdge = true;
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

      const rawHasNext = Boolean(conn.pageInfo.hasNextPage);
      const endCursor = typeof conn.pageInfo.endCursor === "string" && conn.pageInfo.endCursor.length > 0
        ? conn.pageInfo.endCursor
        : null;
      if (rawHasNext && !hitSinceCutoff && edges.length > 0 && profiles.length < limit && !endCursor) {
        const cursorErr = new Error("GitHub GraphQL stargazers response indicated hasNextPage without an endCursor.");
        cursorErr.code = "INVALID_RESPONSE";
        throw cursorErr;
      }
      hasNext = rawHasNext && !hitSinceCutoff && edges.length > 0;
      cursor = endCursor;

      if (hasNext && profiles.length < limit && typeof rateLimit?.remaining === "number" && rateLimit.remaining <= reserve) {
        partial = true;
        partialReason = `Stopped at GitHub API rate-limit reserve (${rateLimit.remaining} remaining).`;
        break;
      }
    }

    // Only trigger restricted-stargazers fallback when GitHub returned zero edges at all (not when --since filtered them).
    if (!sawAnyEdge && typeof totalStars === "number" && totalStars > 0) {
      const restrictedNote =
        `GitHub restricts stargazer lists to repository maintainers (repo has ${totalStars.toLocaleString("en-US")} stars, 0 returned).`;
      if (source === "auto") {
        // REST endpoints use GitHub's `core` quota bucket, independent from the `graphql` bucket.
        const fallback = await fetchPublicActivity({
          repo,
          source: "auto",
          limit,
          since,
          hydrate,
          net,
          rateLimit: null,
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

    if (!sawAnyEdge && totalStars === 0) {
      warnings.push("Repository currently has 0 stars. Try --source forks or --source issues to inspect contributor signals.");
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
    if (err?.code === "RATE_LIMITED") {
      return {
        repo,
        mode: "rest",
        totalStars,
        since,
        partial: true,
        partialReason: err.message,
        rateLimit: mergeRateLimit(rateLimit, err.rateLimit),
        warnings,
        profiles: [],
      };
    }
    if (source === "auto" && (err?.code === "UNAUTHORIZED" || err?.code === "NOT_FOUND")) {
      const fallback = await fetchPublicActivity({
        repo,
        source: "auto",
        limit,
        since,
        hydrate,
        net,
        rateLimit: mergeRateLimit(rateLimit, err.rateLimit),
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
  if (!Array.isArray(firstResp.data)) {
    throw new Error("GitHub stargazers endpoint returned non-array JSON.");
  }
  rateLimit = mergeRateLimit(rateLimit, firstResp.rateLimit);
  const rawLastPage = parseLastPageFromLink(firstResp.res.headers?.get?.("link"));
  const lastPage = Math.min(rawLastPage, 400);

  if (rawLastPage > 400) {
    const capMsg =
      "Unauthenticated GitHub REST stargazer pagination caps at page 400 (40,000 stars); newer stargazers beyond page 400 were omitted. Set GITHUB_TOKEN for GraphQL newest-first access.";
    warnings.push(capMsg);
    partial = true;
    partialReason = capMsg;
  }

  const collected = [];
  let page = lastPage;
  let hitCutoff = false;
  let restRateLimited = false;

  while (page >= 1 && collected.length < limit && !hitCutoff) {
    let pageItems;
    if (page === 1) {
      pageItems = firstResp.data;
    } else {
      if (typeof rateLimit?.remaining === "number" && rateLimit.remaining <= reserve) {
        partial = true;
        restRateLimited = true;
        partialReason = `Stopped fetching stargazer pages at GitHub rate-limit reserve (${rateLimit.remaining} remaining). Set GITHUB_TOKEN for 5,000 req/hr GraphQL access.`;
        break;
      }
      const pageUrl = `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/stargazers?per_page=100&page=${page}`;
      try {
        const resp = await githubFetch(pageUrl, { method: "GET", headers: restHeaders }, net);
        rateLimit = mergeRateLimit(rateLimit, resp.rateLimit);
        if (!Array.isArray(resp.data)) {
          throw new Error("GitHub stargazers page returned non-array JSON.");
        }
        pageItems = resp.data;
      } catch (err) {
        if (err?.rateLimit) rateLimit = mergeRateLimit(rateLimit, err.rateLimit);
        if (err?.code === "RATE_LIMITED") {
          partial = true;
          restRateLimited = true;
          partialReason = err.message;
          break;
        }
        if (err?.status === 422 && collected.length > 0) {
          partial = true;
          partialReason = "GitHub REST pagination limit reached (422); set GITHUB_TOKEN for GraphQL access.";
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
      const login = entry?.user?.login || "";
      if (!login) continue;
      collected.push({
        login,
        type: entry?.user?.type || "User",
        starredAt,
        signalSource: "stargazer",
      });
      if (collected.length >= limit) break;
    }

    page--;
  }

  const hydrated = restRateLimited
    ? {
        profiles: collected.map((c) => normalizeRestUserProfile(c, c.starredAt, c.signalSource || "stargazer")),
        rateLimit,
        partial: true,
        partialReason,
        warnings: [],
      }
    : await hydrateRestProfiles(collected, { hydrate, net, rateLimit, reserve });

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
