-- HeyAlgo CLI v0.3.0 — Neon Serverless Postgres Schema
-- Apply via: npx --yes github:algominds-ai/heyalgo-cli db init  (or psql "$NEON_DATABASE_URL" -f sql/neon-schema.sql)

CREATE TABLE IF NOT EXISTS heyalgo_signal_snapshots (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  query TEXT NOT NULL,
  as_of TEXT,
  summary JSONB NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_heyalgo_signal_snapshots_created_at
  ON heyalgo_signal_snapshots (created_at DESC);

CREATE TABLE IF NOT EXISTS heyalgo_eval_runs (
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
);

CREATE INDEX IF NOT EXISTS idx_heyalgo_eval_runs_created_at
  ON heyalgo_eval_runs (created_at DESC);

CREATE TABLE IF NOT EXISTS heyalgo_account_decisions (
  id BIGSERIAL PRIMARY KEY,
  query TEXT NOT NULL,
  domain TEXT,
  answers JSONB NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_heyalgo_account_decisions_created_at
  ON heyalgo_account_decisions (created_at DESC);
