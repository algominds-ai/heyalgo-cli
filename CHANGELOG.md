# Changelog

All notable changes to `heyalgo-cli` are documented here.

## [0.6.1] - 2027-01-01

### Fixed
- Shortened `action.yml` `description` to 102 characters (< 125-character GitHub Marketplace limit) so `heyalgo-cli` publishes cleanly to the GitHub Actions Marketplace.

## [0.6.0] - 2027-01-01

### Added
- **Zero-Dependency Multi-Provider AI Search API Benchmark (`heyalgo bench`)** (`src/bench.mjs` + `evals/search-benchmark.eval.json`):
  - Benchmarks **Exa**, **Tavily**, **Brave Search**, **Serper (Google SERP)**, **Firecrawl Search**, and **Perplexity Search** head-to-head on 6 core developer/B2B queries plus 2 separate native agent capability checks (date-pinned Snapshot `as_of` and typed probabilistic Decisions).
  - Separates unsupported native capability cases from core web search pass rates so every provider is scored fairly and transparently.
  - Supports zero-key discovery (`heyalgo bench --list`), blind OpenAI/Neon LLM-as-Judge relevance scoring (`--judge openai|neon`), and XSS-escaped Markdown (`--markdown`) and dark-mode HTML (`--html`) scorecards (`renderBenchMarkdown` / `renderBenchHtml` in `src/report.mjs`).
  - Strict HTTPS endpoint validation, `redirect: "error"`, 2 MB bounded response reader, and automatic secret redaction in error messages.
- **Verified Live Head-to-Head Benchmark (`evals/SEARCH-BENCHMARK.md`)**: committed live reproducible Exa vs. Serper vs. Firecrawl measurements with `gpt-4.1-mini` Responses API LLM-as-Judge and clear Exa for Open Source disclosure.
- **GitHub Action Benchmark Mode (`action.yml`)**: added `mode: bench` and `providers` inputs so CI workflows can run multi-provider search benchmarks and post comparison tables to `GITHUB_STEP_SUMMARY`.
- **Community Benchmark Contributions**: added `.github/ISSUE_TEMPLATE/benchmark_case.yml` for submitting neutral benchmark queries and new search provider adapters.
- **One-command MCP installer (`npx --yes github:algominds-ai/heyalgo-cli install`)**: adds `https://app.heyalgo.ai/api/mcp?profile=core` to Claude Code, Codex, Cursor and T3 Code without a HeyAlgo login, and prints the directory page to open for Claude Desktop. Keeps other servers, makes a dated backup before the first change, refuses invalid, read-only or outside-linked files, and shows the sign-in state only when the app's own command reports it. Options: `--profile`, `--client`, `--dry-run`, `--json`.

## [0.5.0] - 2026-12-24

### Added
- **Warm GitHub Stargazer Signal Monitor (`heyalgo stars <owner/repo>`)**:
  - Deterministic, zero-dependency scoring (`SCORING_VERSION = 1`) ranking public stargazers (`hot` / `warm` / `cold`) by company, role keywords, non-personal company domains, followers, and account age (`src/stars/score.mjs`).
  - Uses 1-call GitHub GraphQL pagination when `GITHUB_TOKEN`/`GH_TOKEN` is set, with a bounded REST fallback (`Accept: application/vnd.github.star+json`, reverse `Link` page walk, `--hydrate` cap 50, rate-limit reserve returning `partial: true` with exit code `2`).
  - Strict sanitization of untrusted GitHub profile fields (strips ANSI escapes, C0/C1 control chars, Unicode bidi overrides; escapes Markdown links/tables/mentions/issue refs; escapes Slack `<!channel>`/`<url|label>` markup) and strictly never queries or exports user email addresses.
  - Optional SSRF-hardened Slack Block Kit digest (`--slack` reading `SLACK_WEBHOOK_URL` env var strictly restricted to `https://hooks.slack.com/services/...`; `--slack-dry-run` previews payload safely).
- **Reusable Composite GitHub Action (`actions/stargazer-alerts/action.yml`) & Workflow Template (`templates/github/stargazer-alerts.yml`)**:
  - Daily warm community signal digest written to `GITHUB_STEP_SUMMARY` with outputs `hot-count` and `report-path`, SHA-pinned Node setup (`package-manager-cache: false`), and `permissions: contents: read`.
- **HeyAlgo for Open Source**: links maintainers to `https://heyalgo.ai/open-source`.

## [0.4.0] - 2026-12-24

### Added
- **Native OpenAI Responses API (`/v1/responses`) with Strict JSON Schema Structured Outputs (`src/openai.mjs`)**:
  - `heyalgo signal analyze` and `heyalgo exa eval --judge openai` now default to `POST /v1/responses` with `text.format.type = "json_schema"`, `strict: true`, `store: false`, and explicit model-refusal handling.
  - Added `--api <responses|chat>` flag (and `api` option on `POST /api/analyze`), preserving `/chat/completions` by default for `--gateway neon` and custom `OPENAI_BASE_URL` OpenAI-compatible gateways.
- **OpenAI Codex CLI Integration (`src/codex.mjs`)**:
  - `heyalgo codex doctor` inspects Codex CLI availability, `~/.codex/config.toml` MCP wiring, local `AGENTS.md`, and stack env flags without printing secrets.
  - `heyalgo codex init [--with-workflow] [--force]` non-destructively scaffolds `AGENTS.md`, `.codex/eval-suite.json`, and an optional step-scoped GitHub Actions workflow.
- **Reusable Composite GitHub Action (`action.yml`) & Workflow Template (`templates/codex/github-action-evals.yml`)**:
  - Run deterministic Exa + OpenAI Responses API evals in any repo via `uses: algominds-ai/heyalgo-cli@v0.4.0`, automatically writing scorecards to `GITHUB_STEP_SUMMARY` with step-scoped secrets only.
- **Zero-Dependency Markdown & HTML Eval Scorecards (`src/report.mjs`)**:
  - Added `--markdown <path>` and `--html <path>` on `heyalgo exa eval` (written even on failing runs so CI always produces reviewable scorecards).
- **Verified Live Benchmark (`evals/BENCHMARK.md`)**: committed real measured latency, cost, and OpenAI Responses API LLM-as-Judge results from live runs.
- **OSS Community & Security Infrastructure**: added `SECURITY.md`, GitHub Issue templates (`.github/ISSUE_TEMPLATE/`), and `.github/PULL_REQUEST_TEMPLATE.md`.

### Fixed
- **Recursive Sentry Redaction (`src/sentry.mjs`)**: `captureSentryException` now recursively scrubs secrets and sensitive fields inside nested objects and arrays in `extra` context.
- **Skip Sentry on CLI User-Input Errors (`src/cli.mjs`)**: typos, invalid flags, and missing env usage errors no longer emit noisy Sentry events; added 2s CLI Sentry flush timeout.
- **Full-Array Citation Grounding (`src/openai.mjs`)**: `analyzeSignals` now validates URL grounding across every returned signal (even beyond index 10) before trusting aggregate summary/action fields.
- **Worker `503` vs `400` & Privacy Toggle (`src/server.mjs`)**: missing server env vars (`EXA_API_KEY`, `OPENAI_API_KEY`, `NEON_DATABASE_URL`, `UPSTASH_*`) now return `503` (and report to opt-in Sentry) instead of `400`; added `HEYALGO_HIDE_HEALTH_DETAILS=true` to hide integration flags on unauthenticated `/health` and `/` requests.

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
