# AI Agent Search API Benchmark (2026/2027)

Generated: `2027-01-01T13:58:38.123Z` · LLM Judge: `openai/gpt-4.1-mini via responses`

> **Methodology & Disclosure:** Zero-dependency reproducible run via `heyalgo-cli`. Every provider receives identical core search queries and deterministic domain/keyword assertions. Capability cases (date-pinned Snapshot search and typed probabilistic Decisions) are scored separately from Core Web Search pass rate so providers without those native APIs are marked `unsupported` rather than penalized. Algominds participates in Exa for Open Source (receiving free monthly Exa API credits); every number below is measured live and reproducible with your own BYOK keys.

## Head-to-Head Summary

| Provider | Core Search Pass | Domain Hit | Avg Excerpt | Latency (p50 / p95) | LLM Judge | Native Capabilities (Snapshot / Decisions) |
|---|---|---|---|---|---|---|
| **Exa** | **6/6 (100%)** | 100% | 1175 chars | `539ms` / `1171ms` | **89.3/100** | Snapshot: Yes · Decisions: Yes (2/2) |
| **Serper (Google SERP)** | **6/6 (100%)** | 100% | 149 chars | `733ms` / `1010ms` | **91/100** | Snapshot: No · Decisions: No (0/2) |
| **Firecrawl Search** | **6/6 (100%)** | 100% | 3032 chars | `400ms` / `878ms` | **92/100** | Snapshot: No · Decisions: No (0/2) |

## Agent Capabilities Matrix

| Provider | Clean Highlights / Extracts | Date-Pinned Snapshot (`as_of`) | Typed Probabilistic Decisions | Hosted MCP Server |
|---|---|---|---|---|
| **Exa** | Yes | Yes (Native) | Yes (Native) | Yes |
| **Serper (Google SERP)** | Snippet only | No | No | No |
| **Firecrawl Search** | Yes | No | No | Yes |

## Per-Case Breakdown

| Case | Mode | Exa | Serper (Google SERP) | Firecrawl Search |
|---|---|---|---|---|
| `dev-docs-mcp-transport` | `search` | **PASS** (1171ms, 5 res, 85/100) | **PASS** (943ms, 5 res, 92/100) | **PASS** (878ms, 5 res, 92/100) |
| `dev-docs-openai-responses` | `search` | **PASS** (510ms, 5 res, 92/100) | **PASS** (697ms, 5 res, 87/100) | **PASS** (434ms, 5 res, 92/100) |
| `infra-neon-http-sql` | `search` | **PASS** (487ms, 5 res, 92/100) | **PASS** (1010ms, 5 res, 92/100) | **PASS** (400ms, 5 res, 92/100) |
| `b2b-signal-stripe-metering` | `search` | **PASS** (475ms, 5 res, 92/100) | **PASS** (780ms, 5 res, 92/100) | **PASS** (513ms, 5 res, 92/100) |
| `research-transformer-paper` | `search` | **PASS** (539ms, 5 res, 90/100) | **PASS** (733ms, 5 res, 95/100) | **PASS** (379ms, 5 res, 92/100) |
| `oss-supply-chain-scorecard` | `search` | **PASS** (739ms, 5 res, 88/100) | **PASS** (725ms, 5 res, 88/100) | **PASS** (365ms, 5 res, 92/100) |
| `capability-temporal-snapshot` | `snapshot` | **PASS** (559ms, 3 res, 90/100) | unsupported | unsupported |
| `capability-typed-decisions` | `decide` | **PASS** (642ms, 6 res, 85/100) | unsupported | unsupported |

## Reproduce Locally

```bash
export EXA_API_KEY="your-exa-key"
# Optional head-to-head providers (auto-detected when set):
# export TAVILY_API_KEY="..." BRAVE_API_KEY="..." SERPER_API_KEY="..." FIRECRAWL_API_KEY="..." PERPLEXITY_API_KEY="..."
npx --yes github:algominds-ai/heyalgo-cli bench --markdown evals/SEARCH-BENCHMARK.md
```
