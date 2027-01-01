# AI Agent Search API Benchmark (2026/2027)

Generated: `2027-01-01T14:11:55.626Z` · LLM Judge: `openai/gpt-4.1-mini via responses`

> **Methodology & Disclosure:** Zero-dependency reproducible run via `heyalgo-cli`. All head-to-head metrics (Core Search Pass, Domain Hit, Avg Excerpt, p50/p95 Latency, and Core LLM Judge) are aggregated strictly over identical core web search queries, truncated to each case's `numResults` and normalized to a shared 2000-character excerpt cap per result; when enabled, the blind LLM Judge scores the top 5 returned URLs and first 240 characters per excerpt. Capability checks (date-pinned Snapshot `as_of` and typed Decisions) are reported separately so providers without those native APIs are marked `unsupported` rather than penalized. Algominds participates in Exa for Open Source (receiving free monthly Exa API credits); every number below is measured live and reproducible with your own BYOK keys.

## Head-to-Head Core Search Summary

| Provider | Core Search Pass | Domain Hit | Avg Excerpt | Core Latency (p50 / p95) | Core LLM Judge | Native Capabilities (Snapshot / Decisions) |
|---|---|---|---|---|---|---|
| **Exa** | **6/6 (100%)** | 100% | 1079 chars | `432ms` / `870ms` | **91/100** | Snapshot: Yes · Decisions: Yes (2/2 passed) |
| **Serper (Google SERP)** | **6/6 (100%)** | 100% | 151 chars | `921ms` / `2606ms` | **89.8/100** | Snapshot: No · Decisions: No (unsupported) |
| **Firecrawl Search** | **6/6 (100%)** | 100% | 1916 chars | `306ms` / `631ms` | **90.7/100** | Snapshot: No · Decisions: No (unsupported) |

## Agent Capabilities Matrix

| Provider | Clean Highlights / Extracts | Date-Pinned Snapshot (`as_of`) | Typed Probabilistic Decisions | Hosted MCP Server |
|---|---|---|---|---|
| **Exa** | Yes | Yes (Native) | Yes (Native) | Yes |
| **Serper (Google SERP)** | Snippet only | No | No | No |
| **Firecrawl Search** | Yes | No | No | Yes |

## Per-Case Breakdown

| Case | Mode | Exa | Serper (Google SERP) | Firecrawl Search |
|---|---|---|---|---|
| `dev-docs-mcp-transport` | `search` | **PASS** (870ms, 5 res, 92/100) | **PASS** (1211ms, 5 res, 92/100) | **PASS** (498ms, 5 res, 92/100) |
| `dev-docs-openai-responses` | `search` | **PASS** (483ms, 5 res, 87/100) | **PASS** (2606ms, 5 res, 85/100) | **PASS** (631ms, 5 res, 92/100) |
| `infra-neon-http-sql` | `search` | **PASS** (421ms, 5 res, 92/100) | **PASS** (875ms, 5 res, 90/100) | **PASS** (309ms, 5 res, 90/100) |
| `b2b-signal-stripe-metering` | `search` | **PASS** (421ms, 5 res, 88/100) | **PASS** (971ms, 5 res, 92/100) | **PASS** (225ms, 5 res, 90/100) |
| `research-transformer-paper` | `search` | **PASS** (432ms, 5 res, 95/100) | **PASS** (890ms, 5 res, 95/100) | **PASS** (236ms, 5 res, 90/100) |
| `oss-supply-chain-scorecard` | `search` | **PASS** (641ms, 5 res, 92/100) | **PASS** (921ms, 5 res, 85/100) | **PASS** (306ms, 5 res, 90/100) |
| `capability-temporal-snapshot` | `snapshot` | **PASS** (612ms, 3 res, 85/100) | unsupported | unsupported |
| `capability-typed-decisions` | `decide` | **PASS** (847ms, 6 res, 92/100) | unsupported | unsupported |

## Reproduce Locally

```bash
export EXA_API_KEY="your-exa-key"
export SERPER_API_KEY="your-serper-key"
export FIRECRAWL_API_KEY="your-firecrawl-key"
export OPENAI_API_KEY="your-openai-key"
npx --yes github:algominds-ai/heyalgo-cli bench --providers exa,serper,firecrawl --judge openai --api responses --model gpt-4.1-mini --markdown evals/SEARCH-BENCHMARK.md
```
