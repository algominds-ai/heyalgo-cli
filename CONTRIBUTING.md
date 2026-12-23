# Contributing to `heyalgo-cli`

Contributions, bug reports, eval suites, and new Exa / MCP workflows are welcome!

## Local Setup

Requirements: **Node.js 20+** (zero external runtime dependencies).

```bash
git clone https://github.com/algominds-ai/heyalgo-cli.git
cd heyalgo-cli
npm test
```

## Running the Live Exa Eval Suite

Set `EXA_API_KEY` (get one at [dashboard.exa.ai/api-keys](https://dashboard.exa.ai/api-keys)) and run:

```bash
export EXA_API_KEY="your-exa-api-key"
node ./bin/heyalgo.mjs exa eval
```

## Guidelines

- Keep zero external runtime dependencies in `package.json`.
- Add unit tests in `test/` using `node:test` and `node:assert/strict` for every new command, flag, or validation rule.
- Never commit API keys, tokens, or real user credentials; redact secrets in error output.
- Open a pull request against `main` and make sure CI (`node --test test/*.test.mjs`) passes.
