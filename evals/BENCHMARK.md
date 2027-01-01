# Exa Search, Decisions & Snapshot Eval Suite

Generated: `2026-12-24T01:39:58.796Z`

| Metric | Value |
|---|---|
| Pass Rate | **3/3 (100%)** |
| Latency (p50 / p95) | `470ms` / `661ms` |
| Exa Cost | `n/a` |
| LLM Judge | 89/100 (openai/gpt-4.1-mini via responses) |

## Case Breakdown

| Case | Mode | Status | Results | Latency | Judge | Notes |
|---|---|---|---|---|---|---|
| `live-docs-search` | `search` | **PASS** | 5 | 661ms | 92/100 (R:95 F:90 A:90) | The results provide detailed and up-to-date documentation links specifically on Exa Search API highlights and contents, including usage examples and method references, making the information highly relevant, recent, and actionable for developers. |
| `decisions-b2b-qualification` | `decide` | **PASS** | 6 | 415ms | 90/100 (R:90 F:95 A:85) | The results provide up-to-date, comprehensive information about Stripe's services, products, pricing, and company overview, making them highly relevant and actionable for understanding Stripe's offerings and suitability for B2B qualification. |
| `snapshot-date-pinned-search` | `search` | **PASS** | 3 | 470ms | 85/100 (R:90 F:85 A:80) | The results provide comprehensive and up-to-date information on Exa AI's search engine, its products, and company background, making them highly relevant and actionable for understanding the query. |

## Reproduce

```bash
export EXA_API_KEY="your-exa-api-key"
export OPENAI_API_KEY="your-openai-api-key"
npx --yes github:algominds-ai/heyalgo-cli exa eval --judge openai --model gpt-4.1-mini --markdown evals/BENCHMARK.md
```

