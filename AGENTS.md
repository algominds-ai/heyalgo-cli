# AGENTS.md — HeyAlgo CLI (`algominds-ai/heyalgo-cli`)

Guidance for coding agents (**OpenAI Codex**, **Claude Code**, **Antigravity**, **Cursor**) contributing to `heyalgo-cli`.

## Architecture & Invariants

- **Zero runtime npm dependencies:** Keep `"dependencies"` absent from `package.json`. Use Node 20+ built-ins (`fetch`, `node:http`, `node:crypto`, `node:fs`, `node:url`, `node:test`).
- **BYOK, opt-in integrations:**
  - `src/bench.mjs` + `evals/search-benchmark.eval.json` — Zero-dependency multi-provider AI Search API benchmark (`EXA_API_KEY`, `TAVILY_API_KEY`, `BRAVE_API_KEY`, `SERPER_API_KEY`, `FIRECRAWL_API_KEY`, `PERPLEXITY_API_KEY`).
  - `src/exa.mjs` — Exa Search, Contents, Snapshot, Decisions, Temporal Diff, and Eval runner (`EXA_API_KEY`).
  - `src/openai.mjs` — OpenAI Chat Completions & Neon AI Gateway signal analysis + LLM-as-Judge eval grading (`OPENAI_API_KEY` / `NEON_AI_GATEWAY_*`).
  - `src/upstash.mjs` — Upstash Redis REST caching & Upstash Vector semantic indexing (`UPSTASH_REDIS_REST_*` / `UPSTASH_VECTOR_REST_*`).
  - `src/neon.mjs` + `sql/neon-schema.sql` — Neon Serverless Postgres HTTP SQL persistence (`NEON_DATABASE_URL`).
  - `src/sentry.mjs` — Strictly opt-in Sentry Envelope error reporting (`HEYALGO_SENTRY_DSN`).
  - `src/server.mjs` + `Dockerfile` + `railway.json` — Self-hosted Railway-deployable Signal Worker (`HEYALGO_SERVER_TOKEN` fail-closed Bearer auth).
- **Security rules:**
  - Never log, print, or include secrets/tokens/connection strings in CLI output, JSON payloads, or Sentry events.
  - Validate HTTPS endpoints on external REST clients (localhost allowed for tests).
  - Keep `POST /api/*` fail-closed when `HEYALGO_SERVER_TOKEN` is unset.

## Commands

```bash
# Run full unit & HTTP integration suite
npm test

# Verify local integration readiness (safe: booleans only, no secrets printed)
node bin/heyalgo.mjs doctor --json
```
