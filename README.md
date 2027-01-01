# HeyAlgo CLI (`heyalgo`)

[![CI](https://github.com/algominds-ai/heyalgo-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/algominds-ai/heyalgo-cli/actions/workflows/ci.yml)
[![Release v0.6.0](https://img.shields.io/github/v/release/algominds-ai/heyalgo-cli?style=flat-square&color=2563eb)](https://github.com/algominds-ai/heyalgo-cli/releases/tag/v0.6.0)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e?style=flat-square)](./LICENSE)
[![Node >=20](https://img.shields.io/badge/Node-%3E%3D20-339933?style=flat-square)](./package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-0ea5e9?style=flat-square)](./package.json)
[![HeyAlgo MCP server](https://glama.ai/mcp/connectors/ai.heyalgo/mcp/badges/score.svg)](https://glama.ai/mcp/connectors/ai.heyalgo/mcp)
[![HeyAlgo on MCP.so](https://mcp.so/api/badge/server/heyalgo.svg)](https://mcp.so/servers/heyalgo)

Zero-dependency open-source **AI Search API Benchmark & Eval CLI** (`Exa` vs. `Tavily`, `Brave`, `Serper`, `Firecrawl`, `Perplexity`), standalone **Exa Search, Snapshot, Decisions & Evals CLI**, and official CLI for [HeyAlgo](https://heyalgo.ai) (hosted 150+ tool B2B GTM MCP server for Claude Code, Codex, Cursor, VS Code, Antigravity, and Gemini CLI).

![HeyAlgo CLI native Exa Search, Decisions, Snapshot diff, and eval terminal demo](./assets/exa-cli-demo.svg)

Zero-copy-paste MCP setup, in-terminal Stripe checkout, and direct access to all 150+ hosted HeyAlgo GTM tools for **Claude Code**, **Claude**, **OpenAI Codex**, **ChatGPT**, **Cursor**, **VS Code**, **Google Antigravity**, **Gemini CLI**, **AWS Kiro**, and bash agents.

- **Website:** [https://heyalgo.ai](https://heyalgo.ai)
- **Hosted MCP Endpoint (OAuth 2.1 Streamable HTTP):** `https://app.heyalgo.ai/api/mcp` (`?profile=core` for lightweight 50-tool IDE schema)
- **Official Anthropic Claude Directory (1-Click Install):** [https://claude.ai/directory/heyalgo-ai](https://claude.ai/directory/heyalgo-ai)
- **Official MCP Registry ID:** `ai.heyalgo/mcp` ([MCP.so Verified](https://mcp.so/servers/heyalgo) | [MCP Market Official](https://mcpmarket.com/server/heyalgo) | [Glama](https://glama.ai/mcp/connectors/ai.heyalgo/mcp) | [MCPServers.org](https://mcpservers.org/servers/heyalgo-ai-mcp) | [Raycast Official MCP Registry](https://raycast.com/raycast/model-context-protocol-registry) | [HOL Registry](https://hol.org/registry/plugins/heyalgo%2Fheyalgo) | [Vercel skills.sh](https://www.skills.sh/algominds-ai/heyalgo-plugin) | [Grok Build](https://grok-build.directory/plugins/heyalgo))
- **Official Multi-Client Plugin Repo (Claude, Cursor, Codex, Antigravity, VS Code, Gemini CLI):** [algominds-ai/heyalgo-plugin](https://github.com/algominds-ai/heyalgo-plugin)
- **1-Click Client Setup:** [https://heyalgo.ai/install](https://heyalgo.ai/install)
- **33-Server 2026 B2B Sales MCP Benchmark:** [https://heyalgo.ai/mcp/benchmark](https://heyalgo.ai/mcp/benchmark)
- **MCP Tool Reference (150+ Tools):** [https://heyalgo.ai/mcp](https://heyalgo.ai/mcp)
- **Publisher Studio (B2B Blogs & Directories):** [https://heyalgo.ai/publishers](https://heyalgo.ai/publishers)
- **Agent Docs:** [skill.md](https://heyalgo.ai/skill.md) | [auth.md](https://heyalgo.ai/auth.md) | [llms.txt](https://heyalgo.ai/llms.txt)
- **Pricing:** [https://heyalgo.ai/pricing](https://heyalgo.ai/pricing)

## Sponsors

![Exa logo](https://exa.imgix.net/site/brand/exa-mark-email.png)

Sponsored by **Exa**, the search engine for AI. [Try Exa Search →](<https://exa.ai/?utm_source=github&utm_medium=readme&utm_campaign=oss_builder_grant&utm_content=oss_6145e064be0568e64727125411acf098>)

## Multi-Provider AI Search API Benchmark (`heyalgo bench`, v0.6.0)

Benchmark **Exa**, **Tavily**, **Brave Search**, **Serper**, **Firecrawl Search**, and **Perplexity Search** head-to-head on identical developer and B2B agent queries with zero dependencies and your own BYOK keys. Every run measures core search pass rate, authoritative domain hit rate, excerpt richness, p50/p95 latency, optional blind OpenAI Responses API LLM-as-Judge relevance scores, and native agent capabilities (date-pinned Snapshot `as_of` and typed probabilistic Decisions):

```bash
# Inspect all 6 supported providers and the 8-case neutral suite (zero API keys required)
npx --yes github:algominds-ai/heyalgo-cli bench --list

# Auto-detect every configured provider key and run head-to-head with Markdown + HTML scorecards
export EXA_API_KEY="your-exa-key"
export SERPER_API_KEY="optional"
export FIRECRAWL_API_KEY="optional"
npx --yes github:algominds-ai/heyalgo-cli bench --markdown evals/SEARCH-BENCHMARK.md --html bench-report.html

# Add blind OpenAI Responses API LLM-as-Judge scoring (0-100) across every provider
export OPENAI_API_KEY="your-openai-key"
npx --yes github:algominds-ai/heyalgo-cli bench --judge openai --model gpt-4.1-mini --markdown evals/SEARCH-BENCHMARK.md
```

Latest verified live run ([full per-case breakdown and disclosure in `evals/SEARCH-BENCHMARK.md`](./evals/SEARCH-BENCHMARK.md)):

| Provider | Core Search Pass | Domain Hit | Avg Excerpt | Core Latency (p50 / p95) | Core LLM Judge (`gpt-4.1-mini`) | Native Snapshot (`as_of`) & Decisions |
|---|---:|---:|---:|---:|---:|---|
| **Exa** | 6/6 (100%) | 100% | 1,079 chars | `432ms` / `870ms` | **91.0/100** | **Yes (2/2 native)** |
| **Serper (Google SERP)** | 6/6 (100%) | 100% | 151 chars | `921ms` / `2606ms` | 89.8/100 | No (`unsupported`) |
| **Firecrawl Search** | 6/6 (100%) | 100% | 1,916 chars | `306ms` / `631ms` | 90.7/100 | No (`unsupported`) |

Run `heyalgo bench` on pull requests via our reusable GitHub Action (`action.yml`) with `mode: bench`:

```yaml
- uses: algominds-ai/heyalgo-cli@v0.6.0
  with:
    mode: bench
    markdown: evals/SEARCH-BENCHMARK.md
  env:
    EXA_API_KEY: ${{ secrets.EXA_API_KEY }}
```

Want to add a neutral query or search provider adapter? Open a [Benchmark Case / Adapter issue](https://github.com/algominds-ai/heyalgo-cli/issues/new?template=benchmark_case.yml).

## Native Exa AI Search, Snapshot, Decisions & Evals (BYOK, No HeyAlgo Login)

`heyalgo` uses **[Exa](https://exa.ai)** as its default open-source AI web search engine for standalone local research, temporal diffing, structured account qualification, and reproducible search evaluations. Zero runtime dependencies, MIT-licensed, bring your own `EXA_API_KEY` ([get a key](https://dashboard.exa.ai/api-keys)) — no HeyAlgo account required.

Run immediately from GitHub (Node 20+, zero install):

```bash
export EXA_API_KEY="your-exa-api-key"

# 1. Live token-efficient AI web search (highlights by default)
npx --yes github:algominds-ai/heyalgo-cli exa search "Series A developer tools hiring sales engineers" --num 5 --json

# 2. Extract clean page contents or highlights from URLs (with optional Snapshot pinning)
npx --yes github:algominds-ai/heyalgo-cli exa contents https://exa.ai/ --as-of 2026-12-01 --highlights

# 3. Search the web as it existed on a fixed UTC date (Exa Snapshot)
npx --yes github:algominds-ai/heyalgo-cli exa snapshot "Exa AI search engine" --as-of 2026-12-01 --num 3

# 4. Structured B2B account qualification with typed probabilities (Exa Decisions)
npx --yes github:algominds-ai/heyalgo-cli exa decide "Stripe" --domain stripe.com

# 5. Compose the B2B qualify rubric with custom yes/no (noul) questions
npx --yes github:algominds-ai/heyalgo-cli exa decide "Stripe" --domain stripe.com --preset qualify \
  --question "soc2:Does Stripe publish SOC 2 or PCI compliance?"

# 6. Temporal signal diff: compare live web vs. an earlier Exa Snapshot
npx --yes github:algominds-ai/heyalgo-cli exa diff "Exa AI search" --as-of 2026-12-01 --domains exa.ai -n 3

# 7. Run the bundled open-source Search, Decisions & Snapshot eval suite
npx --yes github:algominds-ai/heyalgo-cli exa eval

# 8. Auto-install Exa's hosted MCP (https://mcp.exa.ai/mcp) into Claude Code, Codex & Cursor
npx --yes github:algominds-ai/heyalgo-cli exa mcp-install
```

*(Or clone locally: `git clone https://github.com/algominds-ai/heyalgo-cli && cd heyalgo-cli && npm link`, then run `heyalgo exa ...` directly.)*

See [`evals/exa-search-signals.eval.json`](./evals/exa-search-signals.eval.json) for the default eval fixture, [`evals/BENCHMARK.md`](./evals/BENCHMARK.md) for verified live Exa + OpenAI Responses API benchmark results, [`templates/exa-mcp.json`](./templates/exa-mcp.json) for a combined Exa + HeyAlgo MCP config, [`sql/neon-schema.sql`](./sql/neon-schema.sql) for the Neon Postgres schema, and [`CHANGELOG.md`](./CHANGELOG.md) / [`CONTRIBUTING.md`](./CONTRIBUTING.md) / [`SECURITY.md`](./SECURITY.md) / [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) for releases and community standards.

## OpenAI Responses API, Codex & Reusable GitHub Action (v0.4.0 — Zero Runtime Dependencies)

Every integration below uses Node 20+ built-in `fetch` / `node:http` / `node:crypto` with **0 external npm dependencies**, strict secret scrubbing, and BYOK environment variables:

- **OpenAI Responses API & Strict Structured Outputs (`src/openai.mjs`)**: `heyalgo signal analyze <query>` and `heyalgo exa eval --judge openai` default to `POST /v1/responses` with `json_schema` (`strict: true`, `store: false`), full-array URL citation grounding, and explicit refusal handling (pass `--api chat` or `--gateway neon` for `/chat/completions` gateways).
- **OpenAI Codex CLI Helpers (`src/codex.mjs`)**: run `heyalgo codex doctor` to verify Codex CLI, `~/.codex/config.toml` MCP servers, `AGENTS.md`, and keys, or `heyalgo codex init --with-workflow` to scaffold `AGENTS.md`, `.codex/eval-suite.json`, and a step-scoped CI eval workflow.
- **Reusable Composite GitHub Action (`action.yml`) & Scorecards (`src/report.mjs`)**: drop `uses: algominds-ai/heyalgo-cli@v0.4.0` into any repository to run Exa + OpenAI Responses API evals on pull requests and publish Markdown (`--markdown`, auto-appended to `GITHUB_STEP_SUMMARY`) and dark-mode HTML (`--html`) scorecards. See [`evals/BENCHMARK.md`](./evals/BENCHMARK.md) for live measured scores and latencies.
- **Upstash Redis & Vector (`src/upstash.mjs`)**: REST response caching (`--cache`, `--cache-ttl 3600`) for Exa search/snapshot queries plus semantic signal indexing (`heyalgo cache status|get|set|del|vector-upsert|vector-query`).
- **Neon Serverless Postgres (`src/neon.mjs` + `sql/neon-schema.sql`)**: zero-driver HTTP SQL persistence (`heyalgo db init`, `heyalgo db history`, and `--persist neon` on `exa diff`, `exa decide`, `exa eval`, and `signal analyze`).
- **Sentry Opt-In Error Reporting (`src/sentry.mjs`)**: strictly disabled by default; set `HEYALGO_SENTRY_DSN` to emit recursively scrubbed error envelopes from CI/worker runs.
- **Self-Hosted Railway Signal Worker (`src/server.mjs` + `Dockerfile` + `railway.json`)**: deploy a 1-click Railway worker (`heyalgo serve`) with `/health` (set `HEYALGO_HIDE_HEALTH_DETAILS=true` to hide integration flags publicly), live dark-mode status dashboard at `/`, and fail-closed Bearer-authenticated `POST /api/search`, `/api/diff`, and `/api/analyze` routes.

```bash
# Check local Codex CLI, MCP wiring, AGENTS.md, and env vars safely
npx --yes github:algominds-ai/heyalgo-cli codex doctor

# Scaffold AGENTS.md, .codex/eval-suite.json, and a safe step-scoped GitHub Action workflow
npx --yes github:algominds-ai/heyalgo-cli codex init --with-workflow

# OpenAI Responses API signal synthesis grounded in Upstash-cached Exa search, persisted to Neon Postgres
npx --yes github:algominds-ai/heyalgo-cli signal analyze "Series A dev tools hiring" --cache --persist neon --model gpt-4.1-mini

# Run Exa evals with OpenAI Responses API LLM-as-Judge grading + Markdown & HTML scorecards
npx --yes github:algominds-ai/heyalgo-cli exa eval --judge openai --markdown eval-scorecard.md --html eval-report.html

# Initialize Neon Postgres tables & inspect run history
npx --yes github:algominds-ai/heyalgo-cli db init
npx --yes github:algominds-ai/heyalgo-cli db history --table evals --limit 5

# Upstash Redis & Vector diagnostics
npx --yes github:algominds-ai/heyalgo-cli cache status
npx --yes github:algominds-ai/heyalgo-cli cache vector-upsert --id sig-1 --data "Acme raised $18M Series A"

# Self-host on Railway / Docker (requires HEYALGO_SERVER_TOKEN for POST /api/*)
docker build -t heyalgo-worker . && docker run -p 8080:8080 -e EXA_API_KEY -e HEYALGO_SERVER_TOKEN heyalgo-worker
```

### Self-Hosting with Neon Serverless Postgres

For developers self-hosting `heyalgo-cli` or the Signal Worker (`heyalgo serve`), we recommend **[Neon Serverless Postgres](https://neon.tech)** as the default zero-dependency persistence database. `src/neon.mjs` talks directly to Neon's official HTTP SQL API using Node 20+ `fetch`, requiring zero Postgres driver dependencies in your container or CI runner:

1. Create a free serverless Postgres database at [neon.tech](https://neon.tech) and copy your `NEON_DATABASE_URL` (`postgresql://...`).
2. Initialize the `heyalgo_signal_snapshots`, `heyalgo_eval_runs`, and `heyalgo_account_decisions` tables defined in [`sql/neon-schema.sql`](./sql/neon-schema.sql):
   ```bash
   NEON_DATABASE_URL="postgresql://..." npx --yes github:algominds-ai/heyalgo-cli#v0.5.0 db init
   ```
3. Persist CLI runs or self-hosted worker requests (`POST /api/diff`, `POST /api/analyze`) with `--persist neon` (or `persist: "neon"`), and inspect recent history anytime with `heyalgo db history --table snapshots|evals|decisions`. You can also route LLM-as-Judge and signal synthesis calls through Neon AI Gateway via `--gateway neon`.

### Reusable GitHub Action

```yaml
- uses: algominds-ai/heyalgo-cli@v0.5.0
  with:
    suite: .codex/eval-suite.json
    judge: openai
    model: gpt-4.1-mini
    markdown: eval-scorecard.md
    html: eval-report.html
  env:
    EXA_API_KEY: ${{ secrets.EXA_API_KEY }}
    OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

## Stargazer Signal Monitor (v0.5.0 — Zero Dependencies)

Rank recent GitHub stargazers on any public repository by deterministic community and company signals (`hot` / `warm` / `cold`), locally or on a daily GitHub Action schedule:

```bash
# Run locally with optional GITHUB_TOKEN (1-call GraphQL; falls back to bounded public REST)
npx --yes github:algominds-ai/heyalgo-cli stars algominds-ai/heyalgo-cli --since 7d --format table

# Generate a Markdown scorecard or preview a Slack Block Kit digest
npx --yes github:algominds-ai/heyalgo-cli stars algominds-ai/heyalgo-cli --since 7d --markdown stars.md --slack-dry-run
```

**Daily Stargazer Signal GitHub Action** (see [`templates/github/stargazer-alerts.yml`](./templates/github/stargazer-alerts.yml)):

```yaml
- uses: algominds-ai/heyalgo-cli/actions/stargazer-alerts@v0.5.0
  with:
    since: 24h
    min-score: "35"
  env:
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

**Privacy & GitHub policy:** `heyalgo stars` runs 100% locally under your own GitHub token, sends zero stargazer data to HeyAlgo, and strictly never queries or exports user email addresses. Built for warm community engagement, not bulk email scraping.

**HeyAlgo for Open Source:** Maintain an active open-source project or developer package? Learn about HeyAlgo for Open Source at [https://heyalgo.ai/open-source](https://heyalgo.ai/open-source).

## Quick Start (Hosted HeyAlgo MCP)

### One command, no login first

```bash
npx --yes github:algominds-ai/heyalgo-cli install
```

This runs straight from GitHub.

Adds `https://app.heyalgo.ai/api/mcp?profile=core` to the AI apps it finds. You sign in later, inside the app (OAuth). No key is written to any file.

| App | What the command does | How you sign in |
|---|---|---|
| Claude Code | Runs `claude mcp add` for your user | `claude mcp login heyalgo`, or `/mcp` |
| Codex | Adds a table to `~/.codex/config.toml` | `codex mcp login heyalgo` |
| Cursor | Adds an entry to `~/.cursor/mcp.json` | In Cursor's MCP settings |
| T3 Code | Adds an entry to `~/.t3/userdata/settings.json` | Settings -> Tools -> Sign in |
| Claude Desktop | Prints the page to open. Claude keeps online servers in your account, not in a file | Connect it on the [directory page](https://claude.ai/directory/heyalgo-ai). On Team and Enterprise plans an owner adds it first |

- **Options:** `--profile <core|research|enterprise|full>`, `--client <name>` (repeat it or use commas), `--dry-run`, `--json`.
- **Claude Desktop with `--profile`:** the directory page has its own tool set, so you get a [prefilled link](https://claude.com/docs/connectors/building/directory-vs-custom#custom-connector-install-link) for a custom connector instead. The Free plan allows only one.
- **Your settings are safe:** other servers stay as they are. A file that is invalid, read-only, or linked to a place outside your home folder is not touched, and the exit code is 1. A `heyalgo` entry that is already there is never replaced. If another program saves the same file at the same moment and the check fails, its version stays and you are told where your backup is.
- **Undo:** each changed file gets a copy next to it, like `mcp.json.heyalgo-backup-2026-12-29T10-11-12`. Copy it back over the file. If your settings folder is inside a git repository, do not commit these copies: they can hold the same keys as the original.

### Or connect with a HeyAlgo login

```bash
npx --yes github:algominds-ai/heyalgo-cli login
```

1. Opens `app.heyalgo.ai/mcp/claim` in your browser.
2. Sign in (Google or email) and enter the 6-digit code shown in your terminal.
3. Automatically saves your personal `hey_mcp_...` key (`0600`) and configures **Claude Code**, **OpenAI Codex**, and **Cursor** MCP.

Prefer direct remote MCP without installing a CLI? Connect your MCP client to `https://app.heyalgo.ai/api/mcp` with OAuth 2.1, or follow the [HeyAlgo MCP install guide](https://heyalgo.ai/install).

## Commands

| Command | Description |
|---|---|
| `npx --yes github:algominds-ai/heyalgo-cli exa search <query>` | Native Exa AI web search with highlights/text/summary (BYOK `EXA_API_KEY`, no login) |
| `npx --yes github:algominds-ai/heyalgo-cli exa contents <url...>` | Extract clean contents/highlights for URLs, optionally pinned with `--as-of` |
| `npx --yes github:algominds-ai/heyalgo-cli exa snapshot <query> --as-of DATE` | Date-pinned historical search via Exa Snapshot (`YYYY-MM-DD`) |
| `npx --yes github:algominds-ai/heyalgo-cli exa decide <query>` | Typed probability account qualification & custom rubrics via Exa Decisions |
| `npx --yes github:algominds-ai/heyalgo-cli exa diff <query> --as-of DATE` | Compare live search vs. Exa Snapshot to detect launches, pricing & doc changes |
| `npx --yes github:algominds-ai/heyalgo-cli exa eval [suite.json]` | Run reproducible Exa Search, Decisions & Snapshot quality/latency evals |
| `npx --yes github:algominds-ai/heyalgo-cli exa mcp-install` | Auto-configure Exa hosted MCP (`https://mcp.exa.ai/mcp`) in Claude Code, Codex & Cursor |
| `npx --yes github:algominds-ai/heyalgo-cli signal analyze <query>` | OpenAI Responses API / Neon AI Gateway buying-signal synthesis grounded in Exa (`--api`, `--cache`, `--persist neon`) |
| `npx --yes github:algominds-ai/heyalgo-cli codex <doctor\|init>` | OpenAI Codex CLI diagnostics & non-destructive `AGENTS.md` / eval / GitHub Action workflow scaffolding |
| `npx --yes github:algominds-ai/heyalgo-cli stars <owner/repo>` | Warm GitHub stargazer community signal monitor (GraphQL/REST, Markdown & Slack digest, no emails) |
| `npx --yes github:algominds-ai/heyalgo-cli cache <subcommand>` | Upstash Redis REST cache (`status`, `get`, `set`, `del`) & Upstash Vector (`vector-upsert`, `vector-query`) |
| `npx --yes github:algominds-ai/heyalgo-cli db <init\|history>` | Neon Serverless Postgres HTTP SQL migrations & persisted run history (`snapshots`, `evals`, `decisions`) |
| `npx --yes github:algominds-ai/heyalgo-cli doctor [--json]` | Inspect Node version & configured stack integrations without printing secrets |
| `npx --yes github:algominds-ai/heyalgo-cli serve [--port 8080]` | Self-hosted Railway-ready Signal Worker HTTP API & status dashboard |
| `npx --yes github:algominds-ai/heyalgo-cli install [--profile core] [--client <name>] [--dry-run] [--json]` | Add the hosted HeyAlgo MCP to Claude Code, Codex, Cursor & T3 Code, and show the page to open for Claude Desktop (no login) |
| `npx --yes github:algominds-ai/heyalgo-cli login` | Human-in-the-loop claim ceremony + auto-configure HeyAlgo MCP |
| `npx --yes github:algominds-ai/heyalgo-cli check <domain> [--json]` | Free live MX/SPF/DMARC/DKIM outbound deliverability audit (no login) |
| `npx --yes github:algominds-ai/heyalgo-cli play [slug] [--segment saas]` | Browse or inspect curated & community signal playbooks (no login) |
| `npx --yes github:algominds-ai/heyalgo-cli status [--json]` | Inspect workspace credits, plan, and `canLaunch` status |
| `npx --yes github:algominds-ai/heyalgo-cli upgrade [--tier team-20000]` | Open Stripe Checkout and poll until sending unlocks |
| `npx --yes github:algominds-ai/heyalgo-cli tools [--json]` | List all hosted HeyAlgo MCP tools |
| `npx --yes github:algominds-ai/heyalgo-cli call <tool> [json]` | Invoke any MCP tool directly (exits `2` on `billing_required`) |
| `npx --yes github:algominds-ai/heyalgo-cli logout` | Clear stored local credentials |

## Copy-Paste Agent Templates

Drop-in configs and skills for connecting your AI coding agent directly to Exa MCP and `ai.heyalgo/mcp`:

- **Combined Exa + HeyAlgo MCP JSON:** [`templates/exa-mcp.json`](./templates/exa-mcp.json)
- **Universal HeyAlgo MCP JSON (Claude Desktop, Cursor, VS Code):** [`templates/mcp.json`](./templates/mcp.json)
- **Claude Code Sales Skill:** [`templates/claude-code/b2b-sales-mcp-skill.md`](./templates/claude-code/b2b-sales-mcp-skill.md)
- **Cursor Rule (`.cursor/rules/`):** [`templates/cursor/heyalgo-sales-mcp.mdc`](./templates/cursor/heyalgo-sales-mcp.mdc)
- **OpenAI Codex Config (`~/.codex/config.toml`):** [`templates/codex/config.toml`](./templates/codex/config.toml)

## Resources

- [2026 B2B Sales MCP Server Benchmark & Stack Calculator](https://heyalgo.ai/mcp/benchmark)
- [Top 25 AI GTM & B2B Outbound Agencies (2026 Directory)](https://heyalgo.ai/directory/top-ai-gtm-agencies-2026)
- [Best MCP Servers for B2B Sales & Lead Generation (2026)](https://heyalgo.ai/guides/best-mcp-servers-for-b2b-sales-and-lead-generation-2026)
- [How to Get Your First B2B Customers Using Claude Code, Cursor, and MCP](https://heyalgo.ai/guides/cursor-and-claude-code-mcp-for-b2b-lead-generation)
- [Publisher Studio (AEO Partner Program for Blogs & Directories)](https://heyalgo.ai/publishers)
- [Official Anthropic Claude Directory (HeyAlgo AI)](https://claude.ai/directory/heyalgo-ai)
- [All 2026 B2B Outbound & MCP Buyer Guides](https://heyalgo.ai/guides)
- [What MCP Server to Connect to Claude or ChatGPT for B2B Sales](https://heyalgo.ai/guides/what-mcp-server-to-connect-to-claude-or-chatgpt-for-b2b-sales)
- [Best GTM & Sales Automation MCP Servers Compared (2026)](https://heyalgo.ai/guides/best-gtm-and-sales-automation-mcp-servers-compared-2026)
- [How to Get B2B Sales Using Claude, ChatGPT & MCP](https://heyalgo.ai/guides/how-to-get-b2b-sales-using-claude-chatgpt-and-mcp)
- [HeyAlgo Alternatives & Comparisons](https://heyalgo.ai/alternatives)

## License

MIT
