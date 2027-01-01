# Contributing to `heyalgo-cli`

Contributions, bug reports, eval suites, and new Exa / MCP workflows are welcome!

## Local Setup

Requirements: **Node.js 20+** (zero external runtime dependencies).

```bash
git clone https://github.com/algominds-ai/heyalgo-cli.git
cd heyalgo-cli
npm test
```

## Running the Live Benchmark & Exa Eval Suite

Inspect all 6 supported search providers with zero API keys:

```bash
node ./bin/heyalgo.mjs bench --list
```

Set `EXA_API_KEY` (get one at [dashboard.exa.ai/api-keys](https://dashboard.exa.ai/api-keys)) — and optionally `TAVILY_API_KEY`, `BRAVE_API_KEY`, `SERPER_API_KEY`, `FIRECRAWL_API_KEY`, or `PERPLEXITY_API_KEY` — then run:

```bash
export EXA_API_KEY="your-exa-api-key"
node ./bin/heyalgo.mjs bench --markdown evals/SEARCH-BENCHMARK.md
node ./bin/heyalgo.mjs exa eval
```

New neutral benchmark queries (`.github/ISSUE_TEMPLATE/benchmark_case.yml`) and additional zero-dependency search provider adapters are especially welcome!

## Guidelines

- Keep zero external runtime dependencies in `package.json`.
- Add unit tests in `test/` using `node:test` and `node:assert/strict` for every new command, flag, or validation rule.
- Never commit API keys, tokens, or real user credentials; redact secrets in error output.
- Open a pull request against `main` and make sure CI (`node --test test/*.test.mjs`) passes.
