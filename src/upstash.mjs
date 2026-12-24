import { createHash } from "node:crypto";

const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_CACHE_TTL_SECONDS = 3600;
const MAX_CACHE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days

function isLocalHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

export function validateRestEndpoint(rawUrl, label) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`Missing ${label}.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid ${label}: must be a valid URL.`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLocalHttp = parsed.protocol === "http:" && isLocalHostname(parsed.hostname);
  if (!isHttps && !isLocalHttp) {
    throw new Error(`Invalid ${label}: must use https:// (or http://localhost for local tests).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${label}: must not embed credentials in the URL.`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function redactToken(text, token) {
  const raw = String(text ?? "");
  if (!token) return raw;
  return raw.split(token).join("[REDACTED]");
}

export function resolveUpstashRedisConfig(env = process.env) {
  const rawUrl = env?.UPSTASH_REDIS_REST_URL?.trim();
  const token = env?.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!rawUrl || !token) return null;
  return {
    url: validateRestEndpoint(rawUrl, "UPSTASH_REDIS_REST_URL"),
    token,
  };
}

export function requireUpstashRedisConfig(env = process.env) {
  const cfg = resolveUpstashRedisConfig(env);
  if (!cfg) {
    throw new Error(
      "Missing Upstash Redis configuration. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (https://console.upstash.com).",
    );
  }
  return cfg;
}

export function resolveUpstashVectorConfig(env = process.env) {
  const rawUrl = env?.UPSTASH_VECTOR_REST_URL?.trim();
  const token = env?.UPSTASH_VECTOR_REST_TOKEN?.trim();
  if (!rawUrl || !token) return null;
  return {
    url: validateRestEndpoint(rawUrl, "UPSTASH_VECTOR_REST_URL"),
    token,
  };
}

export function requireUpstashVectorConfig(env = process.env) {
  const cfg = resolveUpstashVectorConfig(env);
  if (!cfg) {
    throw new Error(
      "Missing Upstash Vector configuration. Set UPSTASH_VECTOR_REST_URL and UPSTASH_VECTOR_REST_TOKEN (https://console.upstash.com).",
    );
  }
  return cfg;
}

function canonicalize(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

export function buildCacheKey(namespace, payload) {
  const safeNamespace = String(namespace || "default")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, "-")
    .slice(0, 64);
  const hash = createHash("sha256")
    .update(JSON.stringify(canonicalize(payload)))
    .digest("hex")
    .slice(0, 32);
  return `heyalgo:${safeNamespace}:${hash}`;
}

export function parseCacheTtl(raw, defaultTtl = DEFAULT_CACHE_TTL_SECONDS, flagName = "--cache-ttl") {
  if (raw === undefined || raw === null || raw === "") return defaultTtl;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected an integer number of seconds (1..${MAX_CACHE_TTL_SECONDS}).`);
  }
  const n = Number(str);
  if (n < 1 || n > MAX_CACHE_TTL_SECONDS) {
    throw new Error(`Invalid ${flagName} "${raw}". Must be between 1 and ${MAX_CACHE_TTL_SECONDS} seconds.`);
  }
  return n;
}

async function upstashRequest(url, token, { method = "POST", body = undefined } = {}, ctx = {}) {
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = ctx.timeoutMs || DEFAULT_TIMEOUT_MS;
  const init = {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (err) {
    throw new Error(`Upstash request failed: ${redactToken(err instanceof Error ? err.message : String(err), token)}`);
  }
  const raw = await res.text();
  let parsed = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const rawDetail = parsed?.error || parsed?.message || raw || `HTTP ${res.status}`;
    const safeDetail = redactToken(rawDetail, token).slice(0, 200);
    throw new Error(`Upstash API error (${res.status}): ${safeDetail}`);
  }
  if (parsed && typeof parsed === "object" && typeof parsed.error === "string" && parsed.error) {
    throw new Error(`Upstash error: ${redactToken(parsed.error, token)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Upstash API returned a malformed non-JSON response.");
  }
  return parsed;
}

export async function upstashRedisCommand(commandArgs, ctx = {}) {
  if (!Array.isArray(commandArgs) || commandArgs.length === 0) {
    throw new Error("Upstash Redis command must be a non-empty array.");
  }
  const cfg = requireUpstashRedisConfig(ctx.env);
  const data = await upstashRequest(cfg.url, cfg.token, { method: "POST", body: commandArgs }, ctx);
  if (!Object.hasOwn(data, "result")) {
    throw new Error("Upstash Redis response is missing expected \"result\" field.");
  }
  return data.result;
}

export async function upstashPing(ctx = {}) {
  const started = Date.now();
  const result = await upstashRedisCommand(["PING"], ctx);
  return {
    ok: String(result).toUpperCase() === "PONG",
    result: String(result ?? ""),
    latencyMs: Date.now() - started,
  };
}

export async function upstashGet(key, ctx = {}) {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("Cache key is required.");
  }
  return upstashRedisCommand(["GET", key.trim()], ctx);
}

export async function upstashSet(key, value, ttlSeconds = DEFAULT_CACHE_TTL_SECONDS, ctx = {}, flagName = "--cache-ttl") {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("Cache key is required.");
  }
  const ttl = parseCacheTtl(ttlSeconds, DEFAULT_CACHE_TTL_SECONDS, flagName);
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  const ack = await upstashRedisCommand(["SET", key.trim(), serialized, "EX", String(ttl)], ctx);
  if (String(ack).toUpperCase() !== "OK") {
    throw new Error(`Upstash SET did not return OK acknowledgment (got ${JSON.stringify(ack)}).`);
  }
  return ack;
}

export async function upstashDel(key, ctx = {}) {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error("Cache key is required.");
  }
  return upstashRedisCommand(["DEL", key.trim()], ctx);
}

const CACHE_BEST_EFFORT_TIMEOUT_MS = 3_000;

export async function withUpstashCache(
  { namespace, payload, ttlSeconds = DEFAULT_CACHE_TTL_SECONDS, compute, validate = null },
  ctx = {},
) {
  // Validate configuration and TTL up front before running compute() (which may incur API spend).
  requireUpstashRedisConfig(ctx.env);
  const validatedTtl = parseCacheTtl(ttlSeconds);
  const key = buildCacheKey(namespace, payload);
  const cacheCtx = { ...ctx, timeoutMs: ctx.timeoutMs ?? CACHE_BEST_EFFORT_TIMEOUT_MS };
  const nowMs = Date.now();
  let cacheError = null;
  try {
    const cachedRaw = await upstashGet(key, cacheCtx);
    if (typeof cachedRaw === "string" && cachedRaw.length > 0) {
      try {
        const parsed = JSON.parse(cachedRaw);
        let candidate = parsed;
        let fresh = true;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.__heyalgoCacheV === 1) {
          const ageMs = nowMs - Number(parsed.cachedAt ?? 0);
          fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= validatedTtl * 1000;
          candidate = parsed.data;
        }
        if (fresh && (typeof validate !== "function" || validate(candidate))) {
          return { hit: true, key, value: candidate };
        }
      } catch {
        // Corrupt cache entry: recompute and overwrite.
      }
    }
  } catch (err) {
    cacheError = err instanceof Error ? err.message : String(err);
  }
  const value = await compute();
  if (!cacheError) {
    try {
      const wrapped = { __heyalgoCacheV: 1, cachedAt: Date.now(), data: value };
      await upstashSet(key, wrapped, validatedTtl, cacheCtx);
    } catch (err) {
      cacheError = err instanceof Error ? err.message : String(err);
    }
  }
  return cacheError ? { hit: false, key, value, cacheError } : { hit: false, key, value };
}

export async function upstashVectorInfo(ctx = {}) {
  const cfg = requireUpstashVectorConfig(ctx.env);
  const started = Date.now();
  const data = await upstashRequest(`${cfg.url}/info`, cfg.token, { method: "GET" }, ctx);
  return {
    ok: true,
    latencyMs: Date.now() - started,
    info: data?.result ?? data ?? {},
  };
}

export async function upstashVectorUpsert({ id, data, metadata = {} }, ctx = {}) {
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("Vector document --id is required.");
  }
  if (typeof data !== "string" || !data.trim()) {
    throw new Error("Vector document --data text is required.");
  }
  const cfg = requireUpstashVectorConfig(ctx.env);
  const res = await upstashRequest(
    `${cfg.url}/upsert-data`,
    cfg.token,
    {
      method: "POST",
      body: { id: id.trim(), data: data.trim(), metadata },
    },
    ctx,
  );
  if (!Object.hasOwn(res, "result") || res.result === null || res.result === undefined || res.result === "") {
    throw new Error("Upstash Vector upsert did not return a confirmation result.");
  }
  return {
    id: id.trim(),
    result: res.result,
  };
}

export async function upstashVectorQuery(queryText, { topK = 5 } = {}, ctx = {}) {
  if (typeof queryText !== "string" || !queryText.trim()) {
    throw new Error("Vector query text is required.");
  }
  const k = Number(topK);
  if (!Number.isInteger(k) || k < 1 || k > 50) {
    throw new Error(`Invalid --top-k "${topK}". Expected integer 1..50.`);
  }
  const cfg = requireUpstashVectorConfig(ctx.env);
  const res = await upstashRequest(
    `${cfg.url}/query-data`,
    cfg.token,
    {
      method: "POST",
      body: {
        data: queryText.trim(),
        topK: k,
        includeMetadata: true,
        includeData: true,
      },
    },
    ctx,
  );
  if (!Object.hasOwn(res, "result") || !Array.isArray(res.result)) {
    throw new Error("Upstash Vector query returned a malformed result (expected array).");
  }
  return {
    query: queryText.trim(),
    matches: res.result,
  };
}
