import { validateRestEndpoint } from "./upstash.mjs";

const DEFAULT_TIMEOUT_MS = 20_000;

export const NEON_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS heyalgo_signal_snapshots (
    id BIGSERIAL PRIMARY KEY,
    kind TEXT NOT NULL,
    query TEXT NOT NULL,
    as_of TEXT,
    summary JSONB NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_heyalgo_signal_snapshots_created_at
    ON heyalgo_signal_snapshots (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS heyalgo_eval_runs (
    id BIGSERIAL PRIMARY KEY,
    suite TEXT NOT NULL,
    total_cases INTEGER NOT NULL,
    passed INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    pass_rate DOUBLE PRECISION NOT NULL,
    p50_latency_ms INTEGER,
    p95_latency_ms INTEGER,
    judge_model TEXT,
    avg_judge_score DOUBLE PRECISION,
    report JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_heyalgo_eval_runs_created_at
    ON heyalgo_eval_runs (created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS heyalgo_account_decisions (
    id BIGSERIAL PRIMARY KEY,
    query TEXT NOT NULL,
    domain TEXT,
    answers JSONB NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_heyalgo_account_decisions_created_at
    ON heyalgo_account_decisions (created_at DESC)`,
];

const HISTORY_QUERIES = {
  snapshots:
    "SELECT id, kind, query, as_of, summary, created_at FROM heyalgo_signal_snapshots ORDER BY created_at DESC LIMIT $1",
  evals:
    "SELECT id, suite, total_cases, passed, failed, pass_rate, p50_latency_ms, judge_model, avg_judge_score, created_at FROM heyalgo_eval_runs ORDER BY created_at DESC LIMIT $1",
  decisions:
    "SELECT id, query, domain, answers, created_at FROM heyalgo_account_decisions ORDER BY created_at DESC LIMIT $1",
};

function redactConnectionString(text, connectionString, password) {
  let out = String(text ?? "");
  if (connectionString) out = out.split(connectionString).join("[REDACTED_NEON_URL]");
  if (password && password.length > 0) {
    out = out.split(password).join("[REDACTED]");
    try {
      const decoded = decodeURIComponent(password);
      if (decoded && decoded !== password) {
        out = out.split(decoded).join("[REDACTED]");
      }
    } catch {
      // Ignore malformed percent-encoding.
    }
  }
  return out.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_POSTGRES_URL]");
}

export function resolveNeonConfig(env = process.env) {
  const connectionString = env?.NEON_DATABASE_URL?.trim();
  if (!connectionString) return null;

  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error("Invalid NEON_DATABASE_URL: must be a valid postgres:// or postgresql:// URI.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Invalid NEON_DATABASE_URL: protocol must be postgres:// or postgresql://.");
  }
  if (!parsed.hostname) {
    throw new Error("Invalid NEON_DATABASE_URL: hostname is required.");
  }

  const explicitEndpoint = env?.NEON_HTTP_ENDPOINT?.trim();
  const httpEndpoint = explicitEndpoint
    ? validateRestEndpoint(explicitEndpoint, "NEON_HTTP_ENDPOINT")
    : `https://${parsed.hostname}/sql`;

  return {
    connectionString,
    httpEndpoint,
    host: parsed.hostname,
    database: parsed.pathname.replace(/^\//, "") || "neondb",
    password: parsed.password || "",
  };
}

export function requireNeonConfig(env = process.env) {
  const cfg = resolveNeonConfig(env);
  if (!cfg) {
    throw new Error(
      "Missing NEON_DATABASE_URL. Create a free Neon Postgres database at https://neon.com and export NEON_DATABASE_URL.",
    );
  }
  return cfg;
}

export function resolveNeonAiGatewayConfig(env = process.env) {
  const rawUrl = env?.NEON_AI_GATEWAY_URL?.trim();
  const apiKey = env?.NEON_AI_GATEWAY_KEY?.trim();
  if (!rawUrl || !apiKey) return null;
  return {
    baseUrl: validateRestEndpoint(rawUrl, "NEON_AI_GATEWAY_URL"),
    apiKey,
  };
}

export async function neonSql(query, params = [], ctx = {}) {
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("Neon SQL query must be a non-empty string.");
  }
  const cfg = requireNeonConfig(ctx.env);
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = ctx.timeoutMs || DEFAULT_TIMEOUT_MS;
  const expectRows = Boolean(ctx.expectRows);

  let res;
  try {
    res = await fetchImpl(cfg.httpEndpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "Neon-Connection-String": cfg.connectionString,
      },
      body: JSON.stringify({ query, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(
      `Neon SQL HTTP request failed: ${redactConnectionString(
        err instanceof Error ? err.message : String(err),
        cfg.connectionString,
        cfg.password,
      ).slice(0, 200)}`,
    );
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
    const rawDetail = parsed?.message || parsed?.error || raw || `HTTP ${res.status}`;
    const safeDetail = redactConnectionString(rawDetail, cfg.connectionString, cfg.password).slice(0, 200);
    throw new Error(`Neon SQL error (${res.status}): ${safeDetail}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (!Array.isArray(parsed.rows) && typeof parsed.rowCount !== "number" && typeof parsed.command !== "string")
  ) {
    throw new Error("Neon SQL returned a malformed response envelope.");
  }
  if (expectRows && !Array.isArray(parsed.rows)) {
    throw new Error("Neon SQL response is missing expected \"rows\" array.");
  }
  const rows = Array.isArray(parsed.rows) ? parsed.rows : [];
  return {
    rows,
    rowCount: typeof parsed.rowCount === "number" ? parsed.rowCount : rows.length,
  };
}

export async function neonInitSchema(ctx = {}) {
  const started = Date.now();
  for (const stmt of NEON_SCHEMA_STATEMENTS) {
    await neonSql(stmt, [], ctx);
  }
  const cfg = requireNeonConfig(ctx.env);
  return {
    ok: true,
    host: cfg.host,
    database: cfg.database,
    tables: ["heyalgo_signal_snapshots", "heyalgo_eval_runs", "heyalgo_account_decisions"],
    latencyMs: Date.now() - started,
  };
}

function requireInsertedRow(res, tableLabel) {
  const row = res?.rows?.[0];
  if (!row || row.id === undefined || row.id === null) {
    throw new Error(`Neon INSERT into ${tableLabel} did not return a confirmed row ID.`);
  }
  return row;
}

export async function neonSaveSnapshot({ kind, query, asOf = null, summary = {}, payload = {} }, ctx = {}) {
  const res = await neonSql(
    `INSERT INTO heyalgo_signal_snapshots (kind, query, as_of, summary, payload)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
     RETURNING id, created_at`,
    [String(kind || "diff"), String(query || ""), asOf || null, JSON.stringify(summary), JSON.stringify(payload)],
    ctx,
  );
  return requireInsertedRow(res, "heyalgo_signal_snapshots");
}

export async function neonSaveEvalRun(report, ctx = {}) {
  const res = await neonSql(
    `INSERT INTO heyalgo_eval_runs
      (suite, total_cases, passed, failed, pass_rate, p50_latency_ms, p95_latency_ms, judge_model, avg_judge_score, report)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     RETURNING id, created_at`,
    [
      String(report?.suite || "unnamed"),
      Number(report?.totalCases ?? 0),
      Number(report?.passed ?? 0),
      Number(report?.failed ?? 0),
      Number(report?.passRate ?? 0),
      typeof report?.p50LatencyMs === "number" && Number.isFinite(report.p50LatencyMs)
        ? Math.round(report.p50LatencyMs)
        : null,
      typeof report?.p95LatencyMs === "number" && Number.isFinite(report.p95LatencyMs)
        ? Math.round(report.p95LatencyMs)
        : null,
      report?.judge?.model ?? null,
      report?.judge?.avgScore ?? null,
      JSON.stringify(report ?? {}),
    ],
    ctx,
  );
  return requireInsertedRow(res, "heyalgo_eval_runs");
}

export async function neonSaveDecision({ query, domain = null, answers = {}, payload = {} }, ctx = {}) {
  const res = await neonSql(
    `INSERT INTO heyalgo_account_decisions (query, domain, answers, payload)
     VALUES ($1, $2, $3::jsonb, $4::jsonb)
     RETURNING id, created_at`,
    [String(query || ""), domain || null, JSON.stringify(answers), JSON.stringify(payload)],
    ctx,
  );
  return requireInsertedRow(res, "heyalgo_account_decisions");
}

export async function neonQueryHistory({ table = "snapshots", limit = 10 } = {}, ctx = {}) {
  const normalizedTable = String(table || "snapshots").trim().toLowerCase();
  if (!Object.hasOwn(HISTORY_QUERIES, normalizedTable)) {
    throw new Error(`Invalid --table "${table}". Expected one of: snapshots, evals, decisions.`);
  }
  const sql = HISTORY_QUERIES[normalizedTable];
  const parsedLimit = Number(limit);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new Error(`Invalid --limit "${limit}". Expected integer 1..100.`);
  }
  const res = await neonSql(sql, [parsedLimit], { ...ctx, expectRows: true });
  return {
    table: normalizedTable,
    count: res.rows.length,
    rows: res.rows,
  };
}
