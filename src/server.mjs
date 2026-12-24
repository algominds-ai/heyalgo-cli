import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { exaDiff, exaSearch } from "./exa.mjs";
import { neonSaveSnapshot, requireNeonConfig, resolveNeonAiGatewayConfig, resolveNeonConfig } from "./neon.mjs";
import { analyzeSignals, resolveAiApiMode, resolveAiProviderConfig } from "./openai.mjs";
import { captureSentryException, resolveSentryConfig } from "./sentry.mjs";
import {
  DEFAULT_CACHE_TTL_SECONDS,
  parseCacheTtl,
  requireUpstashRedisConfig,
  resolveUpstashRedisConfig,
  resolveUpstashVectorConfig,
  withUpstashCache,
} from "./upstash.mjs";

const MAX_BODY_BYTES = 64 * 1024;

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest();
}

export function verifyBearerToken(authHeader, expectedToken) {
  if (typeof expectedToken !== "string" || !expectedToken.trim()) return false;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(expectedToken.trim()));
}

export function inspectIntegrationStatus(env = process.env) {
  const safeCheck = (fn) => {
    try {
      return Boolean(fn());
    } catch {
      return false;
    }
  };
  return {
    exa: Boolean(env?.EXA_API_KEY?.trim()),
    openai: Boolean(env?.OPENAI_API_KEY?.trim()),
    upstashRedis: safeCheck(() => resolveUpstashRedisConfig(env)),
    upstashVector: safeCheck(() => resolveUpstashVectorConfig(env)),
    neonPostgres: safeCheck(() => resolveNeonConfig(env)),
    neonAiGateway: safeCheck(() => resolveNeonAiGatewayConfig(env)),
    sentry: safeCheck(() => resolveSentryConfig(env)),
    serverTokenConfigured: Boolean(env?.HEYALGO_SERVER_TOKEN?.trim()),
  };
}

function renderDashboardHtml(version, integrations) {
  const integrationsCard = integrations
    ? (() => {
        const rows = [
          ["Exa Search / Snapshot / Decisions", "EXA_API_KEY", integrations.exa],
          ["OpenAI Responses API / Codex", "OPENAI_API_KEY", integrations.openai],
          ["Upstash Redis Cache", "UPSTASH_REDIS_REST_URL + TOKEN", integrations.upstashRedis],
          ["Upstash Vector Index", "UPSTASH_VECTOR_REST_URL + TOKEN", integrations.upstashVector],
          ["Neon Serverless Postgres", "NEON_DATABASE_URL", integrations.neonPostgres],
          ["Neon AI Gateway", "NEON_AI_GATEWAY_URL + KEY", integrations.neonAiGateway],
          ["Sentry Opt-In Error Reporting", "HEYALGO_SENTRY_DSN", integrations.sentry],
          ["Worker API Auth Guard", "HEYALGO_SERVER_TOKEN", integrations.serverTokenConfigured],
        ]
          .map(
            ([label, envHint, enabled]) => `<tr>
        <td>${escapeHtml(label)}</td>
        <td><code>${escapeHtml(envHint)}</code></td>
        <td><span class="pill ${enabled ? "ok" : "idle"}">${enabled ? "CONFIGURED" : "OPTIONAL"}</span></td>
      </tr>`,
          )
          .join("\n");
        return `<div class="card">
      <h2 style="margin:0 0 8px;font-size:1.1rem">Configured Stack Integrations</h2>
      <table>
        <thead><tr><th>Integration</th><th>Env Var</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
      })()
    : `<div class="card">
      <h2 style="margin:0 0 8px;font-size:1.1rem">Configured Stack Integrations</h2>
      <p>Integration details are hidden on unauthenticated requests (<code>HEYALGO_HIDE_HEALTH_DETAILS=true</code>). Pass <code>Authorization: Bearer $HEYALGO_SERVER_TOKEN</code> to view integration status.</p>
    </div>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>HeyAlgo Open-Source Signal Worker (v${escapeHtml(version)})</title>
  <style>
    :root { color-scheme: dark; --bg: #0b0d12; --card: #131823; --border: #242c3d; --text: #eef2ff; --muted: #93a0b8; --ok: #22c55e; --accent: #38bdf8; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 32px 20px; line-height: 1.5; }
    main { max-width: 860px; margin: 0 auto; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; margin-bottom: 20px; }
    h1 { margin: 0 0 6px; font-size: 1.5rem; }
    p { margin: 0 0 12px; color: var(--muted); }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); font-size: 0.92rem; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { background: #090b10; border: 1px solid var(--border); border-radius: 8px; padding: 14px; overflow-x: auto; font-size: 0.85rem; color: #dbeafe; }
    .pill { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
    .pill.ok { background: rgba(34,197,94,0.16); color: #86efac; border: 1px solid rgba(34,197,94,0.4); }
    .pill.idle { background: rgba(148,163,184,0.12); color: var(--muted); border: 1px solid var(--border); }
    a { color: var(--accent); text-decoration: none; }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <h1>HeyAlgo Open-Source Signal Worker <small style="color:var(--muted)">v${escapeHtml(version)}</small></h1>
      <p>Zero-dependency MIT-licensed AI search, temporal diff, OpenAI Responses API structured signal analysis, Upstash Redis cache, and Neon Postgres persistence worker. Ready for 1-click Railway deployment.</p>
      <p><a href="/health">/health</a> · <a href="https://github.com/algominds-ai/heyalgo-cli" rel="noopener">GitHub Repo</a></p>
    </div>
    ${integrationsCard}
    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.1rem">API Endpoints (Bearer Auth via <code>HEYALGO_SERVER_TOKEN</code>)</h2>
      <pre>curl -sS -X POST http://localhost:8080/api/search \\
  -H "Authorization: Bearer $HEYALGO_SERVER_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"query":"Series A dev tools hiring","numResults":5,"cache":true}'</pre>
    </div>
  </main>
</body>
</html>`;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = new Error("Request body must be a JSON object.");
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err?.statusCode) throw err;
    const parseErr = new Error("Invalid JSON request body.");
    parseErr.statusCode = 400;
    throw parseErr;
  }
}

function isValidSearchCacheEntry(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.results));
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(`${JSON.stringify(payload)}\n`);
}

const SERVER_CONFIG_ERR_RE =
  /^(?:Missing (?:EXA_API_KEY|OPENAI_API_KEY|NEON_DATABASE_URL|Neon AI Gateway|Upstash)\b|Invalid (?:OPENAI_BASE_URL|NEON_DATABASE_URL|NEON_AI_GATEWAY_URL|UPSTASH_))/i;

export function createSignalServer({ version = "0.4.0" } = {}, ctx = {}) {
  const env = ctx.env || process.env;
  const hideHealthDetails = String(env?.HEYALGO_HIDE_HEALTH_DETAILS || "").trim().toLowerCase() === "true";

  return createServer(async (req, res) => {
    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL." });
      return;
    }
    const path = reqUrl.pathname;

    try {
      const expectedToken = env?.HEYALGO_SERVER_TOKEN?.trim() || "";
      const isAuthenticated = Boolean(expectedToken && verifyBearerToken(req.headers.authorization, expectedToken));

      if (req.method === "GET" && path === "/health") {
        const showIntegrations = !hideHealthDetails || isAuthenticated;
        sendJson(res, 200, {
          ok: true,
          service: "heyalgo-signal-worker",
          version,
          ...(showIntegrations ? { integrations: inspectIntegrationStatus(env) } : {}),
        });
        return;
      }

      if (req.method === "GET" && path === "/") {
        const showIntegrations = !hideHealthDetails || isAuthenticated;
        const html = renderDashboardHtml(version, showIntegrations ? inspectIntegrationStatus(env) : null);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "POST" && (path === "/api/search" || path === "/api/diff" || path === "/api/analyze")) {
        if (!expectedToken) {
          sendJson(res, 503, {
            error: "API routes disabled: set HEYALGO_SERVER_TOKEN to enable authenticated endpoints.",
          });
          return;
        }
        if (!isAuthenticated) {
          sendJson(res, 401, { error: "Unauthorized: valid Bearer token required." });
          return;
        }

        const body = await readJsonBody(req);
        const supportsCache = path === "/api/search" || path === "/api/analyze";
        const supportsPersist = path === "/api/diff" || path === "/api/analyze";

        if (!supportsCache && body.cache !== undefined && body.cache !== false) {
          const err = new Error(`Option "cache" is not supported on ${path}.`);
          err.statusCode = 400;
          throw err;
        }
        if (!supportsPersist && body.persist !== undefined && body.persist !== null && body.persist !== false) {
          const err = new Error(`Option "persist" is not supported on ${path}.`);
          err.statusCode = 400;
          throw err;
        }

        const useCache = supportsCache && body.cache === true;
        const persistNeon = supportsPersist && body.persist === "neon";

        if (supportsPersist && body.persist !== undefined && body.persist !== null && body.persist !== false && !persistNeon) {
          const err = new Error(`Unsupported persist target "${body.persist}". Supported: "neon".`);
          err.statusCode = 400;
          throw err;
        }
        let validatedCacheTtl = DEFAULT_CACHE_TTL_SECONDS;
        if (useCache) {
          try {
            validatedCacheTtl = parseCacheTtl(body.cacheTtl, DEFAULT_CACHE_TTL_SECONDS, "cacheTtl");
          } catch (err) {
            err.statusCode = 400;
            throw err;
          }
          try {
            requireUpstashRedisConfig(env);
          } catch (err) {
            err.statusCode = 503;
            throw err;
          }
        }
        if (persistNeon) {
          try {
            requireNeonConfig(env);
          } catch (err) {
            err.statusCode = 503;
            throw err;
          }
        }

        if (path === "/api/search") {
          const searchOpts = {
            numResults: body.numResults,
            type: body.type,
            snapshotAsOf: body.asOf,
            includeDomains: body.includeDomains,
            excludeDomains: body.excludeDomains,
          };
          const run = () => exaSearch(body.query, searchOpts, ctx);
          if (useCache) {
            const cached = await withUpstashCache(
              {
                namespace: "exa:search",
                payload: { query: body.query, ...searchOpts },
                ttlSeconds: validatedCacheTtl,
                compute: run,
                validate: isValidSearchCacheEntry,
              },
              ctx,
            );
            sendJson(res, 200, {
              ...cached.value,
              cache: {
                hit: cached.hit,
                key: cached.key,
                ...(cached.cacheError ? { error: cached.cacheError } : {}),
              },
            });
            return;
          }
          const result = await run();
          sendJson(res, 200, result);
          return;
        }

        if (path === "/api/diff") {
          const result = await exaDiff(
            body.query,
            {
              asOf: body.asOf,
              numResults: body.numResults,
              type: body.type,
              includeDomains: body.includeDomains,
              excludeDomains: body.excludeDomains,
            },
            ctx,
          );
          if (persistNeon) {
            try {
              const saved = await neonSaveSnapshot(
                { kind: "diff", query: result.query, asOf: result.asOf, summary: result.summary, payload: result },
                ctx,
              );
              sendJson(res, 200, { ...result, persisted: { provider: "neon", id: saved.id } });
            } catch (persistErr) {
              await captureSentryException(persistErr, { route: path, stage: "neon_persist" }, { ...ctx, release: `heyalgo-cli@${version}` });
              sendJson(res, 207, {
                ...result,
                persisted: { provider: "neon", error: persistErr instanceof Error ? persistErr.message : String(persistErr) },
              });
            }
            return;
          }
          sendJson(res, 200, result);
          return;
        }

        if (path === "/api/analyze") {
          let resolvedApi;
          try {
            resolvedApi = resolveAiApiMode(body.api, body.gateway || "openai", env);
          } catch (err) {
            err.statusCode = 400;
            throw err;
          }
          try {
            resolveAiProviderConfig(body.gateway || "openai", env);
          } catch (err) {
            err.statusCode = SERVER_CONFIG_ERR_RE.test(err instanceof Error ? err.message : "") ? 503 : 400;
            throw err;
          }
          const searchOpts = {
            numResults: body.numResults ?? 5,
            type: body.type,
            snapshotAsOf: body.asOf,
            includeDomains: body.includeDomains,
            excludeDomains: body.excludeDomains,
          };
          let searchRes;
          let cacheMeta = null;
          if (useCache) {
            const cached = await withUpstashCache(
              {
                namespace: "signal:evidence",
                payload: { query: body.query, ...searchOpts },
                ttlSeconds: validatedCacheTtl,
                compute: () => exaSearch(body.query, searchOpts, ctx),
                validate: isValidSearchCacheEntry,
              },
              ctx,
            );
            searchRes = cached.value;
            cacheMeta = {
              hit: cached.hit,
              key: cached.key,
              ...(cached.cacheError ? { error: cached.cacheError } : {}),
            };
          } else {
            searchRes = await exaSearch(body.query, searchOpts, ctx);
          }
          const analysis = await analyzeSignals(
            {
              query: body.query,
              asOf: body.asOf,
              evidence: searchRes.results || [],
              model: body.model,
              gateway: body.gateway,
              api: resolvedApi,
            },
            ctx,
          );
          if (persistNeon) {
            try {
              const saved = await neonSaveSnapshot(
                {
                  kind: "signal_analysis",
                  query: analysis.query,
                  asOf: analysis.asOf,
                  summary: { confidence: analysis.confidence, signalCount: analysis.signals.length },
                  payload: analysis,
                },
                ctx,
              );
              sendJson(res, 200, {
                ...analysis,
                ...(cacheMeta ? { cache: cacheMeta } : {}),
                persisted: { provider: "neon", id: saved.id },
              });
            } catch (persistErr) {
              await captureSentryException(persistErr, { route: path, stage: "neon_persist" }, { ...ctx, release: `heyalgo-cli@${version}` });
              sendJson(res, 207, {
                ...analysis,
                ...(cacheMeta ? { cache: cacheMeta } : {}),
                persisted: { provider: "neon", error: persistErr instanceof Error ? persistErr.message : String(persistErr) },
              });
            }
            return;
          }
          sendJson(res, 200, cacheMeta ? { ...analysis, cache: cacheMeta } : analysis);
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let status;
      if (typeof err?.statusCode === "number") {
        status = err.statusCode;
      } else if (SERVER_CONFIG_ERR_RE.test(msg)) {
        status = 503;
      } else if (/^(Invalid|Missing|Usage:|Unsupported|Expected|Unknown|Option)/i.test(msg)) {
        status = 400;
      } else {
        status = 502;
      }
      if (status >= 500) {
        await captureSentryException(err, { route: path }, { ...ctx, release: `heyalgo-cli@${version}` });
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: msg });
      }
    }
  });
}
