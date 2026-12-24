# Changelog

All notable changes to `heyalgo-cli` are documented here.

## [0.3.0] - 2026-12-23

### Added
- **Zero-Dependency Open-Source AI Agent Stack Integrations** (Node 20+ built-ins only, `0` npm runtime dependencies, strictly BYOK / opt-in):
  - **OpenAI & Codex (`src/openai.mjs`)**: `heyalgo signal analyze <query>` for evidence-grounded B2B buying-signal synthesis + `--judge openai` LLM-as-Judge scoring on `heyalgo exa eval` (also supports `--gateway neon` for Neon AI Gateway).
  - **Upstash Redis & Vector (`src/upstash.mjs`)**: `heyalgo cache status|get|set|del|vector-upsert|vector-query` plus `--cache` / `--cache-ttl` on `exa search`, `exa snapshot`, and `signal analyze` for sub-30ms SHA-256 keyed REST caching and semantic signal indexing.
  - **Neon Serverless Postgres & AI Gateway (`src/neon.mjs` + `sql/neon-schema.sql`)**: `heyalgo db init` & `heyalgo db history` over Neon's official HTTP SQL API plus `--persist neon` on `exa diff`, `exa decide`, `exa eval`, and `signal analyze`.
  - **Opt-In Sentry Envelope Reporting (`src/sentry.mjs`)**: strictly opt-in via `HEYALGO_SENTRY_DSN` with automatic secret/connection-string scrubbing before transmit.
  - **Self-Hosted Railway Signal Worker (`src/server.mjs` + `Dockerfile` + `railway.json`)**: `heyalgo serve` with `/health`, interactive dark-mode status dashboard at `/`, and fail-closed Bearer-authenticated `POST /api/search`, `/api/diff`, `/api/analyze` routes.
  - **Runtime Diagnostics (`heyalgo doctor`)**: safe local stack readiness check (booleans only, never prints secrets).
- **Community & Governance**: added `CODE_OF_CONDUCT.md` (Contributor Covenant v2.1) and `AGENTS.md` for OpenAI Codex, Claude Code, Antigravity, and Cursor contributors.
- **Test Coverage**: added `test/stack.test.mjs` covering Upstash, Neon, OpenAI/Neon AI Gateway, Sentry secret redaction, fail-closed Railway worker HTTP routes, and CLI integration paths.

## [0.2.0] - 2026-12-23

### Added
- **Standalone Native Exa Integration (`src/exa.mjs`)** — zero runtime dependencies, MIT-licensed, BYOK `EXA_API_KEY` with zero HeyAlgo login required:
  - `heyalgo exa search <query>` — live AI web search (`highlights`, `text`, `summary`, `--type`, `--domains`, `--since`, `--until`, `--as-of`)
  - `heyalgo exa contents <url...>` — clean page text, highlights, and summaries with optional Exa Snapshot pinning (`--as-of YYYY-MM-DD`) and per-URL status reporting
  - `heyalgo exa snapshot <query> --as-of DATE` — date-pinned historical web search with client-side Snapshot guardrails
  - `heyalgo exa decide <query>` — structured typed account qualification (`choice`, `noul`, `score`, `refusal`) via Exa Decisions, including a 4-question B2B `qualify` preset, composable `--preset qualify` + repeatable `-q/--question`, and `--decisions-file` JSON rubrics
  - `heyalgo exa diff <query> --as-of DATE` — Snapshot-first live vs. Exa Snapshot temporal diffing (title + aligned page-text/highlight diffs) for pricing, docs, and buying-signal monitoring
  - `heyalgo exa eval [suite.json]` — reproducible Search, Decisions, and Snapshot quality/latency eval runner with bundled `evals/exa-search-signals.eval.json` (`snapshotDaysAgo: 21`), upfront schema/rubric preflight, `p50`/`p95` latency, and cost tracking
  - `heyalgo exa mcp-install` & `templates/exa-mcp.json` — non-destructive auto-configuration of Exa's hosted MCP (`https://mcp.exa.ai/mcp`) in Claude Code, OpenAI Codex CLI, and Cursor
- Comprehensive Exa unit & integration test suite (`test/exa.test.mjs`) with 16 passing tests across CLI + Exa suites.

## [0.1.2] - 2026-12-21

### Fixed
- Prevented `heyalgo login` from crashing on headless environments without a browser opener.
- Enforced LF line endings via `.gitattributes` for cross-platform bin shebang compatibility.
- Updated tool counts and npm package metadata.

## [0.1.1] - 2026-12-03

### Added
- Unauthenticated `heyalgo check <domain>` deliverability audit and `heyalgo play [slug]` signal playbook explorer.
- Streamable HTTP SSE parsing and automated MCP setup for Claude Code, Codex, and Cursor.
