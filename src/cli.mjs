import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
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
  parseCsvList,
  resolveExaApiKey,
  runExaEval,
} from "./exa.mjs";

const DEFAULT_EVAL_SUITE_URL = new URL("../evals/exa-search-signals.eval.json", import.meta.url);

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
]);
const REPEATABLE_FLAGS = new Set(["question"]);

function assignFlag(flags, key, value) {
  if (REPEATABLE_FLAGS.has(key)) {
    if (!Array.isArray(flags[key])) flags[key] = [];
    flags[key].push(value);
    return;
  }
  flags[key] = value;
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
    if (arg === "-n" && argv[i + 1] && !argv[i + 1].startsWith("-")) {
      flags.num = argv[++i];
      continue;
    }
    if (arg === "-q" && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      assignFlag(flags, "question", argv[++i]);
      continue;
    }
    if (arg.startsWith("--")) {
      const raw = arg.slice(2);
      const eq = raw.indexOf("=");
      if (eq !== -1) {
        assignFlag(flags, raw.slice(0, eq), raw.slice(eq + 1));
        continue;
      }
      if (BOOLEAN_FLAGS.has(raw)) {
        flags[raw] = true;
        continue;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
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
  out.write(`heyalgo — Official HeyAlgo CLI, Exa AI Search Tools & MCP Installer

Usage:
  npx heyalgo exa <subcommand>       Native Exa Search, Contents, Snapshot, Decisions & Evals (BYOK, no login)
  npx heyalgo check <domain>         Audit any domain's MX/SPF/DMARC/DKIM free (no login)
  npx heyalgo play [slug]            Browse or inspect signal outbound playbooks (no login)
  npx heyalgo login                  Connect your HeyAlgo account & auto-install MCP
  npx heyalgo status [--json]        Check workspace credits, plan, and canLaunch status
  npx heyalgo upgrade [--tier id]    Open Stripe Checkout and wait until sending unlocks
  npx heyalgo tools [--json]         List all 150+ hosted HeyAlgo MCP tools
  npx heyalgo call <tool> [json]     Invoke any HeyAlgo MCP tool directly
  npx heyalgo logout                 Remove stored local credentials

Run \`npx heyalgo exa --help\` for all Exa AI web search, Snapshot, Decisions, diff, eval, and MCP commands.

Options:
  --json                 Machine-readable JSON output (ideal for AI agents)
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
  npx heyalgo exa search <query> [options]        Live AI web search with highlights, text, or summary
  npx heyalgo exa contents <url...> [options]     Extract clean page contents/highlights for URLs
  npx heyalgo exa snapshot <query> --as-of DATE   Search the web as it existed on YYYY-MM-DD (Exa Snapshot)
  npx heyalgo exa decide <query> [options]        Typed probability answers via Exa Decisions (default: B2B qualify)
  npx heyalgo exa diff <query> --as-of DATE       Compare live web vs. Exa Snapshot to surface buying/doc changes
  npx heyalgo exa eval [suite.json] [--json]      Run search, Decisions & Snapshot quality/latency eval suite
  npx heyalgo exa mcp-install [options]           Install Exa hosted MCP into Claude Code, Codex, and Cursor

Options:
  -n, --num <1-100>            Number of results (default: 5; decide: 8)
  --type <mode>                Search mode: auto, fast, deep, lite, neural (Snapshot: auto, lite)
  --category <name>            Exa category filter (e.g. company, news, research paper, people)
  --domains <a.com,b.com>      Restrict results to comma-separated domains
  --exclude-domains <x.com>    Exclude comma-separated domains
  --since <YYYY-MM-DD>         Start published date (live search only; cannot combine with --as-of)
  --until <YYYY-MM-DD>         End published date (live search only; cannot combine with --as-of)
  --as-of <YYYY-MM-DD>         Pin Search/Contents to an Exa Snapshot cutoff date (UTC)
  --highlights                 Return concise query-relevant highlights
  --text                       Return full extracted page text
  --summary                    Return page summaries
  --domain <domain>            Target company domain for \`exa decide\` B2B qualification
  --prompt <text>              Shared decisionPrompt for \`exa decide\`
  -q, --question <key:text>    Repeatable yes/no (noul) question for \`exa decide\`
  --decisions-file <path>      JSON file with custom Exa Decisions \`questions\` rubric
  --tools <a,b,c>              Comma-separated tools for \`exa mcp-install\`
  --with-key                   Include EXA_API_KEY header when configuring MCP clients
  --json                       Machine-readable JSON output
  -h, --help                   Show this help message
`);
}

async function cmdLogin(flags, io) {
  const origin = resolveOrigin(io.env);
  const clientName = typeof flags.client === "string" ? flags.client : "HeyAlgo CLI";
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
      throw new Error(poll.message || "Claim link expired. Run `npx heyalgo login` again.");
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
      io.stdout.write(`\nNext: run \`npx heyalgo status\` or open Claude Code and start finding buyers.\n`);
    }

    return 0;
  }

  throw new Error("Timed out waiting for approval. Run `npx heyalgo login` again.");
}

function requireAuth(env) {
  const cfg = readConfig(env);
  if (!cfg.accessToken) {
    throw new Error("Not signed in. Run `npx heyalgo login` first.");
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
  io.stdout.write(`Can launch: ${d.canLaunch ? "yes" : "no (run `npx heyalgo upgrade`)"}\n`);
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
    throw new Error("Usage: npx heyalgo call <toolName> ['{\"key\":\"value\"}']");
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
    throw new Error("Usage: npx heyalgo check <domain> [--json]");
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
    "Next: run `npx heyalgo login` to spin up pre-warmed sending domains or find 10 buyers free.\n",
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
    io.stdout.write("Run `npx heyalgo login` to execute this playbook inside Claude Code, Cursor, or Codex.\n");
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
  io.stdout.write("\nInspect any playbook: npx heyalgo play <slug>\n");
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

function writeSearchResultsText(out, res, heading) {
  out.write(`\n${heading}\n`);
  if (res.searchTime !== null) {
    const cost = res.costDollars?.total != null ? ` · $${res.costDollars.total}` : "";
    out.write(`Results: ${res.results.length} (${Math.round(res.searchTime)}ms${cost})\n\n`);
  } else {
    out.write(`Results: ${res.results.length}\n\n`);
  }

  for (let i = 0; i < res.results.length; i++) {
    const r = res.results[i];
    const dateTag = r.publishedDate ? ` (${String(r.publishedDate).slice(0, 10)})` : "";
    out.write(`${i + 1}. ${r.title || "(untitled)"}${dateTag}\n`);
    out.write(`   ${r.url || r.id}\n`);
    const excerpt = (r.highlights || []).join(" ... ") || r.summary || r.text || "";
    if (excerpt) {
      const compact = excerpt.replace(/\s+/g, " ").trim();
      out.write(`   ${compact.slice(0, 260)}${compact.length > 260 ? "…" : ""}\n`);
    }
    out.write("\n");
  }
}

async function cmdExa(positional, flags, io) {
  const [sub, ...rest] = positional;
  if (!sub || sub === "help" || flags.help || flags.h) {
    printExaHelp(io.stdout);
    return 0;
  }

  const ctx = {
    env: io.env,
    fetchImpl: io.fetchImpl,
  };

  if (sub === "search" || sub === "snapshot") {
    const query = rest.join(" ").trim();
    if (!query) {
      throw new Error(
        sub === "snapshot"
          ? "Usage: npx heyalgo exa snapshot <query> --as-of YYYY-MM-DD [--num 5] [--json]"
          : "Usage: npx heyalgo exa search <query> [--num 5] [--type auto] [--json]",
      );
    }
    const asOf = typeof flags["as-of"] === "string" ? flags["as-of"] : undefined;
    if (sub === "snapshot" && !asOf) {
      throw new Error("Missing required --as-of YYYY-MM-DD flag for `heyalgo exa snapshot`.");
    }
    const res = await exaSearch(
      query,
      {
        numResults: flags.num,
        type: typeof flags.type === "string" ? flags.type : undefined,
        category: typeof flags.category === "string" ? flags.category : undefined,
        includeDomains: parseCsvList(flags.domains),
        excludeDomains: parseCsvList(flags["exclude-domains"]),
        startPublishedDate: typeof flags.since === "string" ? flags.since : undefined,
        endPublishedDate: typeof flags.until === "string" ? flags.until : undefined,
        snapshotAsOf: asOf,
        highlights: flags.highlights ? true : undefined,
        text: Boolean(flags.text),
        summary: Boolean(flags.summary),
      },
      ctx,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    const label = res.snapshotAsOf
      ? `Exa Snapshot (${res.snapshotAsOf}): ${res.query}`
      : `Exa Search (${res.type}): ${res.query}`;
    writeSearchResultsText(io.stdout, res, label);
    return 0;
  }

  if (sub === "contents") {
    const res = await exaContents(
      rest,
      {
        snapshotAsOf: typeof flags["as-of"] === "string" ? flags["as-of"] : undefined,
        highlights: Boolean(flags.highlights),
        summary: Boolean(flags.summary),
        text: flags.text ? true : undefined,
      },
      ctx,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    const heading = res.snapshotAsOf
      ? `Exa Contents Snapshot (${res.snapshotAsOf})`
      : "Exa Contents";
    writeSearchResultsText(io.stdout, res, heading);
    const failedStatuses = res.statuses.filter((s) => s.status !== "success");
    if (failedStatuses.length) {
      io.stdout.write("Unavailable URLs:\n");
      for (const s of failedStatuses) {
        io.stdout.write(`  - ${s.id}: ${s.error?.tag || s.status}\n`);
      }
    }
    return 0;
  }

  if (sub === "decide") {
    const query = rest.join(" ").trim();
    if (!query) {
      throw new Error(
        'Usage: npx heyalgo exa decide <query> [--domain acme.com] [--question "key:question"] [--decisions-file rubric.json] [--json]',
      );
    }
    const res = await exaDecide(
      query,
      {
        numResults: flags.num,
        type: typeof flags.type === "string" ? flags.type : undefined,
        domain: typeof flags.domain === "string" ? flags.domain : undefined,
        decisionPrompt: typeof flags.prompt === "string" ? flags.prompt : undefined,
        questions: Array.isArray(flags.question) ? flags.question : undefined,
        decisionsFile: typeof flags["decisions-file"] === "string" ? flags["decisions-file"] : undefined,
        includeDomains: parseCsvList(flags.domains),
        excludeDomains: parseCsvList(flags["exclude-domains"]),
      },
      ctx,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\nExa Decisions: ${res.query}\n`);
    const cost = res.costDollars?.total != null ? ` · $${res.costDollars.total}` : "";
    io.stdout.write(`Sources: ${res.results.length}${cost}\n\n`);
    for (const [k, ans] of Object.entries(res.answers)) {
      io.stdout.write(`${formatDecisionAnswer(k, ans)}\n`);
    }
    if (res.results.length) {
      io.stdout.write("\nTop sources:\n");
      for (const r of res.results.slice(0, 5)) {
        io.stdout.write(`  - ${r.title || r.url} (${r.url || r.id})\n`);
      }
    }
    return 0;
  }

  if (sub === "diff") {
    const query = rest.join(" ").trim();
    const res = await exaDiff(
      query,
      {
        asOf: typeof flags["as-of"] === "string" ? flags["as-of"] : undefined,
        numResults: flags.num,
        type: typeof flags.type === "string" ? flags.type : undefined,
        includeDomains: parseCsvList(flags.domains),
        excludeDomains: parseCsvList(flags["exclude-domains"]),
      },
      ctx,
    );
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\nExa Temporal Diff: "${res.query}" (live vs. ${res.asOf})\n`);
    io.stdout.write(
      `Summary: +${res.summary.addedCount} new · ~${res.summary.changedCount} changed · -${res.summary.removedCount} dropped · =${res.summary.unchangedCount} unchanged\n\n`,
    );
    if (res.added.length) {
      io.stdout.write("New since snapshot:\n");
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
        if (item.beforeExcerpt) io.stdout.write(`      Before: ${item.beforeExcerpt}\n`);
        if (item.afterExcerpt) io.stdout.write(`      After:  ${item.afterExcerpt}\n`);
      }
      io.stdout.write("\n");
    }
    if (res.removed.length) {
      io.stdout.write("Dropped from top results since snapshot:\n");
      for (const item of res.removed) {
        io.stdout.write(`  [-] ${item.title || item.url} (${item.url})\n`);
      }
    }
    return 0;
  }

  if (sub === "eval") {
    const suitePath = rest[0];
    let suite;
    try {
      const raw = suitePath
        ? readFileSync(suitePath, "utf8")
        : readFileSync(DEFAULT_EVAL_SUITE_URL, "utf8");
      suite = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Could not load eval suite: ${err instanceof Error ? err.message : String(err)}`);
    }
    const report = await runExaEval(suite, ctx);
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return report.failed === 0 ? 0 : 1;
    }
    io.stdout.write(`\n${report.suite}\n`);
    const costText = report.totalCostDollars !== null ? ` · $${report.totalCostDollars}` : "";
    io.stdout.write(
      `Pass: ${report.passed}/${report.totalCases} (${Math.round(report.passRate * 100)}%) · p50 ${report.p50LatencyMs}ms · p95 ${report.p95LatencyMs}ms${costText}\n\n`,
    );
    for (const c of report.cases) {
      const badge = c.passed ? "PASS" : "FAIL";
      io.stdout.write(
        `  [${badge}] ${c.id.padEnd(28)} (${c.mode}, ${c.resultCount} results, ${c.latencyMs}ms)\n`,
      );
      for (const fail of c.failures) {
        io.stdout.write(`         - ${fail}\n`);
      }
    }
    return report.failed === 0 ? 0 : 1;
  }

  if (sub === "mcp-install") {
    const tools = typeof flags.tools === "string" ? parseCsvList(flags.tools) : undefined;
    const apiKey = flags["with-key"] ? resolveExaApiKey(io.env) : null;
    const result = autoConfigureExaMcpClients({
      tools,
      apiKey,
      home: io.home,
      exec: io.exec,
    });
    if (flags.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`\nExa MCP endpoint: ${result.endpoint}\n`);
    for (const item of result.clients) {
      if (item.status === "configured") {
        io.stdout.write(`  ✓ Configured Exa MCP for ${item.client}\n`);
      } else if (item.status === "error") {
        io.stdout.write(`  ! ${item.client}: ${item.reason}\n`);
      } else {
        io.stdout.write(`  - Skipped ${item.client} (not detected)\n`);
      }
    }
    return 0;
  }

  io.stderr.write(`Unknown exa subcommand: ${sub}\n\n`);
  printExaHelp(io.stderr);
  return 1;
}

export async function runCli(
  argv,
  io = { stdout: process.stdout, stderr: process.stderr, env: process.env },
) {
  const { positional, flags } = parseFlags(argv);
  const [command, ...rest] = positional;

  if (flags.version || flags.v) {
    io.stdout.write(`${PKG_VERSION}\n`);
    return 0;
  }

  if (!command || command === "help" || (!rest.length && command !== "exa" && (flags.help || flags.h))) {
    printHelp(io.stdout);
    return 0;
  }

  if (command !== "exa" && (flags.help || flags.h)) {
    printHelp(io.stdout);
    return 0;
  }

  try {
    if (command === "exa") return await cmdExa(rest, flags, io);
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
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
