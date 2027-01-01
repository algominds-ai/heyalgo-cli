import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { inspectIntegrationStatus } from "./server.mjs";

const STARTER_AGENTS_MD = `# AGENTS.md

Instructions for OpenAI Codex CLI, Claude Code, and coding agents in this repository.

## Quick Verification

\`\`\`bash
# Run deterministic + OpenAI Responses API LLM-as-Judge evals
npx --yes github:algominds-ai/heyalgo-cli exa eval .codex/eval-suite.json --judge openai --markdown eval-scorecard.md
\`\`\`
`;

const STARTER_EVAL_SUITE = `${JSON.stringify(
  {
    name: "Codex + Exa Search Signal Eval",
    cases: [
      {
        id: "openai-codex-docs",
        mode: "search",
        query: "OpenAI Codex CLI AGENTS.md",
        numResults: 3,
        minResults: 1,
        expectedKeywords: ["codex"],
      },
      {
        id: "exa-homepage-check",
        mode: "search",
        query: "Exa AI web search API",
        numResults: 3,
        minResults: 1,
        expectedDomains: ["exa.ai"],
      },
    ],
  },
  null,
  2,
)}\n`;

const STARTER_WORKFLOW_YML = `name: HeyAlgo AI Search & Signal Evals

on:
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  evals:
    if: \${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.fork != true }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
        with:
          persist-credentials: false
      - uses: algominds-ai/heyalgo-cli@v0.4.0
        with:
          suite: .codex/eval-suite.json
          judge: openai
          model: gpt-4.1-mini
          markdown: eval-scorecard.md
        env:
          # Step-scoped secrets only (never job-level) per OpenAI Codex CI guidance
          EXA_API_KEY: \${{ secrets.EXA_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
`;

export function codexDoctor({ env = process.env, cwd = process.cwd(), home = homedir(), exec = execFileSync } = {}) {
  let codexVersion = null;
  let codexInstalled = false;
  try {
    const out = exec("codex", ["--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 3_000,
    });
    const cleaned = String(out || "").trim().split("\n")[0];
    if (cleaned) {
      codexInstalled = true;
      codexVersion = cleaned.slice(0, 80);
    }
  } catch {
    codexInstalled = false;
  }

  const configPath = join(home, ".codex", "config.toml");
  let configExists = false;
  let hasExaMcp = false;
  let hasHeyalgoMcp = false;
  if (existsSync(configPath)) {
    configExists = true;
    try {
      const toml = readFileSync(configPath, "utf8");
      hasExaMcp = /\[mcp_servers\.exa\]/i.test(toml);
      hasHeyalgoMcp = /\[mcp_servers\.heyalgo\]/i.test(toml);
    } catch {
      // Unreadable config; leave booleans false.
    }
  }

  const agentsMdExists = existsSync(join(cwd, "AGENTS.md"));
  const integrations = inspectIntegrationStatus(env);

  return {
    codexCli: {
      installed: codexInstalled,
      version: codexVersion,
    },
    codexConfig: {
      exists: configExists,
      hasExaMcp,
      hasHeyalgoMcp,
    },
    repository: {
      hasAgentsMd: agentsMdExists,
    },
    integrations: {
      openai: integrations.openai,
      exa: integrations.exa,
      upstashRedis: integrations.upstashRedis,
      neonPostgres: integrations.neonPostgres,
      neonAiGateway: integrations.neonAiGateway,
    },
  };
}

function assertNoSymlinks(root, relPath) {
  const segments = relPath.split("/").filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ENOENT") continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${relPath}`);
    }
  }
}

function safeWriteScaffold(baseDir, relPath, content, force) {
  const root = resolve(baseDir);
  const abs = resolve(root, relPath);
  const rel = relative(root, abs);
  if (isAbsolute(rel) || rel.startsWith("..") || rel.includes("\0")) {
    throw new Error(`Refusing to write outside target directory: ${relPath}`);
  }
  assertNoSymlinks(root, relPath);
  if (!force && existsSync(abs)) {
    return { path: relPath, status: "skipped", reason: "already exists (pass --force to overwrite)" };
  }
  mkdirSync(dirname(abs), { recursive: true });
  try {
    writeFileSync(abs, content, { encoding: "utf8", flag: force ? "w" : "wx" });
  } catch (err) {
    if (!force && err && typeof err === "object" && err.code === "EEXIST") {
      return { path: relPath, status: "skipped", reason: "already exists (pass --force to overwrite)" };
    }
    throw err;
  }
  return { path: relPath, status: "written" };
}

export function codexInit({ cwd = process.cwd(), force = false, includeWorkflow = false } = {}) {
  const files = [
    safeWriteScaffold(cwd, "AGENTS.md", STARTER_AGENTS_MD, force),
    safeWriteScaffold(cwd, ".codex/eval-suite.json", STARTER_EVAL_SUITE, force),
  ];
  if (includeWorkflow) {
    files.push(safeWriteScaffold(cwd, ".github/workflows/heyalgo-evals.yml", STARTER_WORKFLOW_YML, force));
  }
  return {
    ok: true,
    files,
  };
}
