# Changelog

All notable changes to `heyalgo-cli` are documented here.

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
