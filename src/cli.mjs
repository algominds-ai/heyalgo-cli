import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clearConfig, readConfig, resolveOrigin, writeConfig } from "./config.mjs";
import {
  checkDomainDeliverability,
  getPublicPlaybook,
  listPublicPlaybooks,
  mcpCallTool,
  mcpListTools,
  pollAgentToken,
  registerAgent,
} from "./client.mjs";
import {
  autoConfigureExaMcpClients,
  autoConfigureMcpClients,
} from "./mcp-install.mjs";
import {
  exaContents,
  exaDecide,
  exaDiff,
  exaSearch,
  extractExcerpt,
  parseCsvList,
  resolveExaApiKey,
  runExaEval,
} from "./exa.mjs";
import {
  neonInitSchema,
  neonQueryHistory,
  neonSaveDecision,
  neonSaveEvalRun,
  neonSaveSnapshot,
  requireNeonConfig,
} from "./neon.mjs";
import {
  BENCH_PROVIDER_ORDER,
  BENCH_PROVIDERS,
  buildBenchPlan,
  detectConfiguredBenchProviders,
  runSearchBenchmark,
  sanitizeBenchDisplayText,
  sanitizeValidatedQueryDisplay,
  validateBenchModel,
  validateBenchProviderNames,
  validateBenchSuite,
  validateSafeJudgeConfig,
} from "./bench.mjs";
import { codexDoctor, codexInit } from "./codex.mjs";
import { INSTALL_HELP, installMcp, renderInstall } from "./install.mjs";
import { analyzeSignals, DEFAULT_OPENAI_MODEL, judgeEvalCase, resolveAiApiMode, resolveAiProviderConfig } from "./openai.mjs";
import { renderBenchHtml, renderBenchMarkdown, renderEvalHtml, renderEvalMarkdown, writeReportFile } from "./report.mjs";
import { fetchStargazers, parseBoundedInt } from "./stars/github.mjs";
import { buildStarsReport, renderStarsMarkdown, renderStarsTable } from "./stars/render.mjs";
import { scoreStargazer, sortScoredStargazers } from "./stars/score.mjs";
import { buildSlackDigestPayload, postSlackDigest, validateSlackWebhook } from "./stars/slack.mjs";
import { captureSentryException } from "./sentry.mjs";
import { createSignalServer, inspectIntegrationStatus } from "./server.mjs";
import {
  DEFAULT_CACHE_TTL_SECONDS,
  parseCacheTtl,
  requireUpstashRedisConfig,
  upstashDel,
  upstashGet,
  upstashPing,
  upstashSet,
  upstashVectorInfo,
  upstashVectorQuery,
  upstashVectorUpsert,
  withUpstashCache,
} from "./upstash.mjs";

const DEFAULT_EVAL_SUITE_URL = new URL("../evals/exa-search-signals.eval.json", import.meta.url);
const DEFAULT_BENCH_SUITE_URL = new URL("../evals/search-benchmark.eval.json", import.meta.url);

const PKG_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function openBrowser(url, spawnImpl = spawn) {
  const cmd =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawnImpl(cmd, args, { stdio: "ignore", detached: true });
    // A missing opener (servers, containers, WSL) is reported as an async "error" event, which
    // would crash login if unhandled. The URL is already printed for the user to open by hand.
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "no-open",
  "no-mcp",
  "no-wait",
  "help",
  "h",
  "version",
  "v",
  "highlights",
  "text",
  "summary",
  "with-key",
  "cache",
  "force",
  "with-workflow",
  "slack",
  "slack-dry-run",
  "dry-run",
  "list",
  "list-providers",
]);
const VALUE_FLAGS = new Set([
  "num",
  "type",
  "category",
  "domains",
  "exclude-domains",
  "since",
  "until",
  "as-of",
  "domain",
  "prompt",
  "question",
  "decisions-file",
  "preset",
  "tools",
  "segment",
  "client",
  "tier",
  "workspace",
  "cache-ttl",
  "persist",
  "judge",
  "model",
  "gateway",
  "api",
  "markdown",
  "html",
  "ttl",
  "id",
  "data",
  "metadata",
  "top-k",
  "table",
  "limit",
  "source",
  "hydrate",
  "min-score",
  "format",
  "out",
  "port",
  "host",
  "profile",
  "providers",
]);
const REPEATABLE_FLAGS = new Set(["question"]);

const EXA_SUBCOMMAND_FLAGS = {
  search: new Set([
    "num", "type", "category", "domains", "exclude-domains",
    "since", "until", "as-of", "highlights", "text", "summary",
    "cache", "cache-ttl", "json", "help", "h",
  ]),
  contents: new Set(["as-of", "highlights", "text", "summary", "json", "help", "h"]),
  snapshot: new Set([
    "as-of", "num", "type", "category", "domains", "exclude-domains",
    "highlights", "text", "summary", "cache", "cache-ttl", "json", "help", "h",
  ]),
  decide: new Set([
    "num", "type", "domain", "prompt", "question", "decisions-file",
    "preset", "domains", "exclude-domains", "persist", "json", "help", "h",
  ]),
  diff: new Set(["as-of", "num", "type", "domains", "exclude-domains", "persist", "json", "help", "h"]),
  eval: new Set(["judge", "model", "gateway", "api", "persist", "markdown", "html", "json", "help", "h"]),
  "mcp-install": new Set(["tools", "with-key", "json", "help", "h"]),
};

const SIGNAL_SUBCOMMAND_FLAGS = {
  analyze: new Set([
    "num", "type", "as-of", "domains", "exclude-domains",
    "model", "gateway", "api", "cache", "cache-ttl", "persist", "json", "help", "h",
  ]),
};

const CODEX_SUBCOMMAND_FLAGS = {
  doctor: new Set(["json", "help", "h"]),
  init: new Set(["force", "with-workflow", "json", "help", "h"]),
};

const STARS_FLAGS = new Set([
  "limit",
  "source",
  "since",
  "hydrate",
  "min-score",
  "format",
  "out",
  "markdown",
  "slack",
  "slack-dry-run",
  "json",
  "help",
  "h",
]);

const CACHE_SUBCOMMAND_FLAGS = {
  status: new Set(["json", "help", "h"]),
  get: new Set(["json", "help", "h"]),
  set: new Set(["ttl", "json", "help", "h"]),
  del: new Set(["json", "help", "h"]),
  "vector-upsert": new Set(["id", "data", "metadata", "json", "help", "h"]),
  "vector-query": new Set(["top-k", "json", "help", "h"]),
};

const DB_SUBCOMMAND_FLAGS = {
  init: new Set(["json", "help", "h"]),
  history: new Set(["table", "limit", "json", "help", "h"]),
};

const DOCTOR_FLAGS = new Set(["json", "help", "h"]);
const SERVE_FLAGS = new Set(["port", "host", "help", "h"]);
const BENCH_FLAGS = new Set([
  "providers",
  "judge",
  "model",
  "gateway",
  "api",
  "markdown",
  "html",
  "list",
  "list-providers",
  "dry-run",
  "json",
  "help",
  "h",
]);

const EXA_SUBCOMMAND_HELP = {
  search: `heyalgo exa search — Live AI web search powered by Exa (requires EXA_API_KEY)

Usage:
  heyalgo exa search <query> [options]

Options:
  -n, --num <1-100>            Number of results (default: 5)
  --type <mode>                auto | fast | deep | lite | neural (default: auto)
  --category <name>            Exa category (company, news, research paper, people, ...)
  --domains <a.com,b.com>      Restrict results to comma-separated domains
  --exclude-domains <x.com>    Exclude comma-separated domains
  --since <YYYY-MM-DD>         Start published date (live search only)
  --until <YYYY-MM-DD>         End published date (live search only)
  --as-of <YYYY-MM-DD>         Pin to an Exa Snapshot date (cannot combine with --since/--until)
  --highlights                 Return concise query-relevant highlights (default)
  --text                       Return full extracted page text
  --summary                    Return page summaries
  --cache                      Cache response in Upstash Redis (requires UPSTASH_REDIS_REST_*)
  --cache-ttl <seconds>        Upstash Redis cache TTL in seconds (default: 3600)
  --json                       Machine-readable JSON output
`,
  contents: `heyalgo exa contents — Extract clean page text, highlights, or summaries (requires EXA_API_KEY)

Usage:
  heyalgo exa contents <url...> [options]

Options:
  --as-of <YYYY-MM-DD>         Fetch the stored Exa Snapshot version as of UTC date
  --text                       Return full page text (default when no format flag is set)
  --highlights                 Return concise highlights
  --summary                    Return page summaries
  --json                       Machine-readable JSON output
`,
  snapshot: `heyalgo exa snapshot — Search the web as it existed on a past UTC date (requires EXA_API_KEY)

Usage:
  heyalgo exa snapshot <query> --as-of YYYY-MM-DD [options]

Options:
  --as-of <YYYY-MM-DD>         Required UTC cutoff date (today or earlier)
  -n, --num <1-100>            Number of results (default: 5)
  --type <auto|lite>           Snapshot supports auto or lite (default: auto)
  --category <name>            Exa category filter
  --domains <a.com,b.com>      Restrict results to comma-separated domains
  --exclude-domains <x.com>    Exclude comma-separated domains
  --highlights / --text / --summary
  --json                       Machine-readable JSON output
`,
  decide: `heyalgo exa decide — Structured typed answers via Exa Decisions (requires EXA_API_KEY)

Usage:
  heyalgo exa decide <query> [options]

Behavior:
  - With no --question or --decisions-file, runs the 4-question B2B \`qualify\` preset
    (operating_status [choice], is_b2b [noul], active_growth_signals [noul], technical_buyer_fit [score]).
  - Passing -q/--question runs ONLY your custom questions unless you also pass --preset qualify.
  - Answer types:
      noul    -> probability 0..1 that a yes/no statement is true
      choice  -> most likely option key + per-option probabilities & confidence
      score   -> probability-weighted ordinal level (0..N) + legend & confidence
      refusal -> retrieved results did not contain enough evidence

Options:
  --domain <domain>            Target company domain (disambiguates entity)
  --preset qualify             Include the default 4-question B2B rubric alongside custom -q flags
  -q, --question <spec>        Repeatable yes/no (noul) question: "key:Question?" or "Question?" (auto-keyed q1, q2...)
  --prompt <text>              Shared decisionPrompt guiding all questions
  --decisions-file <path>      JSON file with { "decisionPrompt"?, "questions": { ... } }
  -n, --num <1-100>            Number of search results to ground answers (default: 8)
  --type <mode>                auto | fast | deep | lite | neural (default: auto)
  --domains / --exclude-domains
  --json                       Machine-readable JSON output
`,
  diff: `heyalgo exa diff — Compare top-N live Exa search results vs. an earlier Exa Snapshot (requires EXA_API_KEY)

Usage:
  heyalgo exa diff <query> --as-of YYYY-MM-DD [options]

Compares the top-N live results against the top-N stored results as of --as-of,
grouping URLs into added, changed (title and page-text/highlight diff), removed, and unchanged.

Options:
  --as-of <YYYY-MM-DD>         Required UTC Snapshot date (today or earlier)
  -n, --num <1-100>            Top-N results to compare on each side (default: 5)
  --type <auto|lite>           Snapshot-compatible search type (default: auto)
  --domains <a.com,b.com>      Restrict diff to specific domains
  --exclude-domains <x.com>    Exclude comma-separated domains
  --json                       Machine-readable JSON output
`,
  eval: `heyalgo exa eval — Run reproducible Exa Search, Decisions & Snapshot quality/latency evals (requires EXA_API_KEY)

Usage:
  heyalgo exa eval [suite.json] [options]

If [suite.json] is omitted, runs the bundled 3-case suite (evals/exa-search-signals.eval.json).
Exits 0 when all cases pass, 1 when any case fails.

Options:
  --judge <openai|neon>        Grade each case 0-100 (openai uses Responses API; neon uses Chat Completions)
  --model <name>               Model ID for LLM judge (default: ${DEFAULT_OPENAI_MODEL})
  --gateway <openai|neon>      Inference gateway for LLM judge (default: openai)
  --api <responses|chat>       OpenAI API mode (default: responses for openai, chat for neon)
  --markdown <path>            Write a Markdown scorecard (written even when eval cases fail)
  --html <path>                Write a standalone dark-mode HTML scorecard
  --persist neon               Save run summary and case results to Neon Postgres
  --json                       Machine-readable JSON output

Suite JSON schema:
  {
    "name": "My Eval Suite",
    "cases": [
      {
        "id": "case-1",
        "mode": "search | decide | contents",
        "query": "required for search/decide",
        "urls": ["https://..."],
        "snapshotAsOf": "2026-12-01",
        "minResults": 1,
        "expectedDomains": ["exa.ai"],
        "expectedKeywords": ["search"],
        "expectedDecisions": { "is_b2b": { "minNoul": 0.7 }, "operating_status": { "choice": "operating" } }
      }
    ]
  }
`,
  "mcp-install": `heyalgo exa mcp-install — Auto-configure Exa hosted MCP (https://mcp.exa.ai/mcp)

Usage:
  heyalgo exa mcp-install [options]

Configures Claude Code, OpenAI Codex CLI, and Cursor (when detected).

Options:
  --tools <a,b,c|all>          Comma-separated Exa MCP tools, or "all" for unfiltered endpoint
  --with-key                   Include EXA_API_KEY header in Claude Code & Cursor configs
  --json                       Machine-readable JSON output
`,
};

function assignFlag(flags, key, value) {
  if (REPEATABLE_FLAGS.has(key)) {
    if (!Array.isArray(flags[key])) flags[key] = [];
    flags[key].push(value);
    return;
  }
  if (key === "client" && flags.client !== undefined) {
    flags.client = [flags.client, value].flat();
    return;
  }
  flags[key] = value;
}

function assertAllowedFlags(flags, allowed, commandLabel) {
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) {
      const hint =
        key === "provider" && allowed.has("providers")
          ? ' Did you mean "--providers"?'
          : "";
      throw new Error(
        `Unknown or unsupported flag "--${key}" for \`${commandLabel}\`.${hint} Run \`${commandLabel} --help\`.`,
      );
    }
  }
}

const SHORT_FLAGS = new Set(["-h", "-v", "-n", "-q"]);

function isFlagBoundary(token) {
  return token === undefined || token.startsWith("--") || SHORT_FLAGS.has(token);
}

export function parseFlags(argv) {
  const positional = [];
  const flags = {};
  let afterSeparator = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (afterSeparator) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterSeparator = true;
      continue;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "-v") {
      flags.version = true;
      continue;
    }
    if (arg === "-n") {
      const next = argv[i + 1];
      if (isFlagBoundary(next)) {
        throw new Error("Missing value for -n (--num).");
      }
      flags.num = argv[++i];
      continue;
    }
    if (arg === "-q") {
      const next = argv[i + 1];
      if (isFlagBoundary(next)) {
        throw new Error("Missing value for -q (--question).");
      }
      assignFlag(flags, "question", argv[++i]);
      continue;
    }
    if (arg.startsWith("--")) {
      const raw = arg.slice(2);
      const eq = raw.indexOf("=");
      if (eq !== -1) {
        const key = raw.slice(0, eq);
        const val = raw.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          const lower = val.trim().toLowerCase();
          if (lower === "true" || lower === "1") {
            flags[key] = true;
          } else if (lower === "false" || lower === "0") {
            flags[key] = false;
          } else {
            throw new Error(`Invalid boolean value for --${key}: "${val}". Use true or false.`);
          }
          continue;
        }
        assignFlag(flags, key, val);
        continue;
      }
      if (BOOLEAN_FLAGS.has(raw)) {
        flags[raw] = true;
        continue;
      }
      const next = argv[i + 1];
      if (isFlagBoundary(next)) {
        if (VALUE_FLAGS.has(raw)) {
          throw new Error(`Missing value for --${raw}.`);
        }
        assignFlag(flags, raw, true);
      } else {
        assignFlag(flags, raw, next);
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp(out = process.stdout) {
  out.write(`heyalgo — Official HeyAlgo CLI, Open-Source AI Agent Stack & MCP Installer

Run a command without installing:  npx --yes github:algominds-ai/heyalgo-cli <command>
Or install it once:                npm install -g github:algominds-ai/heyalgo-cli

Usage:
  heyalgo bench [suite.json]     Multi-provider AI Search API benchmark (Exa vs Tavily/Brave/Serper/Firecrawl/Perplexity)
  heyalgo exa <subcommand>       Native Exa Search, Contents, Snapshot, Decisions & Evals (BYOK, no login)
  heyalgo signal analyze <q>     OpenAI Responses API / Neon AI Gateway buying-signal synthesis
  heyalgo codex <doctor|init>    OpenAI Codex CLI diagnostics & AGENTS.md + eval/workflow scaffolding
  heyalgo stars <owner/repo>     Warm GitHub stargazer community signal monitor (no emails, BYOK token)
  heyalgo cache <subcommand>     Upstash Redis REST caching & Upstash Vector semantic signal store
  heyalgo db <init|history>      Neon Serverless Postgres HTTP SQL schema & run history
  heyalgo doctor [--json]        Inspect local runtime & configured OSS stack integrations (no secrets)
  heyalgo serve [--port 8080]    Run self-hosted Railway-ready Signal Worker HTTP API & status dashboard
  heyalgo check <domain>         Audit any domain's MX/SPF/DMARC/DKIM free (no login)
  heyalgo play [slug]            Browse or inspect signal outbound playbooks (no login)
  npx --yes github:algominds-ai/heyalgo-cli install
                                 Add HeyAlgo MCP to Claude, Codex, Cursor & T3 Code (no login, keeps your servers)
  heyalgo login                  Connect your HeyAlgo account & auto-install MCP
  heyalgo status [--json]        Check workspace credits, plan, and canLaunch status
  heyalgo upgrade [--tier id]    Open Stripe Checkout and wait until sending unlocks
  heyalgo tools [--json]         List all 150+ hosted HeyAlgo MCP tools
  heyalgo call <tool> [json]     Invoke any HeyAlgo MCP tool directly
  heyalgo logout                 Remove stored local credentials

Run \`heyalgo bench --help\`, \`exa --help\`, \`signal --help\`, \`codex --help\`, \`stars --help\`, \`cache --help\`, \`db --help\`, \`serve --help\`, or \`install --help\` for details.

Options:
  --json                 Machine-readable JSON output (ideal for AI agents)
  --cache                Cache Exa search/snapshot results in Upstash Redis (requires UPSTASH_REDIS_REST_*)
  --persist neon         Persist diff, decision, eval, or signal runs into Neon Postgres (NEON_DATABASE_URL)
  --judge openai         Add OpenAI / Neon AI Gateway LLM-as-Judge scoring to \`exa eval\`
  --segment <name>       Filter playbooks by segment (saas, agency, recruiting)
  --client <name>        Agent name shown during login (default: "HeyAlgo CLI")
  --tier <planId>        Plan ID for upgrade (default: team-20000 for $50/mo)
  --workspace <id>       Target workspace ID
  --no-open              Do not auto-open the browser
  --no-mcp               Skip auto-configuring Claude Code / Codex / Cursor MCP
  --no-wait              Return checkout URL immediately without polling
  -h, --help             Show this help message
`);
}

function printExaHelp(out = process.stdout) {
  out.write(`heyalgo exa — Standalone open-source Exa AI search, Snapshot, Decisions & evals

Requires EXA_API_KEY (except \`mcp-install\`). No HeyAlgo account required.
Get a key at https://dashboard.exa.ai/api-keys

Usage:
  heyalgo exa search <query> [options]        Live AI web search with highlights, text, or summary
  heyalgo exa contents <url...> [options]     Extract clean page contents/highlights for URLs
  heyalgo exa snapshot <query> --as-of DATE   Search the web as it existed on YYYY-MM-DD (Exa Snapshot)
  heyalgo exa decide <query> [options]        Typed probability answers via Exa Decisions (default: B2B qualify)
  heyalgo exa diff <query> --as-of DATE       Compare live web vs. Exa Snapshot to surface buying/doc changes
  heyalgo exa eval [suite.json] [--json]      Run search, Decisions & Snapshot quality/latency eval suite
  heyalgo exa mcp-install [options]           Install Exa hosted MCP into Claude Code, Codex, and Cursor

Options (run \`heyalgo exa <subcommand> --help\` for subcommand details & eval schema):
  -n, --num <1-100>            Number of results (default: 5; decide: 8)
  --type <mode>                Search mode: auto, fast, deep, lite, neural (Snapshot: auto, lite)
  --category <name>            Exa category filter (e.g. company, news, research paper, people)
  --domains <a.com,b.com>      Restrict results to comma-separated domains
  --exclude-domains <x.com>    Exclude comma-separated domains
  --since <YYYY-MM-DD>         Start published date (live search only; cannot combine with --as-of)
  --until <YYYY-MM-DD>         End published date (live search only; cannot combine with --as-of)
  --as-of <YYYY-MM-DD>         Pin search, contents, or diff to an Exa Snapshot UTC date (today or earlier)
  --highlights                 Return concise query-relevant highlights
  --text                       Return full extracted page text
  --summary                    Return page summaries
  --domain <domain>            Target company domain for \`exa decide\`
  --preset qualify             Combine default 4-question B2B rubric with custom \`-q\` flags
  --prompt <text>              Shared decisionPrompt for \`exa decide\`
  -q, --question <spec>        Repeatable yes/no (noul) question ("key:text" or "text"); replaces preset unless --preset qualify
  --decisions-file <path>      JSON file with custom Exa Decisions \`questions\` rubric
  --tools <a,b,c|all>          Comma-separated tools (or "all") for \`exa mcp-install\`
  --with-key                   Include EXA_API_KEY header when configuring MCP clients
  --json                       Machine-readable JSON output
  -h, --help                   Show this help message
`);
}

function cmdInstall(rest, flags, io) {
  if (flags.help || flags.h) {
    io.stdout.write(INSTALL_HELP);
    return 0;
  }
  if (rest.length) throw new Error(`Unexpected argument(s) for \`heyalgo install\`: ${rest.join(" ")}. Use --client <name>.`);
  assertAllowedFlags(flags, new Set(["profile", "client", "dry-run", "json"]), "heyalgo install");
  const result = installMcp({
    profile: flags.profile,
    clients: parseCsvList(flags.client, "--client"),
    dryRun: Boolean(flags["dry-run"]),
    home: io.home,
    env: io.env,
    exec: io.exec,
  });
  io.stdout.write(flags.json ? `${JSON.stringify(result, null, 2)}\n` : renderInstall(result));
  return result.ok ? 0 : 1;
}

async function cmdLogin(flags, io) {
  const origin = resolveOrigin(io.env);
  const lastClient = [flags.client].flat().at(-1);
  const clientName = typeof lastClient === "string" ? lastClient : "HeyAlgo CLI";
  const asJson = Boolean(flags.json);

  const reg = await registerAgent(origin, clientName);

  if (asJson) {
    io.stdout.write(
      `${JSON.stringify({
        step: "claim_required",
        verification_uri: reg.verification_uri,
        user_code: reg.user_code,
        expires_in: reg.expires_in,
      })}\n`,
    );
  } else {
    io.stdout.write(`\nConnect HeyAlgo (${clientName})\n`);
    io.stdout.write(`1. Open: ${reg.verification_uri}\n`);
    io.stdout.write(`2. Sign in, then enter agent code: ${reg.user_code}\n\n`);
    if (!flags["no-open"]) {
      openBrowser(reg.verification_uri);
    }
    io.stdout.write("Waiting for approval...\n");
  }

  const deadline = Date.now() + (Number(reg.expires_in) || 900) * 1000;
  let intervalMs = (Number(reg.interval) || 5) * 1000;

  while (Date.now() < deadline) {
    await sleep(io.pollDelayMs ?? intervalMs);
    const poll = await pollAgentToken(origin, reg.claim_token);

    if (poll.status === "pending") {
      intervalMs = poll.interval * 1000;
      continue;
    }

    if (poll.status === "expired") {
      throw new Error(poll.message || "Claim link expired. Run `npx --yes github:algominds-ai/heyalgo-cli login` again.");
    }

    const savedPath = writeConfig(
      {
        accessToken: poll.data.access_token,
        mcpEndpoint: poll.data.mcp_endpoint,
        workspaceId: poll.data.workspace_id,
        keyPrefix: poll.data.key_prefix,
        origin,
      },
      io.env,
    );

    const mcpResults = flags["no-mcp"]
      ? []
      : autoConfigureMcpClients(poll.data.mcp_endpoint, poll.data.access_token);

    if (asJson) {
      io.stdout.write(
        `${JSON.stringify({
          step: "connected",
          mcp_endpoint: poll.data.mcp_endpoint,
          workspace_id: poll.data.workspace_id,
          key_prefix: poll.data.key_prefix,
          config_path: savedPath,
          mcp_clients: mcpResults,
        })}\n`,
      );
    } else {
      io.stdout.write(`\nConnected! Key ${poll.data.key_prefix} saved to ${savedPath}\n`);
      for (const item of mcpResults) {
        if (item.status === "configured") {
          const suffix = item.note ? ` (${item.note})` : "";
          io.stdout.write(`  ✓ Auto-configured MCP for ${item.client}${suffix}\n`);
        }
      }
      io.stdout.write(`\nNext: run \`npx --yes github:algominds-ai/heyalgo-cli status\` or open Claude Code and start finding buyers.\n`);
    }

    return 0;
  }

  throw new Error("Timed out waiting for approval. Run `npx --yes github:algominds-ai/heyalgo-cli login` again.");
}

function requireAuth(env) {
  const cfg = readConfig(env);
  if (!cfg.accessToken) {
    throw new Error("Not signed in. Run `npx --yes github:algominds-ai/heyalgo-cli login` first.");
  }
  return cfg;
}

async function cmdStatus(flags, io) {
  const cfg = requireAuth(io.env);
  const args = typeof flags.workspace === "string" ? { workspaceId: flags.workspace } : {};
  const res = await mcpCallTool(cfg.mcpEndpoint, cfg.accessToken, "get_billing_status", args);

  if (res.isError) throw new Error(res.text);

  if (flags.json) {
    io.stdout.write(`${JSON.stringify(res.data ?? res.text, null, 2)}\n`);
    return 0;
  }

  const d = res.data || {};
  io.stdout.write(`Workspace:  ${d.workspaceId}\n`);
  io.stdout.write(`Can launch: ${d.canLaunch ? "yes" : "no (run `npx --yes github:algominds-ai/heyalgo-cli upgrade`)"}\n`);
  io.stdout.write(`Plan:       ${d.subscription?.currentTier?.id ?? "free"}\n`);
  io.stdout.write(`Credits:    ${d.credits?.available ?? "unknown"}\n`);
  return 0;
}

async function cmdUpgrade(flags, io) {
  const cfg = requireAuth(io.env);
  const tierId = typeof flags.tier === "string" ? flags.tier : "team-20000";
  const args = {
    tierId,
    ...(typeof flags.workspace === "string" ? { workspaceId: flags.workspace } : {}),
  };

  const res = await mcpCallTool(
    cfg.mcpEndpoint,
    cfg.accessToken,
    "create_subscription_checkout_link",
    args,
  );

  if (res.isError) throw new Error(res.text);

  const link = res.data || {};
  if (flags.json) {
    io.stdout.write(`${JSON.stringify(link)}\n`);
  } else {
    io.stdout.write(`\nCheckout URL (${link.status}):\n${link.url}\n\n`);
    if (!flags["no-open"] && link.url) openBrowser(link.url);
  }

  if (flags["no-wait"] || link.status === "already_subscribed") return 0;

  if (!flags.json) io.stdout.write("Waiting for checkout to complete...\n");
  const deadline = Date.now() + 15 * 60 * 1000;
  const statusArgs = typeof flags.workspace === "string" ? { workspaceId: flags.workspace } : {};

  while (Date.now() < deadline) {
    await sleep(io.pollDelayMs ?? 5000);
    const check = await mcpCallTool(cfg.mcpEndpoint, cfg.accessToken, "get_billing_status", statusArgs);
    if (!check.isError && check.data?.canLaunch) {
      if (flags.json) {
        io.stdout.write(`${JSON.stringify({ canLaunch: true, workspaceId: check.data.workspaceId })}\n`);
      } else {
        io.stdout.write("\nSubscription active — sending is unlocked!\n");
      }
      return 0;
    }
  }

  throw new Error("Timed out waiting for subscription activation.");
}

async function cmdTools(flags, io) {
  const cfg = requireAuth(io.env);
  const tools = await mcpListTools(cfg.mcpEndpoint, cfg.accessToken);

  if (flags.json) {
    io.stdout.write(`${JSON.stringify(tools, null, 2)}\n`);
    return 0;
  }

  for (const tool of tools) {
    io.stdout.write(`${tool.name.padEnd(36)} ${tool.description || ""}\n`);
  }
  return 0;
}

async function cmdCall(positional, flags, io) {
  const cfg = requireAuth(io.env);
  const [toolName, rawJson] = positional;
  if (!toolName) {
    throw new Error("Usage: heyalgo call <toolName> ['{\"key\":\"value\"}']");
  }

  let args = {};
  if (rawJson) {
    try {
      args = JSON.parse(rawJson);
    } catch {
      throw new Error("Second argument must be valid JSON.");
    }
  }
  if (typeof flags.workspace === "string" && !args.workspaceId) {
    args.workspaceId = flags.workspace;
  }

  const res = await mcpCallTool(cfg.mcpEndpoint, cfg.accessToken, toolName, args);
  io.stdout.write(`${res.data ? JSON.stringify(res.data, null, 2) : res.text}\n`);

  if (res.data?.error === "billing_required") return 2;
  return res.isError ? 1 : 0;
}

async function cmdCheck(positional, flags, io) {
  const [domain] = positional;
  if (!domain) {
    throw new Error("Usage: heyalgo check <domain> [--json]");
  }

  const origin = resolveOrigin(io.env);
  const report = await checkDomainDeliverability(origin, domain);

  if (flags.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  io.stdout.write(`\nOutbound Deliverability Audit: ${report.domain}\n`);
  io.stdout.write(`Score:    ${report.score}/100 (Grade ${report.grade})\n`);
  io.stdout.write(`Host:     ${report.mailProvider}\n`);
  io.stdout.write(`DMARC:    ${report.dmarcPolicy ? `p=${report.dmarcPolicy}` : "missing"}\n\n`);

  for (const check of report.checks ?? []) {
    const badge = check.status === "pass" ? "PASS" : check.status === "warn" ? "WARN" : "FAIL";
    io.stdout.write(`  [${badge}] ${check.label.padEnd(20)} ${check.summary}\n`);
  }

  if (report.topFixes?.length) {
    io.stdout.write(`\nTop fix:\n  - ${report.topFixes[0]}\n`);
  }

  io.stdout.write(
    `\nFull shareable report: ${origin}/check?domain=${encodeURIComponent(report.domain)}\n`,
  );
  io.stdout.write(
    "Next: run `npx --yes github:algominds-ai/heyalgo-cli login` to spin up pre-warmed sending domains or find 10 buyers free.\n",
  );
  return 0;
}

async function cmdPlay(positional, flags, io) {
  const [slug] = positional;
  const origin = resolveOrigin(io.env);

  if (slug) {
    const playbook = await getPublicPlaybook(origin, slug);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(playbook, null, 2)}\n`);
      return 0;
    }

    io.stdout.write(`\n${playbook.title} [${playbook.segment}] (${playbook.kind})\n`);
    io.stdout.write(`${playbook.tagline}\n\n`);
    io.stdout.write(`Signal:   ${playbook.signalSummary}\n`);
    io.stdout.write(`Roles:    ${(playbook.targetRoles ?? []).join(", ")}\n`);
    io.stdout.write(`Channels: ${(playbook.channels ?? []).join(", ")}\n`);
    io.stdout.write(`Share:    ${playbook.shareUrl}\n\n`);
    io.stdout.write(`Agent prompt:\n${playbook.claudePrompt}\n\n`);
    io.stdout.write("Run `npx --yes github:algominds-ai/heyalgo-cli login` to execute this playbook inside Claude Code, Cursor, or Codex.\n");
    return 0;
  }

  const segment = typeof flags.segment === "string" ? flags.segment : undefined;
  const listing = await listPublicPlaybooks(origin, { segment });

  if (flags.json) {
    io.stdout.write(`${JSON.stringify(listing, null, 2)}\n`);
    return 0;
  }

  const all = [...(listing.curated ?? []), ...(listing.community ?? [])];
  if (!all.length) {
    io.stdout.write("No playbooks found.\n");
    return 0;
  }

  io.stdout.write(`\nHeyAlgo Signal Playbooks (${all.length})\n\n`);
  for (const item of all) {
    const tag = item.kind === "community" ? "community" : "curated";
    io.stdout.write(`  ${item.slug.padEnd(32)} [${item.segment}/${tag}] ${item.title}\n`);
  }
  io.stdout.write("\nInspect any playbook: npx --yes github:algominds-ai/heyalgo-cli play <slug>\n");
  return 0;
}

function formatDecisionAnswer(key, ans) {
  if (!ans || ans.type === "refusal") {
    return `  ${key.padEnd(24)} [refusal] Not enough evidence in retrieved results`;
  }
  if (ans.type === "noul") {
    const pct = typeof ans.noul === "number" ? `${(ans.noul * 100).toFixed(1)}%` : String(ans.noul);
    return `  ${key.padEnd(24)} [noul]   ${pct} yes`;
  }
  if (ans.type === "choice") {
    const prob = typeof ans.probabilities?.[ans.choice] === "number"
      ? ` (${(ans.probabilities[ans.choice] * 100).toFixed(1)}% prob, conf ${ans.confidence ?? "?"})`
      : "";
    return `  ${key.padEnd(24)} [choice] ${ans.choice}${prob}`;
  }
  if (ans.type === "score") {
    const rounded = String(Math.round(ans.score ?? 0));
    const desc = ans.legend?.[rounded] ? ` — ${ans.legend[rounded]}` : "";
    return `  ${key.padEnd(24)} [score]  ${ans.score} (conf ${ans.confidence ?? "?"})${desc}`;
  }
  return `  ${key.padEnd(24)} ${JSON.stringify(ans)}`;
}

function writeSearchResultsText(out, res, heading, { fullText = false } = {}) {
  out.write(`\n${heading}\n`);
  const metaParts = [];
  if (typeof res.searchTime === "number" && Number.isFinite(res.searchTime)) {
    metaParts.push(`${Math.round(res.searchTime)}ms`);
  }
  if (res.costDollars?.total != null) {
    metaParts.push(`$${res.costDollars.total}`);
  }
  const metaSuffix = metaParts.length ? ` (${metaParts.join(" · ")})` : "";
  out.write(`Results: ${res.results.length}${metaSuffix}\n\n`);

  for (let i = 0; i < res.results.length; i++) {
    const r = res.results[i];
    const dateTag = r.publishedDate ? ` (${String(r.publishedDate).slice(0, 10)})` : "";
    out.write(`${i + 1}. ${r.title || "(untitled)"}${dateTag}\n`);
    out.write(`   ${r.url || r.id}\n`);
    if (fullText && r.text) {
      out.write(`   ${String(r.text).trim()}\n`);
    } else {
      const excerpt = extractExcerpt(r, 260);
      if (excerpt) {
        out.write(`   ${excerpt}\n`);
      }
    }
    out.write("\n");
  }
}

async function cmdExa(positional, flags, io) {
  const [sub, ...rest] = positional;
  if (!sub || sub === "help") {
    printExaHelp(io.stdout);
    return 0;
  }

  if (flags.help || flags.h) {
    if (Object.hasOwn(EXA_SUBCOMMAND_HELP, sub)) {
      io.stdout.write(EXA_SUBCOMMAND_HELP[sub]);
      return 0;
    }
    printExaHelp(io.stdout);
    return 0;
  }

  if (!Object.hasOwn(EXA_SUBCOMMAND_FLAGS, sub)) {
    const valid = Object.keys(EXA_SUBCOMMAND_FLAGS).join(", ");
    throw new Error(`Unknown exa subcommand: "${sub}". Valid subcommands: ${valid}. Run \`heyalgo exa --help\` for usage.`);
  }

  assertAllowedFlags(flags, EXA_SUBCOMMAND_FLAGS[sub], `heyalgo exa ${sub}`);

  const ctx = {
    env: io.env,
    fetchImpl: io.fetchImpl,
    todayUtc: io.todayUtc,
  };

  if (sub === "search" || sub === "snapshot") {
    const query = rest.join(" ").trim();
    if (!query) {
      throw new Error(
        sub === "snapshot"
          ? "Usage: heyalgo exa snapshot <query> --as-of YYYY-MM-DD [--num 5] [--json]"
          : "Usage: heyalgo exa search <query> [--num 5] [--type auto] [--json]",
      );
    }
    const asOf = flags["as-of"];
    if (sub === "snapshot" && !asOf) {
      throw new Error("Missing required --as-of YYYY-MM-DD flag for `heyalgo exa snapshot`.");
    }
    const searchOpts = {
      numResults: flags.num,
      type: flags.type,
      category: flags.category,
      includeDomains: parseCsvList(flags.domains, "--domains"),
      excludeDomains: parseCsvList(flags["exclude-domains"], "--exclude-domains"),
      startPublishedDate: flags.since,
      endPublishedDate: flags.until,
      snapshotAsOf: asOf,
      highlights: flags.highlights,
      text: flags.text === true,
      summary: flags.summary === true,
    };
const isValidSearchCacheEntry = (v) =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.results));

    let res;
    let cacheMeta = null;
    if (flags.cache === true) {
      const ttlSeconds = parseCacheTtl(flags["cache-ttl"], DEFAULT_CACHE_TTL_SECONDS);
      const cached = await withUpstashCache(
        {
          namespace: `exa:${sub}`,
          payload: { query, ...searchOpts },
          ttlSeconds,
          compute: () => exaSearch(query, searchOpts, ctx),
          validate: isValidSearchCacheEntry,
        },
        ctx,
      );
      res = cached.value;
      cacheMeta = {
        provider: "upstash",
        hit: cached.hit,
        key: cached.key,
        ttlSeconds,
        ...(cached.cacheError ? { error: cached.cacheError } : {}),
      };
    } else {
      res = await exaSearch(query, searchOpts, ctx);
    }
    if (flags.json) {
      const payload = cacheMeta ? { ...res, cache: cacheMeta } : res;
      io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    const label = res.snapshotAsOf
      ? `Exa Snapshot (${res.snapshotAsOf}): ${res.query}`
      : `Exa Search (${res.type}): ${res.query}`;
    const cacheTag = cacheMeta
      ? cacheMeta.error
        ? ` [Upstash cache: FALLBACK (${cacheMeta.error})]`
        : ` [Upstash cache: ${cacheMeta.hit ? "HIT" : "MISS"}]`
      : "";
    writeSearchResultsText(io.stdout, res, `${label}${cacheTag}`, { fullText: flags.text === true });
    return 0;
  }

  if (sub === "contents") {
    const res = await exaContents(
      rest,
      {
        snapshotAsOf: flags["as-of"],
        highlights: flags.highlights === true,
        summary: flags.summary === true,
        text: flags.text,
      },
      ctx,
    );
    const failedStatuses = res.statuses.filter((s) => s.status !== "success");
    const allFailed = res.results.length === 0 && failedStatuses.length > 0;
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return allFailed ? 1 : 0;
    }
    const heading = res.snapshotAsOf
      ? `Exa Contents Snapshot (${res.snapshotAsOf})`
      : "Exa Contents";
    const renderFullText = flags.text === true || (flags.text === undefined && !flags.highlights && !flags.summary);
    writeSearchResultsText(io.stdout, res, heading, { fullText: renderFullText });
    if (failedStatuses.length) {
      io.stdout.write("Unavailable URLs:\n");
      for (const s of failedStatuses) {
        io.stdout.write(`  - ${s.id}: ${s.error?.tag || s.status}\n`);
      }
    }
    return allFailed ? 1 : 0;
  }

  if (sub === "decide") {
    const query = rest.join(" ").trim();
    if (!query) {
      throw new Error(
        'Usage: heyalgo exa decide <query> [--domain acme.com] [--preset qualify] [--question "key:question"] [--decisions-file rubric.json] [--persist neon] [--json]',
      );
    }
    if (flags.persist !== undefined) {
      if (String(flags.persist).trim().toLowerCase() !== "neon") {
        throw new Error(`Unsupported --persist target "${flags.persist}". Supported: neon.`);
      }
      requireNeonConfig(io.env);
    }
    const res = await exaDecide(
      query,
      {
        numResults: flags.num,
        type: flags.type,
        domain: flags.domain,
        preset: flags.preset,
        decisionPrompt: flags.prompt,
        questions: Array.isArray(flags.question) ? flags.question : undefined,
        decisionsFile: flags["decisions-file"],
        includeDomains: parseCsvList(flags.domains, "--domains"),
        excludeDomains: parseCsvList(flags["exclude-domains"], "--exclude-domains"),
      },
      ctx,
    );
    let persisted = null;
    if (flags.persist !== undefined) {
      try {
        const saved = await neonSaveDecision(
          { query: res.query, domain: flags.domain || null, answers: res.answers, payload: res },
          ctx,
        );
        persisted = { provider: "neon", id: saved.id };
      } catch (persistErr) {
        await captureSentryException(persistErr, { command: "exa decide", stage: "neon_persist" }, { env: io.env, fetchImpl: io.fetchImpl, release: `heyalgo-cli@${PKG_VERSION}` });
        persisted = { provider: "neon", error: persistErr instanceof Error ? persistErr.message : String(persistErr) };
      }
    }
    const persistFailed = Boolean(persisted?.error);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(persisted ? { ...res, persisted } : res, null, 2)}\n`);
      return persistFailed ? 1 : 0;
    }
    io.stdout.write(`\nExa Decisions: ${res.query}\n`);
    const cost = res.costDollars?.total != null ? ` · $${res.costDollars.total}` : "";
    const persistTag = persisted
      ? persisted.error
        ? ` · Neon persist FAILED (${persisted.error})`
        : ` · saved to Neon (#${persisted.id})`
      : "";
    io.stdout.write(`Sources: ${res.results.length}${cost}${persistTag}\n\n`);
    for (const [k, ans] of Object.entries(res.answers)) {
      const labelNote = /^q\d+$/.test(k) && res.questions?.[k] ? `  # ${res.questions[k]}` : "";
      io.stdout.write(`${formatDecisionAnswer(k, ans)}${labelNote}\n`);
    }
    if (res.results.length) {
      io.stdout.write("\nTop sources:\n");
      for (const r of res.results.slice(0, 5)) {
        io.stdout.write(`  - ${r.title || r.url} (${r.url || r.id})\n`);
      }
    }
    return persistFailed ? 1 : 0;
  }

  if (sub === "diff") {
    const query = rest.join(" ").trim();
    if (flags.persist !== undefined) {
      if (String(flags.persist).trim().toLowerCase() !== "neon") {
        throw new Error(`Unsupported --persist target "${flags.persist}". Supported: neon.`);
      }
      requireNeonConfig(io.env);
    }
    const res = await exaDiff(
      query,
      {
        asOf: flags["as-of"],
        numResults: flags.num,
        type: flags.type,
        includeDomains: parseCsvList(flags.domains, "--domains"),
        excludeDomains: parseCsvList(flags["exclude-domains"], "--exclude-domains"),
      },
      ctx,
    );
    let persisted = null;
    if (flags.persist !== undefined) {
      try {
        const saved = await neonSaveSnapshot(
          { kind: "diff", query: res.query, asOf: res.asOf, summary: res.summary, payload: res },
          ctx,
        );
        persisted = { provider: "neon", id: saved.id };
      } catch (persistErr) {
        await captureSentryException(persistErr, { command: "exa diff", stage: "neon_persist" }, { env: io.env, fetchImpl: io.fetchImpl, release: `heyalgo-cli@${PKG_VERSION}` });
        persisted = { provider: "neon", error: persistErr instanceof Error ? persistErr.message : String(persistErr) };
      }
    }
    const persistFailed = Boolean(persisted?.error);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(persisted ? { ...res, persisted } : res, null, 2)}\n`);
      return persistFailed ? 1 : 0;
    }
    io.stdout.write(`\nExa Temporal Diff: "${res.query}" (live vs. ${res.asOf})\n`);
    const persistTag = persisted
      ? persisted.error
        ? ` · Neon persist FAILED (${persisted.error})`
        : ` · saved to Neon (#${persisted.id})`
      : "";
    io.stdout.write(
      `Summary: +${res.summary.addedCount} added · ~${res.summary.changedCount} changed · -${res.summary.removedCount} removed · =${res.summary.unchangedCount} unchanged${persistTag}\n\n`,
    );
    if (res.added.length) {
      io.stdout.write("Added since snapshot:\n");
      for (const item of res.added) {
        io.stdout.write(`  [+] ${item.title || item.url}\n      ${item.url}\n`);
        if (item.excerpt) io.stdout.write(`      ${item.excerpt}\n`);
      }
      io.stdout.write("\n");
    }
    if (res.changed.length) {
      io.stdout.write("Changed since snapshot:\n");
      for (const item of res.changed) {
        io.stdout.write(`  [~] ${item.afterTitle || item.url}\n      ${item.url}\n`);
        if ((item.beforeTitle || item.afterTitle) && item.beforeTitle !== item.afterTitle) {
          io.stdout.write(
            `      Title:  "${item.beforeTitle || "(untitled)"}" -> "${item.afterTitle || "(untitled)"}"\n`,
          );
        }
        if (item.beforeExcerpt) io.stdout.write(`      Before: ${item.beforeExcerpt}\n`);
        if (item.afterExcerpt) io.stdout.write(`      After:  ${item.afterExcerpt}\n`);
      }
      io.stdout.write("\n");
    }
    if (res.removed.length) {
      io.stdout.write("Removed from top results since snapshot:\n");
      for (const item of res.removed) {
        io.stdout.write(`  [-] ${item.title || item.url} (${item.url})\n`);
      }
    }
    return persistFailed ? 1 : 0;
  }

  if (sub === "eval") {
    if (rest.length > 1) {
      throw new Error("Usage: heyalgo exa eval [suite.json] [--json] (at most one suite path).");
    }
    const hasExplicitPath = rest.length === 1;
    const suitePath = hasExplicitPath ? rest[0] : null;
    if (hasExplicitPath && (typeof suitePath !== "string" || !suitePath.trim())) {
      throw new Error("Eval suite path cannot be empty.");
    }
    let suite;
    try {
      const raw = hasExplicitPath
        ? readFileSync(suitePath.trim(), "utf8")
        : readFileSync(DEFAULT_EVAL_SUITE_URL, "utf8");
      suite = JSON.parse(raw);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ENOENT") {
        throw new Error(`Eval suite file not found: "${suitePath ?? fileURLToPath(DEFAULT_EVAL_SUITE_URL)}".`);
      }
      throw new Error(`Could not load eval suite: ${err instanceof Error ? err.message : String(err)}`);
    }
    const judgeMode = flags.judge !== undefined ? String(flags.judge).trim().toLowerCase() : null;
    if (flags.judge !== undefined && judgeMode !== "openai" && judgeMode !== "neon") {
      throw new Error(`Unsupported --judge "${flags.judge}". Use "openai" or "neon".`);
    }
    if (!judgeMode && (flags.model !== undefined || flags.gateway !== undefined || flags.api !== undefined)) {
      throw new Error("Flags --model, --gateway, and --api require --judge <openai|neon> on `heyalgo exa eval`.");
    }
    const resolvedGateway = flags.gateway || (judgeMode === "neon" ? "neon" : "openai");
    let resolvedApi = null;
    if (judgeMode) {
      resolvedApi = resolveAiApiMode(flags.api, resolvedGateway, io.env);
      resolveAiProviderConfig(resolvedGateway, io.env);
    }
    const markdownPath = flags.markdown !== undefined ? String(flags.markdown).trim() : null;
    const htmlPath = flags.html !== undefined ? String(flags.html).trim() : null;
    if (flags.markdown !== undefined && (!markdownPath || markdownPath.includes("\0"))) {
      throw new Error("Invalid --markdown path: must be a non-empty file path.");
    }
    if (flags.html !== undefined && (!htmlPath || htmlPath.includes("\0"))) {
      throw new Error("Invalid --html path: must be a non-empty file path.");
    }
    if (flags.persist !== undefined) {
      if (String(flags.persist).trim().toLowerCase() !== "neon") {
        throw new Error(`Unsupported --persist target "${flags.persist}". Supported: neon.`);
      }
      requireNeonConfig(io.env);
    }
    const evalCtx = judgeMode
      ? {
          ...ctx,
          judgeCase: (info) =>
            judgeEvalCase(
              {
                ...info,
                model: flags.model || DEFAULT_OPENAI_MODEL,
                gateway: resolvedGateway,
                api: resolvedApi,
              },
              ctx,
            ),
        }
      : ctx;
    const report = await runExaEval(suite, evalCtx);
    if (judgeMode) {
      const scores = report.cases.map((c) => c.judge?.overall).filter((n) => typeof n === "number");
      const avgScore = scores.length
        ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1))
        : null;
      report.judge = {
        provider: resolvedGateway,
        api: resolvedApi,
        model: flags.model || DEFAULT_OPENAI_MODEL,
        avgScore,
      };
    }
    if (flags.persist !== undefined) {
      try {
        const saved = await neonSaveEvalRun(report, ctx);
        report.persisted = { provider: "neon", id: saved.id };
      } catch (persistErr) {
        await captureSentryException(persistErr, { command: "exa eval", stage: "neon_persist" }, { env: io.env, fetchImpl: io.fetchImpl, release: `heyalgo-cli@${PKG_VERSION}`, timeoutMs: 2000 });
        report.persisted = {
          provider: "neon",
          error: persistErr instanceof Error ? persistErr.message : String(persistErr),
        };
      }
    }
    if (markdownPath || htmlPath) {
      const generatedAt = new Date().toISOString();
      report.reports = {};
      if (markdownPath) {
        report.reports.markdown = writeReportFile(markdownPath, renderEvalMarkdown(report, { generatedAt }));
      }
      if (htmlPath) {
        report.reports.html = writeReportFile(htmlPath, renderEvalHtml(report, { generatedAt }));
      }
    }
    const evalExitCode = report.failed === 0 && !report.persisted?.error ? 0 : 1;
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return evalExitCode;
    }
    io.stdout.write(`\n${report.suite}\n`);
    const costText = report.totalCostDollars !== null ? ` · $${report.totalCostDollars}` : "";
    const judgeText = report.judge
      ? report.judge.avgScore != null
        ? ` · LLM Judge ${report.judge.avgScore}/100 (${report.judge.model} via ${report.judge.api})`
        : ` · LLM Judge unavailable (${report.judge.model})`
      : "";
    const persistText = report.persisted
      ? report.persisted.error
        ? ` · Neon persist FAILED (${report.persisted.error})`
        : ` · saved to Neon (#${report.persisted.id})`
      : "";
    io.stdout.write(
      `Pass: ${report.passed}/${report.totalCases} (${Math.round(report.passRate * 100)}%) · p50 ${report.p50LatencyMs}ms · p95 ${report.p95LatencyMs}ms${costText}${judgeText}${persistText}\n\n`,
    );
    for (const c of report.cases) {
      const badge = c.passed ? "PASS" : "FAIL";
      const resultWord = c.resultCount === 1 ? "result" : "results";
      const jSuffix = c.judge
        ? typeof c.judge.overall === "number" && Number.isFinite(c.judge.overall)
          ? ` · judge ${c.judge.overall}/100`
          : " · judge unavailable"
        : "";
      io.stdout.write(
        `  [${badge}] ${c.id.padEnd(28)} (${c.mode}, ${c.resultCount} ${resultWord}, ${c.latencyMs}ms${jSuffix})\n`,
      );
      if (c.judge?.error) {
        io.stdout.write(`         judge error: ${c.judge.error}\n`);
      } else if (c.judge?.rationale) {
        io.stdout.write(`         judge: ${c.judge.rationale}\n`);
      }
      for (const fail of c.failures) {
        io.stdout.write(`         - ${fail}\n`);
      }
    }
    if (report.reports?.markdown) {
      io.stdout.write(`\nMarkdown scorecard written to: ${report.reports.markdown}\n`);
    }
    if (report.reports?.html) {
      io.stdout.write(`HTML scorecard written to: ${report.reports.html}\n`);
    }
    return evalExitCode;
  }

  if (sub === "mcp-install") {
    if (rest.length) {
      throw new Error(
        `Unexpected argument(s) for \`heyalgo exa mcp-install\`: ${rest.join(" ")}. Use --with-key or --with-key=false.`,
      );
    }
    let tools;
    if (flags.tools !== undefined) {
      tools = String(flags.tools).trim().toLowerCase() === "all"
        ? []
        : parseCsvList(flags.tools, "--tools");
    }
    const apiKey = flags["with-key"] === true ? resolveExaApiKey(io.env) : null;
    const result = autoConfigureExaMcpClients({
      tools,
      apiKey,
      home: io.home,
      exec: io.exec,
    });
    const hasError = result.clients.some((item) => item.status === "error");
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return hasError ? 1 : 0;
    }
    io.stdout.write(`\nExa MCP endpoint: ${result.endpoint}\n`);
    for (const item of result.clients) {
      if (item.status === "configured") {
        const suffix = item.note ? ` (${item.note})` : "";
        io.stdout.write(`  ✓ Configured Exa MCP for ${item.client}${suffix}\n`);
      } else if (item.status === "error") {
        io.stdout.write(`  ! ${item.client}: ${item.reason}\n`);
      } else {
        const reason = item.note || "not detected";
        io.stdout.write(`  - Skipped ${item.client} (${reason})\n`);
      }
    }
    return hasError ? 1 : 0;
  }

  throw new Error(`Unhandled exa subcommand: "${sub}".`);
}

function printSignalHelp(out = process.stdout) {
  out.write(`heyalgo signal — OpenAI & Neon AI Gateway buying-signal synthesis grounded in Exa search

Requires EXA_API_KEY plus OPENAI_API_KEY (or NEON_AI_GATEWAY_URL + NEON_AI_GATEWAY_KEY with --gateway neon).

Usage:
  heyalgo signal analyze <query> [options]

Options:
  -n, --num <1-100>            Exa evidence results (default: 5)
  --type <mode>                Exa search mode (default: auto)
  --as-of <YYYY-MM-DD>         Pin evidence search to an Exa Snapshot date
  --domains <a.com,b.com>      Restrict evidence domains
  --exclude-domains <x.com>    Exclude domains
  --model <name>               Model ID (default: ${DEFAULT_OPENAI_MODEL})
  --gateway <openai|neon>      Inference provider (default: openai; "neon" uses Neon AI Gateway)
  --api <responses|chat>       OpenAI API mode (default: responses for openai, chat for neon)
  --cache                      Cache Exa search evidence in Upstash Redis (requires UPSTASH_REDIS_REST_*)
  --cache-ttl <seconds>        Upstash Redis TTL in seconds (default: ${DEFAULT_CACHE_TTL_SECONDS})
  --persist neon               Persist synthesized signal snapshot to Neon Postgres (requires NEON_DATABASE_URL)
  --json                       Machine-readable JSON output
`);
}

async function cmdSignal(positional, flags, io) {
  const [sub, ...rest] = positional;
  if (!sub || sub === "help" || flags.help || flags.h) {
    printSignalHelp(io.stdout);
    return 0;
  }
  if (!Object.hasOwn(SIGNAL_SUBCOMMAND_FLAGS, sub)) {
    throw new Error(`Unknown signal subcommand: "${sub}". Valid: analyze. Run \`heyalgo signal --help\`.`);
  }
  assertAllowedFlags(flags, SIGNAL_SUBCOMMAND_FLAGS[sub], `heyalgo signal ${sub}`);

  const query = rest.join(" ").trim();
  if (!query) {
    throw new Error("Usage: heyalgo signal analyze <query> [--model gpt-4.1-mini] [--gateway openai|neon] [--json]");
  }
  const gateway = flags.gateway || "openai";
  // Validate API mode, provider, cache, and Neon persistence up front before spending Exa credits.
  const resolvedApi = resolveAiApiMode(flags.api, gateway, io.env);
  resolveAiProviderConfig(gateway, io.env);
  if (flags.cache === true) {
    requireUpstashRedisConfig(io.env);
    parseCacheTtl(flags["cache-ttl"], DEFAULT_CACHE_TTL_SECONDS);
  }
  if (flags.persist !== undefined) {
    if (String(flags.persist).trim().toLowerCase() !== "neon") {
      throw new Error(`Unsupported --persist target "${flags.persist}". Supported: neon.`);
    }
    requireNeonConfig(io.env);
  }

  const ctx = { env: io.env, fetchImpl: io.fetchImpl, todayUtc: io.todayUtc };
  const searchOpts = {
    numResults: flags.num ?? 5,
    type: flags.type,
    snapshotAsOf: flags["as-of"],
    includeDomains: parseCsvList(flags.domains, "--domains"),
    excludeDomains: parseCsvList(flags["exclude-domains"], "--exclude-domains"),
  };

  let searchRes;
  let cacheMeta = null;
  if (flags.cache === true) {
    const ttlSeconds = parseCacheTtl(flags["cache-ttl"], DEFAULT_CACHE_TTL_SECONDS);
    const cached = await withUpstashCache(
      {
        namespace: "signal:evidence",
        payload: { query, ...searchOpts },
        ttlSeconds,
        compute: () => exaSearch(query, searchOpts, ctx),
        validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.results)),
      },
      ctx,
    );
    searchRes = cached.value;
    cacheMeta = {
      provider: "upstash",
      hit: cached.hit,
      key: cached.key,
      ttlSeconds,
      ...(cached.cacheError ? { error: cached.cacheError } : {}),
    };
  } else {
    searchRes = await exaSearch(query, searchOpts, ctx);
  }

  const analysis = await analyzeSignals(
    {
      query,
      asOf: flags["as-of"] || null,
      evidence: searchRes.results || [],
      model: flags.model || DEFAULT_OPENAI_MODEL,
      gateway,
      api: resolvedApi,
    },
    ctx,
  );

  let persisted = null;
  if (flags.persist !== undefined) {
    try {
      const saved = await neonSaveSnapshot(
        {
          kind: "signal_analysis",
          query: analysis.query,
          asOf: analysis.asOf,
          summary: { confidence: analysis.confidence, signalCount: analysis.signals.length },
          payload: analysis,
        },
        ctx,
      );
      persisted = { provider: "neon", id: saved.id };
    } catch (persistErr) {
      await captureSentryException(persistErr, { command: "signal analyze", stage: "neon_persist" }, { env: io.env, fetchImpl: io.fetchImpl, release: `heyalgo-cli@${PKG_VERSION}` });
      persisted = {
        provider: "neon",
        error: persistErr instanceof Error ? persistErr.message : String(persistErr),
      };
    }
  }

  const finalPayload = {
    ...analysis,
    ...(cacheMeta ? { cache: cacheMeta } : {}),
    ...(persisted ? { persisted } : {}),
  };
  const exitCode = persisted?.error ? 1 : 0;

  if (flags.json) {
    io.stdout.write(`${JSON.stringify(finalPayload, null, 2)}\n`);
    return exitCode;
  }

  io.stdout.write(`\nSignal Analysis (${analysis.provider}/${analysis.model} via ${analysis.api}, ${analysis.latencyMs}ms)\n`);
  io.stdout.write(`Summary: ${analysis.summary || "(none)"} (confidence ${Math.round(analysis.confidence * 100)}%)\n`);
  if (analysis.recommendedAction) {
    io.stdout.write(`Action:  ${analysis.recommendedAction}\n`);
  }
  if (cacheMeta) {
    io.stdout.write(
      cacheMeta.error
        ? `Cache:   Upstash FALLBACK (${cacheMeta.error})\n`
        : `Cache:   Upstash ${cacheMeta.hit ? "HIT" : "MISS"}\n`,
    );
  }
  if (persisted) {
    io.stdout.write(
      persisted.error
        ? `Neon:    Persist FAILED (${persisted.error})\n`
        : `Neon:    Saved snapshot #${persisted.id}\n`,
    );
  }
  if (analysis.signals.length) {
    io.stdout.write("\nSignals:\n");
    for (const s of analysis.signals) {
      io.stdout.write(`  - [${s.urgency.toUpperCase()} / ${s.category}] ${s.title}\n`);
      if (s.reason) io.stdout.write(`    ${s.reason}\n`);
      if (s.evidenceUrl) io.stdout.write(`    ${s.evidenceUrl}\n`);
    }
  }
  return exitCode;
}

function printCodexHelp(out = process.stdout) {
  out.write(`heyalgo codex — OpenAI Codex CLI diagnostics & repository scaffolding

Usage:
  heyalgo codex doctor [--json]
  heyalgo codex init [--with-workflow] [--force] [--json]

Subcommands:
  doctor           Inspect Codex CLI install, ~/.codex/config.toml MCP wiring, AGENTS.md, and env vars (no secrets)
  init             Scaffold AGENTS.md and .codex/eval-suite.json (non-destructive unless --force is passed)

Options:
  --with-workflow  Also scaffold .github/workflows/heyalgo-evals.yml (uses step-scoped secrets)
  --force          Overwrite existing scaffold files
  --json           Machine-readable JSON output
`);
}

async function cmdCodex(positional, flags, io) {
  const [sub] = positional;
  if (!sub || sub === "help" || flags.help || flags.h) {
    printCodexHelp(io.stdout);
    return 0;
  }
  if (!Object.hasOwn(CODEX_SUBCOMMAND_FLAGS, sub)) {
    throw new Error(`Unknown codex subcommand: "${sub}". Valid: doctor, init. Run \`heyalgo codex --help\`.`);
  }
  assertAllowedFlags(flags, CODEX_SUBCOMMAND_FLAGS[sub], `heyalgo codex ${sub}`);

  if (sub === "doctor") {
    const report = codexDoctor({
      env: io.env,
      cwd: io.cwd || process.cwd(),
      home: io.home,
      exec: io.exec,
    });
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    }
    io.stdout.write("\nOpenAI Codex & HeyAlgo Readiness\n\n");
    io.stdout.write(
      `  [${report.codexCli.installed ? "ok" : "missing"}] Codex CLI (${report.codexCli.version || "install with: npm i -g @openai/codex"})\n`,
    );
    io.stdout.write(
      `  [${report.codexConfig.exists ? "ok" : "missing"}] ~/.codex/config.toml (Exa MCP: ${report.codexConfig.hasExaMcp ? "yes" : "no"}, HeyAlgo MCP: ${report.codexConfig.hasHeyalgoMcp ? "yes" : "no"})\n`,
    );
    io.stdout.write(
      `  [${report.repository.hasAgentsMd ? "ok" : "missing"}] AGENTS.md in current directory\n`,
    );
    io.stdout.write(
      `  [${report.integrations.openai ? "ok" : "missing"}] OPENAI_API_KEY (Responses API Structured Outputs)\n`,
    );
    io.stdout.write(
      `  [${report.integrations.exa ? "ok" : "missing"}] EXA_API_KEY (Search / Snapshot / Decisions)\n`,
    );
    io.stdout.write(
      `  [${report.integrations.upstashRedis ? "ok" : "optional"}] Upstash Redis cache\n`,
    );
    io.stdout.write(
      `  [${report.integrations.neonPostgres ? "ok" : "optional"}] Neon Postgres persistence\n`,
    );
    io.stdout.write(
      `  [${report.integrations.neonAiGateway ? "ok" : "optional"}] Neon AI Gateway\n`,
    );
    return 0;
  }

  if (sub === "init") {
    const res = codexInit({
      cwd: io.cwd || process.cwd(),
      force: flags.force === true,
      includeWorkflow: flags["with-workflow"] === true,
    });
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write("Scaffolded OpenAI Codex + HeyAlgo starter files:\n");
    for (const f of res.files) {
      const note = f.reason ? ` (${f.reason})` : "";
      io.stdout.write(`  [${f.status}] ${f.path}${note}\n`);
    }
    return 0;
  }

  throw new Error(`Unhandled codex subcommand: "${sub}".`);
}

function printStarsHelp(out = process.stdout) {
  out.write(`heyalgo stars — Warm GitHub stargazer & community signal monitor (no emails queried or exported)

Recommended: set GITHUB_TOKEN (e.g. GITHUB_TOKEN=$(gh auth token)) for 1-call GraphQL
stargazer hydration (5,000 req/hr). GitHub restricts /stargazers to repository maintainers;
when unauthenticated (60 req/hr) or on third-party repos, --source auto switches to public
forks and recent issue/PR contributors. Runs 100% locally — zero data is sent to HeyAlgo.

Usage:
  heyalgo stars <owner/repo> [options]

Options:
  --source <mode>              auto | stargazers | forks | issues (default: auto)
  --limit <1-500>              Maximum recent profiles to inspect (default: 100)
  --since <window>             Lookback window: 1h..8760h, 1d..365d, or YYYY-MM-DD (UTC)
  --hydrate <0-50>             Max REST user profile lookups in REST/fallback modes (default: 25)
  --min-score <0-100>          Only include profiles scoring at or above this threshold (default: 0)
  --format <table|json|md>     Output format (default: table)
  --out <path>                 Write selected format output atomically to a local file
  --markdown <path>            Always write a Markdown scorecard to a local file
  --slack                      Post top-10 digest to SLACK_WEBHOOK_URL env var (hooks.slack.com only)
  --slack-dry-run              Print the Slack Block Kit JSON payload without posting
  --json                       Shorthand for --format json
  -h, --help                   Show this help message

Exit codes:
  0  Complete run
  2  Partial result (stopped cleanly at GitHub API rate-limit reserve or partial hydration failure)
  1  Validation or transport error
`);
}

async function cmdStars(positional, flags, io) {
  if (flags.help || flags.h || positional[0] === "help") {
    printStarsHelp(io.stdout);
    return 0;
  }
  if (positional.length === 0) {
    throw new Error('Missing required repository argument. Usage: heyalgo stars <owner/repo> [options] (run `heyalgo stars --help`).');
  }
  assertAllowedFlags(flags, STARS_FLAGS, "heyalgo stars");
  if (positional.length > 1) {
    throw new Error("Usage: heyalgo stars <owner/repo> [options] (expected a single repository argument).");
  }

  const rawFormat = flags.json ? "json" : String(flags.format ?? "table").trim().toLowerCase();
  if (rawFormat !== "table" && rawFormat !== "json" && rawFormat !== "md") {
    throw new Error(`Invalid --format "${flags.format}". Expected "table", "json", or "md".`);
  }
  const minScore = parseBoundedInt(flags["min-score"], 0, 0, 100, "--min-score");
  const outPath = flags.out !== undefined ? String(flags.out).trim() : null;
  const mdPath = flags.markdown !== undefined ? String(flags.markdown).trim() : null;
  if (flags.out !== undefined && (!outPath || outPath.includes("\0"))) {
    throw new Error("Invalid --out path: must be a non-empty file path.");
  }
  if (flags.markdown !== undefined && (!mdPath || mdPath.includes("\0"))) {
    throw new Error("Invalid --markdown path: must be a non-empty file path.");
  }
  if (flags.slack === true && flags["slack-dry-run"] === true) {
    throw new Error("Cannot combine --slack and --slack-dry-run.");
  }
  if (flags.slack === true) {
    // Validate SLACK_WEBHOOK_URL upfront before consuming GitHub API quota.
    validateSlackWebhook(io.env?.SLACK_WEBHOOK_URL);
  }

  const ctx = {
    env: io.env,
    fetchImpl: io.fetchImpl,
    nowMs: io.nowMs,
    sleepImpl: io.sleepImpl,
    maxRetryDelayMs: io.maxRetryDelayMs,
    rateLimitReserve: io.rateLimitReserve,
  };

  const fetchResult = await fetchStargazers(
    {
      repo: positional[0],
      source: flags.source,
      limit: flags.limit,
      since: flags.since,
      hydrate: flags.hydrate,
    },
    ctx,
  );

  const scored = sortScoredStargazers(
    fetchResult.profiles.map((p) => scoreStargazer(p, { nowMs: io.nowMs })),
  );

  const report = buildStarsReport({
    fetchResult,
    scoredStargazers: scored,
    minScore,
    generatedAt: io.generatedAt || new Date(io.nowMs ?? Date.now()).toISOString(),
  });

  const mdContent = (rawFormat === "md" || mdPath) ? renderStarsMarkdown(report) : null;
  let rendered;
  if (rawFormat === "json") {
    rendered = `${JSON.stringify(report, null, 2)}\n`;
  } else if (rawFormat === "md") {
    rendered = mdContent;
  } else {
    rendered = renderStarsTable(report);
  }

  if (outPath) {
    report.outputPath = writeReportFile(outPath, rendered);
  }
  if (mdPath) {
    report.markdownPath = writeReportFile(mdPath, mdContent);
  }

  let slackResult = null;
  if (flags["slack-dry-run"] === true) {
    const payload = buildSlackDigestPayload(report);
    slackResult = { dryRun: true, payload };
  } else if (flags.slack === true) {
    const payload = buildSlackDigestPayload(report);
    slackResult = await postSlackDigest(payload, ctx);
  }

  if (flags["slack-dry-run"] === true && rawFormat !== "json") {
    io.stdout.write(`${JSON.stringify(slackResult.payload, null, 2)}\n`);
  } else if (rawFormat === "json") {
    const finalJson = slackResult ? { ...report, slack: slackResult } : report;
    io.stdout.write(`${JSON.stringify(finalJson, null, 2)}\n`);
  } else {
    io.stdout.write(rendered);
    if (slackResult?.ok) {
      io.stdout.write("Posted top signal digest to Slack webhook.\n");
    }
  }

  return report.partial ? 2 : 0;
}

function printCacheHelp(out = process.stdout) {
  out.write(`heyalgo cache — Zero-dependency Upstash Redis & Upstash Vector REST commands

Requires UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (and UPSTASH_VECTOR_REST_* for vector commands).

Usage:
  heyalgo cache status [--json]
  heyalgo cache get <key> [--json]
  heyalgo cache set <key> <value> [--ttl 3600] [--json]
  heyalgo cache del <key> [--json]
  heyalgo cache vector-upsert --id <id> --data <text> [--metadata '{"company":"Acme"}'] [--json]
  heyalgo cache vector-query <query> [--top-k 5] [--json]
`);
}

async function cmdCache(positional, flags, io) {
  const [sub, ...rest] = positional;
  if (!sub || sub === "help" || flags.help || flags.h) {
    printCacheHelp(io.stdout);
    return 0;
  }
  if (!Object.hasOwn(CACHE_SUBCOMMAND_FLAGS, sub)) {
    throw new Error(`Unknown cache subcommand: "${sub}". Run \`heyalgo cache --help\`.`);
  }
  assertAllowedFlags(flags, CACHE_SUBCOMMAND_FLAGS[sub], `heyalgo cache ${sub}`);
  const ctx = { env: io.env, fetchImpl: io.fetchImpl };

  if (sub === "status") {
    const redis = await upstashPing(ctx);
    let vector = null;
    if (io.env?.UPSTASH_VECTOR_REST_URL && io.env?.UPSTASH_VECTOR_REST_TOKEN) {
      vector = await upstashVectorInfo(ctx);
    }
    const payload = { redis, vector };
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return redis.ok ? 0 : 1;
    }
    io.stdout.write(`Upstash Redis:  ${redis.ok ? "OK" : "FAIL"} (${redis.result}, ${redis.latencyMs}ms)\n`);
    if (vector) {
      io.stdout.write(`Upstash Vector: OK (${vector.latencyMs}ms)\n`);
    } else {
      io.stdout.write("Upstash Vector: not configured (optional)\n");
    }
    return redis.ok ? 0 : 1;
  }

  if (sub === "get") {
    const key = rest[0];
    const value = await upstashGet(key, ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify({ key, value }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(value === null ? "(nil)\n" : `${value}\n`);
    return 0;
  }

  if (sub === "set") {
    const [key, ...valParts] = rest;
    const value = valParts.join(" ");
    if (!key || !value) {
      throw new Error("Usage: heyalgo cache set <key> <value> [--ttl 3600]");
    }
    const ttl = parseCacheTtl(flags.ttl, DEFAULT_CACHE_TTL_SECONDS, "--ttl");
    const result = await upstashSet(key, value, ttl, ctx, "--ttl");
    if (flags.json) {
      io.stdout.write(`${JSON.stringify({ key, ttl, result }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`OK (${key}, ttl ${ttl}s)\n`);
    return 0;
  }

  if (sub === "del") {
    const key = rest[0];
    const deleted = await upstashDel(key, ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify({ key, deleted }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`Deleted: ${deleted}\n`);
    return 0;
  }

  if (sub === "vector-upsert") {
    let metadata = {};
    if (flags.metadata !== undefined) {
      try {
        metadata = JSON.parse(String(flags.metadata));
      } catch {
        throw new Error("Invalid --metadata JSON.");
      }
    }
    const res = await upstashVectorUpsert({ id: flags.id, data: flags.data, metadata }, ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`Upserted vector "${res.id}" (${res.result})\n`);
    return 0;
  }

  if (sub === "vector-query") {
    const queryText = rest.join(" ").trim();
    const res = await upstashVectorQuery(queryText, { topK: flags["top-k"] ?? 5 }, ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\nUpstash Vector matches (${res.matches.length}):\n`);
    for (const m of res.matches) {
      io.stdout.write(`  - ${m.id} (score ${typeof m.score === "number" ? m.score.toFixed(3) : "?"})\n`);
      if (m.data) io.stdout.write(`    ${String(m.data).slice(0, 200)}\n`);
    }
    return 0;
  }

  throw new Error(`Unhandled cache subcommand: "${sub}".`);
}

function printDbHelp(out = process.stdout) {
  out.write(`heyalgo db — Zero-dependency Neon Serverless Postgres HTTP SQL commands

Requires NEON_DATABASE_URL (https://neon.com).

Usage:
  heyalgo db init [--json]
  heyalgo db history [--table snapshots|evals|decisions] [--limit 10] [--json]
`);
}

async function cmdDb(positional, flags, io) {
  const [sub] = positional;
  if (!sub || sub === "help" || flags.help || flags.h) {
    printDbHelp(io.stdout);
    return 0;
  }
  if (!Object.hasOwn(DB_SUBCOMMAND_FLAGS, sub)) {
    throw new Error(`Unknown db subcommand: "${sub}". Valid: init, history.`);
  }
  assertAllowedFlags(flags, DB_SUBCOMMAND_FLAGS[sub], `heyalgo db ${sub}`);
  const ctx = { env: io.env, fetchImpl: io.fetchImpl };

  if (sub === "init") {
    const res = await neonInitSchema(ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`Neon Postgres schema ready on ${res.host}/${res.database} (${res.latencyMs}ms)\n`);
    io.stdout.write(`Tables: ${res.tables.join(", ")}\n`);
    return 0;
  }

  if (sub === "history") {
    const res = await neonQueryHistory({ table: flags.table || "snapshots", limit: flags.limit ?? 10 }, ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\nNeon ${res.table} (${res.count} row(s)):\n`);
    for (const row of res.rows) {
      io.stdout.write(`  - #${row.id ?? "?"} ${row.query || row.suite || "(record)"} (${row.created_at || ""})\n`);
    }
    return 0;
  }

  throw new Error(`Unhandled db subcommand: "${sub}".`);
}

function printBenchHelp(out = process.stdout) {
  const providerList = BENCH_PROVIDER_ORDER.map(
    (id) => `  ${id.padEnd(11)} ${BENCH_PROVIDERS[id].envVar}`,
  ).join("\n");
  out.write(`heyalgo bench — Zero-dependency Multi-Provider AI Search API Benchmark

Compare Exa, Tavily, Brave Search, Serper, Firecrawl Search, and Perplexity Search
head-to-head on latency, domain hit rate, excerpt richness (normalized to 2,000 chars),
blind LLM-as-Judge relevance, and native agent capabilities (Snapshot & Decisions).

Usage:
  heyalgo bench [suite.json] [options]
  heyalgo bench --list [--providers a,b] [--json]
  heyalgo bench --dry-run [--providers a,b] [--judge openai] [--json]

Examples:
  # Inspect providers and the bundled 8-case suite with zero API keys
  heyalgo bench --list

  # Preview exact request counts and cost scope before calling paid APIs
  heyalgo bench --providers exa,serper --dry-run

  # Run head-to-head and write Markdown + dark-mode HTML scorecards
  heyalgo bench --providers exa,tavily --markdown bench.md --html bench.html

  # Add blind LLM-as-Judge relevance grading (requires OPENAI_API_KEY or NEON_AI_GATEWAY_*)
  heyalgo bench --providers exa,serper --judge openai --model ${DEFAULT_OPENAI_MODEL}

  # Run a custom benchmark suite JSON file
  heyalgo bench ./my-suite.json --json

Supported Providers & Environment Variables:
${providerList}

Options:
  --providers <a,b,c>          Comma-separated providers (default: auto-detect all configured keys)
  --list, --list-providers     Show supported providers, env status, and suite cases (zero keys needed)
  --dry-run                    Print exact search & judge request counts without calling any paid API
  --judge <openai|neon>        Enable blind 0-100 LLM-as-Judge grading (openai -> OPENAI_API_KEY;
                               neon -> NEON_AI_GATEWAY_URL + NEON_AI_GATEWAY_KEY)
  --model <name>               Model ID for LLM judge (default: ${DEFAULT_OPENAI_MODEL}; requires --judge)
  --gateway <openai|neon>      Override inference gateway used by --judge (defaults to --judge value)
  --api <responses|chat>       OpenAI wire API (default: responses for openai, chat for neon)
  --markdown <path>            Write a Markdown comparison scorecard
  --html <path>                Write a standalone dark-mode HTML comparison report
  --json                       Machine-readable JSON output

Fair Scoring & Exit Codes:
  - Core metrics (pass rate, domain hit, avg excerpt, p50/p95 latency, judge average) are computed
    strictly over identical core \`search\` cases, truncated to each case's \`numResults\`.
  - Native capability cases (\`snapshot\`, \`decide\`) are reported separately; providers without those
    native APIs are marked \`unsupported\` and are never penalized in core search metrics.
  - Exit 0: every selected provider executed >= 1 case and all assertions + judge calls succeeded.
  - Exit 1: validation/key error, assertion failure, judge failure, or 0 evaluated cases.

Custom Suite JSON Schema (omit [suite.json] to use bundled evals/search-benchmark.eval.json):
  {
    "name": "My Search Benchmark",
    "cases": [
      {
        "id": "docs-check",
        "mode": "search",
        "query": "Model Context Protocol Streamable HTTP transport",
        "numResults": 5,
        "minResults": 1,
        "expectedAnyDomain": ["modelcontextprotocol.io", "github.com"],
        "expectedKeywords": ["streamable"]
      }
    ]
  }
`);
}

async function cmdBench(positional, flags, io) {
  if (flags.help || flags.h || positional[0] === "help") {
    printBenchHelp(io.stdout);
    return 0;
  }
  assertAllowedFlags(flags, BENCH_FLAGS, "heyalgo bench");
  if (positional.length > 1) {
    throw new Error("Usage: heyalgo bench [suite.json] [options] (at most one suite path).");
  }

  const hasExplicitPath = positional.length === 1;
  const suitePath = hasExplicitPath ? positional[0] : null;
  if (hasExplicitPath && (typeof suitePath !== "string" || !suitePath.trim())) {
    throw new Error("Benchmark suite path cannot be empty.");
  }

  let raw;
  try {
    raw = hasExplicitPath
      ? readFileSync(suitePath.trim(), "utf8")
      : readFileSync(DEFAULT_BENCH_SUITE_URL, "utf8");
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      const listHint =
        suitePath && /^(?:list|providers)$/i.test(suitePath.trim())
          ? " Did you mean `heyalgo bench --list`?"
          : " Omit the path to run the bundled suite.";
      const safeDisplayPath = sanitizeBenchDisplayText(
        suitePath ?? fileURLToPath(DEFAULT_BENCH_SUITE_URL),
        io.env,
        160,
      );
      throw new Error(
        `Benchmark suite file not found: "${safeDisplayPath}".${listHint}`,
      );
    }
    const code = err && typeof err === "object" && typeof err.code === "string" ? ` (${err.code})` : "";
    throw new Error(`Could not read benchmark suite file${code}.`);
  }

  let suite;
  try {
    suite = JSON.parse(raw);
  } catch (err) {
    // Never echo raw JSON.parse error messages, which in Node 20+ may quote fragments of sensitive non-JSON files.
    const rawMsg = err instanceof Error ? err.message : "";
    const lineColMatch = /\bline\s+(\d+)\s+column\s+(\d+)\b/i.exec(rawMsg);
    const posMatch = /\bposition\s+(\d+)\b/i.exec(rawMsg);
    const loc = lineColMatch
      ? ` (line ${lineColMatch[1]}, column ${lineColMatch[2]})`
      : posMatch
        ? ` (position ${posMatch[1]})`
        : "";
    throw new Error(`Invalid benchmark suite JSON${loc}: expected valid JSON object with a "cases" array.`);
  }

  validateBenchSuite(suite, { env: io.env });
  const requestedProviders =
    flags.providers !== undefined ? parseCsvList(flags.providers, "--providers") : undefined;

  if (flags.list || flags["list-providers"]) {
    const filterIds = requestedProviders ? new Set(validateBenchProviderNames(requestedProviders, io.env)) : null;
    const providers = detectConfiguredBenchProviders(io.env).filter(
      (p) => !filterIds || filterIds.has(p.id),
    );
    const payload = {
      suite: sanitizeBenchDisplayText(suite.name || "AI Agent Search API Benchmark", io.env, 200),
      totalCases: suite.cases.length,
      providers: providers.map((p) => ({
        id: p.id,
        label: p.label,
        envVar: p.envVar,
        configured: p.configured,
        capabilities: p.capabilities,
      })),
      cases: suite.cases.map((c, idx) => ({
        id: sanitizeBenchDisplayText(
          typeof c.id === "string" && c.id.trim() ? c.id.trim() : `case-${idx + 1}`,
          io.env,
          120,
        ),
        category: sanitizeBenchDisplayText(c.category || (c.mode === undefined ? "search" : c.mode), io.env, 120),
        mode: c.mode === undefined ? "search" : c.mode,
        query: sanitizeValidatedQueryDisplay(c.query, io.env, 240),
      })),
    };
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\n${payload.suite} (${payload.totalCases} cases)\n\nSupported Search Providers:\n`);
    for (const p of payload.providers) {
      const caps = [
        p.capabilities.cleanHighlights ? "highlights" : "snippets",
        p.capabilities.snapshot ? "snapshot" : null,
        p.capabilities.decisions ? "decisions" : null,
        p.capabilities.hostedMcp ? "mcp" : null,
      ].filter(Boolean).join(", ");
      io.stdout.write(
        `  [${p.configured ? "ok" : "missing"}] ${p.id.padEnd(11)} ${p.label.padEnd(22)} (${p.envVar}) · ${caps}\n`,
      );
    }
    io.stdout.write("\nBenchmark Cases:\n");
    for (const c of payload.cases) {
      io.stdout.write(`  - ${c.id.padEnd(28)} [${c.mode}] ${c.query}\n`);
    }
    return 0;
  }

  const judgeMode = flags.judge !== undefined ? String(flags.judge).trim().toLowerCase() : null;
  if (flags.judge !== undefined && judgeMode !== "openai" && judgeMode !== "neon") {
    throw new Error(`Unsupported --judge "${sanitizeBenchDisplayText(flags.judge, io.env, 60)}". Use "openai" or "neon".`);
  }
  if (!judgeMode && (flags.model !== undefined || flags.gateway !== undefined || flags.api !== undefined)) {
    throw new Error("Flags --model, --gateway, and --api require --judge <openai|neon> on `heyalgo bench`.");
  }

  const resolvedGateway =
    flags.gateway !== undefined
      ? String(flags.gateway).trim().toLowerCase()
      : judgeMode === "neon"
        ? "neon"
        : "openai";
  let resolvedApi = null;
  let resolvedModel = DEFAULT_OPENAI_MODEL;
  if (judgeMode) {
    if (resolvedGateway !== "openai" && resolvedGateway !== "neon") {
      throw new Error(`Unsupported --gateway "${sanitizeBenchDisplayText(flags.gateway, io.env, 60)}". Use "openai" or "neon".`);
    }
    resolvedApi = resolveAiApiMode(flags.api, resolvedGateway, io.env);
    if (flags.model !== undefined) {
      resolvedModel = validateBenchModel(flags.model, io.env);
    }
  }

  if (flags["dry-run"]) {
    const plan = buildBenchPlan(
      suite,
      {
        providers: requestedProviders,
        judgeMode,
        gateway: judgeMode ? resolvedGateway : null,
        api: resolvedApi,
        model: resolvedModel,
      },
      io.env,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify({ dryRun: true, ...plan }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\nDry Run Plan: ${plan.suite} (${plan.totalCases} cases, zero API calls sent)\n\n`);
    for (const p of plan.providers) {
      const keyState = p.configured ? "key configured" : `missing ${p.envVar}`;
      io.stdout.write(
        `  ${p.label.padEnd(22)} ${p.totalSearchCalls} provider request(s) (${p.coreQueries} core, ${p.capabilityQueries} capability, ${p.unsupportedCases} unsupported)${judgeMode ? ` + ${p.estimatedJudgeCalls} judge request(s)` : ""} [${keyState}]\n`,
      );
    }
    if (plan.judge) {
      const judgeState = plan.judge.configured ? "key configured" : `missing ${plan.judge.envVar}`;
      io.stdout.write(
        `  ${"LLM Judge".padEnd(22)} ${plan.judge.gateway}/${plan.judge.model} via ${plan.judge.api} (${plan.totalJudgeCalls} request(s)) [${judgeState}]\n`,
      );
    }
    io.stdout.write(
      `\nTotal estimated requests: ${plan.totalSearchCalls} provider${judgeMode ? ` + ${plan.totalJudgeCalls} judge` : ""}\n`,
    );
    if (plan.ready) {
      io.stdout.write("Status: Ready to run.\n");
    } else {
      const reasons = [];
      if (plan.missingEnvVars.length > 0) {
        reasons.push(`missing ${plan.missingEnvVars.join(", ")}`);
      }
      if (plan.unsupportedProviders.length > 0) {
        reasons.push(`no supported cases for: ${plan.unsupportedProviders.join(", ")}`);
      }
      if (plan.invalidEndpoints.length > 0) {
        reasons.push(plan.invalidEndpoints.join("; "));
      }
      io.stdout.write(`Status: Not runnable yet (${reasons.join("; ")}).\n`);
    }
    return 0;
  }

  if (judgeMode) {
    validateSafeJudgeConfig(resolvedGateway, io.env, { requireKey: true });
  }
  const markdownPath = flags.markdown !== undefined ? String(flags.markdown).trim() : null;
  const htmlPath = flags.html !== undefined ? String(flags.html).trim() : null;
  if (flags.markdown !== undefined && (!markdownPath || markdownPath.includes("\0"))) {
    throw new Error("Invalid --markdown path: must be a non-empty file path.");
  }
  if (flags.html !== undefined && (!htmlPath || htmlPath.includes("\0"))) {
    throw new Error("Invalid --html path: must be a non-empty file path.");
  }
  if (markdownPath && htmlPath && resolve(markdownPath) === resolve(htmlPath)) {
    throw new Error("Invalid --html path: --markdown and --html cannot resolve to the same file.");
  }

  const ctx = {
    env: io.env,
    fetchImpl: io.fetchImpl,
    ...(judgeMode
      ? {
          judgeCase: (info) =>
            judgeEvalCase(
              {
                ...info,
                model: resolvedModel,
                gateway: resolvedGateway,
                api: resolvedApi,
              },
              { env: io.env, fetchImpl: io.fetchImpl },
            ),
        }
      : {}),
  };

  const report = await runSearchBenchmark(suite, { providers: requestedProviders }, ctx);
  report.repro = { customSuite: hasExplicitPath };
  if (judgeMode) {
    report.judge = {
      provider: resolvedGateway,
      api: resolvedApi,
      model: sanitizeBenchDisplayText(resolvedModel, io.env, 128),
    };
  }

  let reportWriteError = null;
  if (markdownPath || htmlPath) {
    const generatedAt = new Date().toISOString();
    report.reports = {};
    const writeErrors = [];
    if (markdownPath) {
      try {
        const writtenMd = writeReportFile(markdownPath, renderBenchMarkdown(report, { generatedAt }));
        report.reports.markdown = sanitizeBenchDisplayText(writtenMd, io.env, 240);
      } catch (writeErr) {
        const rawWriteErr = writeErr instanceof Error ? writeErr.message : String(writeErr);
        writeErrors.push(sanitizeBenchDisplayText(rawWriteErr, io.env, 240) || "Failed to write Markdown report.");
      }
    }
    if (htmlPath) {
      try {
        const writtenHtml = writeReportFile(htmlPath, renderBenchHtml(report, { generatedAt }));
        report.reports.html = sanitizeBenchDisplayText(writtenHtml, io.env, 240);
      } catch (writeErr) {
        const rawWriteErr = writeErr instanceof Error ? writeErr.message : String(writeErr);
        writeErrors.push(sanitizeBenchDisplayText(rawWriteErr, io.env, 240) || "Failed to write HTML report.");
      }
    }
    if (writeErrors.length > 0) {
      reportWriteError = writeErrors.join("; ");
      report.reportWriteError = reportWriteError;
    }
  }

  const exitCode = report.allPassed && !reportWriteError ? 0 : 1;
  if (flags.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return exitCode;
  }

  io.stdout.write(`\n${report.suite}\n`);
  io.stdout.write(
    `Cases: ${report.totalCases} total (${report.coreCaseCount} core search, ${report.capabilityCaseCount} agent capability)\n\n`,
  );
  for (const p of report.providers) {
    const corePart =
      p.coreTotal > 0 && p.corePassRate !== null
        ? `Core ${p.corePassed}/${p.coreTotal} (${Math.round(p.corePassRate * 100)}%)`
        : "Core n/a (0 cases)";
    const latPart =
      p.p50LatencyMs !== null ? `p50 ${p.p50LatencyMs}ms · p95 ${p.p95LatencyMs}ms` : "latency n/a";
    let judgePart = "";
    if (judgeMode) {
      const coreJudgeFailed = p.coreJudgeFailedCount ?? p.judgeFailedCount ?? 0;
      if (p.coreJudgeExpected > 0 && p.avgJudgeScore === null && coreJudgeFailed > 0) {
        judgePart = ` · core judge FAILED (0/${p.coreJudgeExpected})`;
      } else if (p.coreJudgeExpected === 0 && p.judgeFailedCount > 0) {
        const capGraded = p.judgeGradedCount ?? 0;
        const capStatus = capGraded > 0 ? "PARTIAL" : "FAILED";
        judgePart = ` · cap judge ${capStatus} (${capGraded}/${p.judgeExpectedCount})`;
      } else if (p.avgJudgeScore !== null) {
        const coreDenom = p.coreTotal > 0 ? p.coreTotal : p.coreJudgeExpected;
        const suffix =
          coreDenom > 0 && p.coreJudgeGraded !== coreDenom
            ? ` (${p.coreJudgeGraded}/${coreDenom}${coreJudgeFailed ? `, ${coreJudgeFailed} judge err` : ""})`
            : "";
        judgePart = ` · core judge ${p.avgJudgeScore}/100${suffix}`;
      }
      if ((p.capabilityJudgeFailedCount ?? 0) > 0 && p.coreJudgeExpected > 0) {
        judgePart += ` · cap judge err (${p.capabilityJudgeFailedCount})`;
      }
    }
    const capPart =
      p.capabilityEvaluated > 0
        ? ` · capabilities ${p.capabilityPassed}/${p.capabilityEvaluated}`
        : p.capabilityUnsupported > 0
          ? " · capabilities unsupported"
          : "";
    io.stdout.write(
      `  ${p.label.padEnd(22)} ${corePart} · ${latPart} · avg excerpt ${p.avgExcerptChars}ch${judgePart}${capPart}\n`,
    );
    if (p.evaluatedCases === 0) {
      io.stdout.write("    [FAIL] 0 evaluated cases (all cases unsupported by this provider)\n");
    }
    for (const c of p.cases) {
      if (c.status === "fail") {
        io.stdout.write(`    [FAIL] ${c.id}: ${c.failures.join("; ")}\n`);
      }
      if (c.judge?.error) {
        io.stdout.write(`    [JUDGE ERROR] ${c.id}: ${c.judge.error}\n`);
      }
    }
  }
  if (report.reports?.markdown) {
    io.stdout.write(`\nMarkdown benchmark written to: ${report.reports.markdown}\n`);
  }
  if (report.reports?.html) {
    io.stdout.write(`HTML benchmark written to: ${report.reports.html}\n`);
  }
  if (reportWriteError) {
    io.stderr.write(`Error writing benchmark report: ${reportWriteError}\n`);
  }
  return exitCode;
}

const DOCTOR_ENV_HINTS = {
  exa: "EXA_API_KEY",
  openai: "OPENAI_API_KEY",
  upstashRedis: "UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN",
  upstashVector: "UPSTASH_VECTOR_REST_URL + UPSTASH_VECTOR_REST_TOKEN",
  neonPostgres: "NEON_DATABASE_URL",
  neonAiGateway: "NEON_AI_GATEWAY_URL + NEON_AI_GATEWAY_KEY",
  sentry: "HEYALGO_SENTRY_DSN",
  serverTokenConfigured: "HEYALGO_SERVER_TOKEN",
};

async function cmdDoctor(flags, io) {
  if (flags.help || flags.h) {
    io.stdout.write("Usage: heyalgo doctor [--json]\nInspect Node runtime and configured OSS stack integrations (never prints secrets).\n");
    return 0;
  }
  assertAllowedFlags(flags, DOCTOR_FLAGS, "heyalgo doctor");
  const integrations = inspectIntegrationStatus(io.env);
  const report = {
    version: PKG_VERSION,
    node: process.version,
    dependencies: 0,
    integrations,
    envHints: DOCTOR_ENV_HINTS,
  };
  if (flags.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`\nHeyAlgo CLI v${report.version} (Node ${report.node}, 0 runtime dependencies)\n\n`);
  for (const [k, ok] of Object.entries(integrations)) {
    const hint = DOCTOR_ENV_HINTS[k] ? ` (${ok ? "configured" : `set ${DOCTOR_ENV_HINTS[k]}`})` : "";
    io.stdout.write(`  [${ok ? "ok" : "missing"}] ${k}${hint}\n`);
  }
  return 0;
}

async function cmdServe(flags, io) {
  if (flags.help || flags.h) {
    io.stdout.write(
      `heyalgo serve — Self-hosted Railway-ready Signal Worker HTTP server

Usage:
  heyalgo serve [--port 8080] [--host 0.0.0.0]

Routes:
  GET  /health         JSON health & configured integration booleans (public)
  GET  /               Interactive status dashboard HTML (public)
  POST /api/search     {"query","numResults?","type?","asOf?","includeDomains?","excludeDomains?","cache?","cacheTtl?"}
  POST /api/diff       {"query","asOf","numResults?","type?","persist?":"neon"}
  POST /api/analyze    {"query","numResults?","asOf?","model?","gateway?":"openai|neon","api?":"responses|chat","cache?","persist?":"neon"}

Authentication:
  POST /api/* fails closed (503) unless HEYALGO_SERVER_TOKEN is set.
  Pass header: Authorization: Bearer $HEYALGO_SERVER_TOKEN
  Set HEYALGO_HIDE_HEALTH_DETAILS=true to hide integration flags on unauthenticated GET /health and /.
`,
    );
    return 0;
  }
  assertAllowedFlags(flags, SERVE_FLAGS, "heyalgo serve");
  const rawPort = String(flags.port ?? io.env?.PORT ?? "8080").trim();
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid --port "${flags.port ?? io.env?.PORT ?? ""}". Expected integer 0..65535.`);
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port "${rawPort}". Expected integer 0..65535.`);
  }
  const host = String(flags.host ?? io.env?.HOST ?? "127.0.0.1").trim() || "127.0.0.1";
  const server = createSignalServer({ version: PKG_VERSION }, { env: io.env, fetchImpl: io.fetchImpl });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  io.stdout.write(`HeyAlgo Signal Worker v${PKG_VERSION} listening on http://${host}:${boundPort}\n`);
  if (typeof io.onServerReady === "function") {
    io.onServerReady(server, boundPort);
    return 0;
  }
  await new Promise((resolve) => {
    const shutdown = () => server.close(() => resolve());
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

export async function runCli(
  argv,
  io = { stdout: process.stdout, stderr: process.stderr, env: process.env },
) {
  let positional;
  let flags;
  try {
    ({ positional, flags } = parseFlags(argv));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const wantsJson = argv.some((a) => a === "--json" || a === "--json=true" || a === "--json=1");
    io.stderr.write(wantsJson ? `${JSON.stringify({ error: message })}\n` : `Error: ${message}\n`);
    return 1;
  }

  const [command, ...rest] = positional;

  if (flags.version || flags.v) {
    io.stdout.write(`${PKG_VERSION}\n`);
    return 0;
  }

  const SUBCOMMAND_HELP_OWNERS = new Set(["bench", "exa", "signal", "codex", "stars", "cache", "db", "doctor", "serve", "install"]);
  if (!command) {
    const unknownTopFlags = Object.keys(flags).filter(
      (k) => k !== "help" && k !== "h" && k !== "version" && k !== "v" && k !== "json",
    );
    if (unknownTopFlags.length > 0) {
      const msg = `Unknown top-level flag "--${unknownTopFlags[0]}". Run \`heyalgo --help\`.`;
      io.stderr.write(flags.json ? `${JSON.stringify({ error: msg })}\n` : `Error: ${msg}\n`);
      return 1;
    }
    if (flags.json) {
      io.stdout.write(
        `${JSON.stringify({
          name: "heyalgo",
          version: PKG_VERSION,
          commands: ["bench", "exa", "signal", "codex", "stars", "cache", "db", "doctor", "serve", "check", "play", "install", "login", "status", "upgrade", "tools", "call", "logout"],
        }, null, 2)}\n`,
      );
      return 0;
    }
    printHelp(io.stdout);
    return 0;
  }
  if (command === "help") {
    if (rest[0] === "bench") {
      printBenchHelp(io.stdout);
      return 0;
    }
    printHelp(io.stdout);
    return 0;
  }
  if (!SUBCOMMAND_HELP_OWNERS.has(command) && (flags.help || flags.h)) {
    printHelp(io.stdout);
    return 0;
  }

  try {
    if (command === "bench") return await cmdBench(rest, flags, io);
    if (command === "exa") return await cmdExa(rest, flags, io);
    if (command === "signal") return await cmdSignal(rest, flags, io);
    if (command === "codex") return await cmdCodex(rest, flags, io);
    if (command === "stars") return await cmdStars(rest, flags, io);
    if (command === "cache") return await cmdCache(rest, flags, io);
    if (command === "db") return await cmdDb(rest, flags, io);
    if (command === "doctor") return await cmdDoctor(flags, io);
    if (command === "serve") return await cmdServe(flags, io);
    if (command === "install") return cmdInstall(rest, flags, io);
    if (command === "login") return await cmdLogin(flags, io);
    if (command === "check") return await cmdCheck(rest, flags, io);
    if (command === "play") return await cmdPlay(rest, flags, io);
    if (command === "status") return await cmdStatus(flags, io);
    if (command === "upgrade") return await cmdUpgrade(flags, io);
    if (command === "tools") return await cmdTools(flags, io);
    if (command === "call") return await cmdCall(rest, flags, io);
    if (command === "logout") {
      clearConfig(io.env);
      io.stdout.write("Logged out.\n");
      return 0;
    }
    io.stderr.write(`Unknown command: ${command}\n\n`);
    printHelp(io.stderr);
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isRuntimeJsError = error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError;
    const isEnvConfigError = /^Invalid (?:OPENAI_BASE_URL|NEON_DATABASE_URL|NEON_AI_GATEWAY_URL|UPSTASH_|HEYALGO_SENTRY_DSN)\b/i.test(message);
    const isUserInputError =
      !isRuntimeJsError &&
      !isEnvConfigError &&
      /^(?:Usage:|Invalid --|Invalid boolean|Invalid date|Invalid benchmark suite JSON|Missing required|Missing value|Missing API key|Unknown (?:command|benchmark|exa|signal|codex|cache|db|or unsupported)|Unsupported --|Unexpected argument|Flags?\b|Eval suite|Benchmark suite|Could not read benchmark suite|Selected provider\(s\) \[[^\]]+\] cannot evaluate any case|Duplicate benchmark case|cases\[\d+\]|snapshotDaysAgo must be|No search provider|Provider "[^"]+" requested|Not signed in|Second argument|Refusing to write|Report output path)/i.test(
        message,
      );
    if (!isUserInputError) {
      await captureSentryException(
        error,
        { command },
        { env: io.env, fetchImpl: io.fetchImpl, release: `heyalgo-cli@${PKG_VERSION}`, timeoutMs: 2000 },
      );
    }
    io.stderr.write(flags.json ? `${JSON.stringify({ error: message })}\n` : `Error: ${message}\n`);
    return 1;
  }
}
