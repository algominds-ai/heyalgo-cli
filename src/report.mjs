import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

function escapeMdCell(value) {
  return String(value ?? "")
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/([|`[\]<>!])/g, "\\$1")
    .trim();
}

function escapeMdInlineCode(value) {
  return String(value ?? "")
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/`/g, "'")
    .replace(/\|/g, "\\|")
    .trim();
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderEvalMarkdown(report, { generatedAt = new Date().toISOString() } = {}) {
  const passPct = Math.round((report?.passRate ?? 0) * 100);
  const costStr = report?.totalCostDollars != null ? `$${report.totalCostDollars}` : "n/a";
  const judgeStr = report?.judge
    ? report.judge.avgScore != null
      ? `${report.judge.avgScore}/100 (${report.judge.provider}/${report.judge.model}${report.judge.api ? ` via ${report.judge.api}` : ""})`
      : `unavailable (${report.judge.model})`
    : "disabled";

  const lines = [
    `# ${escapeMdCell(report?.suite || "HeyAlgo Eval Scorecard")}`,
    "",
    `Generated: \`${escapeMdInlineCode(generatedAt)}\``,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Pass Rate | **${report?.passed ?? 0}/${report?.totalCases ?? 0} (${passPct}%)** |`,
    `| Latency (p50 / p95) | \`${report?.p50LatencyMs ?? 0}ms\` / \`${report?.p95LatencyMs ?? 0}ms\` |`,
    `| Exa Cost | \`${escapeMdInlineCode(costStr)}\` |`,
    `| LLM Judge | ${escapeMdCell(judgeStr)} |`,
    "",
    "## Case Breakdown",
    "",
    "| Case | Mode | Status | Results | Latency | Judge | Notes |",
    "|---|---|---|---|---|---|---|",
  ];

  for (const c of Array.isArray(report?.cases) ? report.cases : []) {
    const status = c.passed ? "PASS" : "FAIL";
    const judgeCell = c.judge
      ? typeof c.judge.overall === "number" && Number.isFinite(c.judge.overall)
        ? `${c.judge.overall}/100 (R:${c.judge.relevance} F:${c.judge.freshness} A:${c.judge.actionability})`
        : "unavailable"
      : "-";
    const notesParts = [];
    if (c.judge?.rationale) notesParts.push(c.judge.rationale);
    if (c.judge?.error) notesParts.push(`Judge error: ${c.judge.error}`);
    if (Array.isArray(c.failures) && c.failures.length) notesParts.push(c.failures.join("; "));
    lines.push(
      `| \`${escapeMdInlineCode(c.id)}\` | \`${escapeMdInlineCode(c.mode)}\` | **${status}** | ${c.resultCount ?? 0} | ${c.latencyMs ?? 0}ms | ${escapeMdCell(judgeCell)} | ${escapeMdCell(notesParts.join(" · ") || "ok")} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function renderEvalHtml(report, { generatedAt = new Date().toISOString() } = {}) {
  const passPct = Math.round((report?.passRate ?? 0) * 100);
  const costStr = report?.totalCostDollars != null ? `$${report.totalCostDollars}` : "n/a";
  const judgeStr = report?.judge?.avgScore != null
    ? `${report.judge.avgScore}/100 (${report.judge.model})`
    : report?.judge
      ? "unavailable"
      : "disabled";

  const rows = (Array.isArray(report?.cases) ? report.cases : [])
    .map((c) => {
      const judgeText = c.judge
        ? typeof c.judge.overall === "number" && Number.isFinite(c.judge.overall)
          ? `${c.judge.overall}/100`
          : "unavailable"
        : "—";
      const notes = [
        c.judge?.rationale || "",
        c.judge?.error ? `Judge error: ${c.judge.error}` : "",
        ...(Array.isArray(c.failures) ? c.failures : []),
      ]
        .filter(Boolean)
        .join(" · ");
      return `<tr>
        <td><code>${escapeHtml(c.id)}</code></td>
        <td><code>${escapeHtml(c.mode)}</code></td>
        <td><span class="pill ${c.passed ? "ok" : "fail"}">${c.passed ? "PASS" : "FAIL"}</span></td>
        <td>${escapeHtml(c.resultCount ?? 0)}</td>
        <td>${escapeHtml(c.latencyMs ?? 0)}ms</td>
        <td>${escapeHtml(judgeText)}</td>
        <td>${escapeHtml(notes || "ok")}</td>
      </tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(report?.suite || "HeyAlgo Eval Scorecard")}</title>
  <style>
    :root { color-scheme: dark; --bg:#090c12; --card:#121722; --border:#232c3d; --text:#eef2ff; --muted:#94a3b8; }
    * { box-sizing: border-box; }
    body { margin:0; padding:32px 20px; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); }
    main { max-width: 960px; margin: 0 auto; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:20px 24px; margin-bottom:18px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-top:12px; }
    .metric { background:#0c1018; border:1px solid var(--border); border-radius:8px; padding:12px; }
    .metric .label { color:var(--muted); font-size:0.78rem; text-transform:uppercase; }
    .metric .val { font-size:1.25rem; font-weight:700; margin-top:4px; }
    table { width:100%; border-collapse:collapse; margin-top:8px; font-size:0.9rem; }
    th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); vertical-align:top; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .pill { display:inline-block; padding:2px 9px; border-radius:999px; font-size:0.75rem; font-weight:700; }
    .pill.ok { background:rgba(34,197,94,0.16); color:#86efac; border:1px solid rgba(34,197,94,0.4); }
    .pill.fail { background:rgba(239,68,68,0.16); color:#fca5a5; border:1px solid rgba(239,68,68,0.4); }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <h1 style="margin:0 0 6px;font-size:1.4rem">${escapeHtml(report?.suite || "HeyAlgo Eval Scorecard")}</h1>
      <div style="color:var(--muted);font-size:0.85rem">Generated ${escapeHtml(generatedAt)} · Zero-dependency report by <code>heyalgo-cli</code></div>
      <div class="grid">
        <div class="metric"><div class="label">Pass Rate</div><div class="val">${escapeHtml(`${report?.passed ?? 0}/${report?.totalCases ?? 0} (${passPct}%)`)}</div></div>
        <div class="metric"><div class="label">p50 / p95 Latency</div><div class="val">${escapeHtml(`${report?.p50LatencyMs ?? 0}ms / ${report?.p95LatencyMs ?? 0}ms`)}</div></div>
        <div class="metric"><div class="label">Exa Cost</div><div class="val">${escapeHtml(costStr)}</div></div>
        <div class="metric"><div class="label">LLM Judge</div><div class="val">${escapeHtml(judgeStr)}</div></div>
      </div>
    </div>
    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.05rem">Eval Cases</h2>
      <table>
        <thead><tr><th>Case</th><th>Mode</th><th>Status</th><th>Results</th><th>Latency</th><th>Judge</th><th>Notes</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </main>
</body>
</html>`;
}

const DARWIN_OS_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);

function isWithinAnchor(rel) {
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function assertNoSymlinkPath(absPath) {
  const checkLstat = (target, allowDarwinRoot = false) => {
    if (allowDarwinRoot && process.platform === "darwin" && DARWIN_OS_SYMLINKS.has(target)) {
      return;
    }
    let st;
    try {
      st = lstatSync(target);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ENOENT") return;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write report through symlink: ${absPath}`);
    }
  };

  // Prefer walking inside cwd, tmpdir, RUNNER_TEMP, or GITHUB_WORKSPACE so OS-level parent symlinks above those roots don't false-positive.
  const anchors = [resolve(process.cwd()), resolve(tmpdir())];
  if (process.env.RUNNER_TEMP?.trim()) {
    anchors.push(resolve(process.env.RUNNER_TEMP.trim()));
  }
  if (process.env.GITHUB_WORKSPACE?.trim()) {
    const ws = resolve(process.env.GITHUB_WORKSPACE.trim());
    anchors.push(ws);
    try {
      anchors.push(realpathSync(ws));
    } catch {
      // ignore if workspace doesn't exist yet
    }
  }
  for (const anchor of anchors) {
    const rel = relative(anchor, absPath);
    if (isWithinAnchor(rel)) {
      let cur = anchor;
      for (const seg of rel.split(sep).filter(Boolean)) {
        cur = join(cur, seg);
        checkLstat(cur, false);
      }
      return;
    }
  }

  // Outside cwd/tmpdir, walk every ancestor segment from filesystem root to target.
  const { root } = parse(absPath);
  const relFromRoot = relative(root, absPath);
  let cur = root;
  for (const seg of relFromRoot.split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    checkLstat(cur, true);
  }
}

export function writeReportFile(rawPath, content) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw new Error("Report output path must be a non-empty valid file path.");
  }
  const abs = resolve(rawPath.trim());
  assertNoSymlinkPath(abs);
  const parent = dirname(abs);
  mkdirSync(parent, { recursive: true });
  assertNoSymlinkPath(abs);
  const tmpFile = join(parent, `.heyalgo-report-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpFile, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
    renameSync(tmpFile, abs);
  } catch (err) {
    try {
      unlinkSync(tmpFile);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
  return abs;
}

function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") return null;
    throw err;
  }
}

export function writeWorkspaceReportFile(workspaceDir, rawPath, content) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error("report-path must be a non-empty workspace path.");
  }
  if (/[\r\n\0]/.test(rawPath)) {
    throw new Error("report-path must be a single-line path without CR, LF, or NUL bytes.");
  }
  const workspaceRoot = realpathSync(resolve(workspaceDir || process.cwd()));
  const absDest = resolve(workspaceRoot, rawPath.trim());
  const relDest = relative(workspaceRoot, absDest);
  if (!relDest || relDest === "." || relDest === ".." || relDest.startsWith(`..${sep}`) || isAbsolute(relDest)) {
    throw new Error("report-path must resolve inside GITHUB_WORKSPACE.");
  }
  // Check target directly via lstat (catches dangling symlinks too).
  const destStat = lstatOrNull(absDest);
  if (destStat?.isSymbolicLink()) {
    throw new Error("Refusing to overwrite symlink at report-path.");
  }
  // Walk upward to the deepest existing parent using lstat so dangling parent symlinks are caught too.
  let probe = dirname(absDest);
  while (true) {
    const st = lstatOrNull(probe);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error("report-path parent directory escapes GITHUB_WORKSPACE via symlink.");
      }
      break;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathSync(probe);
  const probeRel = relative(workspaceRoot, realProbe);
  if (probeRel === ".." || probeRel.startsWith(`..${sep}`) || isAbsolute(probeRel)) {
    throw new Error("report-path parent directory escapes GITHUB_WORKSPACE via symlink.");
  }
  writeReportFile(absDest, content);
  return { absPath: absDest, relPath: relDest };
}

export function renderBenchMarkdown(report, { generatedAt = new Date().toISOString() } = {}) {
  const providers = Array.isArray(report?.providers) ? report.providers : [];
  const hasJudge =
    providers.some(
      (p) =>
        (p.avgJudgeScore !== null && p.avgJudgeScore !== undefined) ||
        (p.judgeExpectedCount ?? 0) > 0 ||
        (p.judgeFailedCount ?? 0) > 0,
    ) || Boolean(report?.judge);
  const judgeLabel = report?.judge
    ? `${report.judge.provider}/${report.judge.model}${report.judge.api ? ` via ${report.judge.api}` : ""}`
    : null;
  const capChars = report?.excerptNormalizationCapChars ?? 2000;

  const lines = [
    `# ${escapeMdCell(report?.suite || "AI Agent Search API Benchmark")}`,
    "",
    `Generated: \`${escapeMdInlineCode(generatedAt)}\`${judgeLabel ? ` · LLM Judge: \`${escapeMdInlineCode(judgeLabel)}\`` : ""}`,
    "",
    `> **Methodology & Disclosure:** Zero-dependency reproducible run via \`heyalgo-cli\`. All head-to-head metrics (Core Search Pass, Domain Hit, Avg Excerpt, p50/p95 Latency, and Core LLM Judge) are aggregated strictly over identical core web search queries, truncated to each case's \`numResults\` and normalized to a shared ${capChars}-character excerpt cap per result; when enabled, the blind LLM Judge scores the top 5 returned URLs and first 240 characters per excerpt. Capability checks (date-pinned Snapshot \`as_of\` and typed Decisions) are reported separately so providers without those native APIs are marked \`unsupported\` rather than penalized. Algominds participates in Exa for Open Source (receiving free monthly Exa API credits); every number below is measured live and reproducible with your own BYOK keys.`,
    "",
    "## Head-to-Head Core Search Summary",
    "",
    hasJudge
      ? "| Provider | Core Search Pass | Domain Hit | Avg Excerpt | Core Latency (p50 / p95) | Core LLM Judge | Native Capabilities (Snapshot / Decisions) |"
      : "| Provider | Core Search Pass | Domain Hit | Avg Excerpt | Core Latency (p50 / p95) | Native Capabilities (Snapshot / Decisions) |",
    hasJudge
      ? "|---|---|---|---|---|---|---|"
      : "|---|---|---|---|---|---|",
  ];

  for (const p of providers) {
    const errNote = (p.coreErroredCount ?? 0) > 0 ? ` (${p.coreErroredCount} err)` : "";
    const coreStr =
      p.coreTotal > 0 && p.corePassRate !== null
        ? `**${p.corePassed}/${p.coreTotal} (${Math.round(p.corePassRate * 100)}%)**${errNote}`
        : "n/a (0 core cases)";
    const domainStr =
      p.domainHitRate !== null && p.domainHitRate !== undefined
        ? `${Math.round(p.domainHitRate * 100)}%`
        : "n/a";
    const excerptStr = p.coreTotal > 0 ? `${p.avgExcerptChars ?? 0} chars` : "n/a";
    const latStr =
      p.p50LatencyMs !== null && p.p50LatencyMs !== undefined
        ? `\`${p.p50LatencyMs}ms\` / \`${p.p95LatencyMs ?? p.p50LatencyMs}ms\``
        : "n/a";
    const capDetail =
      (p.capabilityEvaluated ?? 0) > 0
        ? ` (${p.capabilityPassed}/${p.capabilityEvaluated} passed)`
        : (p.capabilityUnsupported ?? 0) > 0
          ? " (unsupported)"
          : "";
    const capStr = `${p.capabilities?.snapshot ? "Snapshot: Yes" : "Snapshot: No"} · ${p.capabilities?.decisions ? "Decisions: Yes" : "Decisions: No"}${capDetail}`;
    if (hasJudge) {
      let judgeStr = "n/a";
      const coreJudgeFailed = p.coreJudgeFailedCount ?? p.judgeFailedCount ?? 0;
      if (coreJudgeFailed > 0 && (p.avgJudgeScore === null || p.avgJudgeScore === undefined)) {
        const denom = (p.coreJudgeExpected ?? 0) > 0 ? p.coreJudgeExpected : (p.judgeExpectedCount ?? 0);
        judgeStr = `**FAILED** (0/${denom})`;
      } else if ((p.coreJudgeExpected ?? 0) === 0 && (p.judgeFailedCount ?? 0) > 0) {
        const capGraded = p.judgeGradedCount ?? 0;
        const capStatus = capGraded > 0 ? "PARTIAL" : "FAILED";
        judgeStr = `**${capStatus}** (${capGraded}/${p.judgeExpectedCount ?? 0} cap)`;
      } else if (p.avgJudgeScore !== null && p.avgJudgeScore !== undefined) {
        const coreDenom = (p.coreTotal ?? 0) > 0 ? p.coreTotal : (p.coreJudgeExpected ?? 0);
        const subset =
          coreDenom > 0 && (p.coreJudgeGraded ?? 0) !== coreDenom
            ? ` (${p.coreJudgeGraded}/${coreDenom}${coreJudgeFailed ? `, ${coreJudgeFailed} judge err` : ""})`
            : "";
        judgeStr = `**${p.avgJudgeScore}/100**${subset}`;
      }
      lines.push(
        `| **${escapeMdCell(p.label)}** | ${coreStr} | ${domainStr} | ${excerptStr} | ${latStr} | ${judgeStr} | ${escapeMdCell(capStr)} |`,
      );
    } else {
      lines.push(
        `| **${escapeMdCell(p.label)}** | ${coreStr} | ${domainStr} | ${excerptStr} | ${latStr} | ${escapeMdCell(capStr)} |`,
      );
    }
  }

  lines.push(
    "",
    "## Agent Capabilities Matrix",
    "",
    "| Provider | Clean Highlights / Extracts | Date-Pinned Snapshot (`as_of`) | Typed Probabilistic Decisions | Hosted MCP Server |",
    "|---|---|---|---|---|",
  );
  for (const p of providers) {
    const cap = p.capabilities || {};
    lines.push(
      `| **${escapeMdCell(p.label)}** | ${cap.cleanHighlights ? "Yes" : "Snippet only"} | ${cap.snapshot ? "Yes (Native)" : "No"} | ${cap.decisions ? "Yes (Native)" : "No"} | ${cap.hostedMcp ? "Yes" : "No"} |`,
    );
  }

  if (providers.length > 0 && Array.isArray(providers[0].cases)) {
    lines.push("", "## Per-Case Breakdown", "");
    const headerCols = ["Case", "Mode", ...providers.map((p) => escapeMdCell(p.label))];
    lines.push(`| ${headerCols.join(" | ")} |`);
    lines.push(`|${headerCols.map(() => "---").join("|")}|`);

    for (let i = 0; i < providers[0].cases.length; i++) {
      const refCase = providers[0].cases[i];
      const cells = [`\`${escapeMdInlineCode(refCase.id)}\``, `\`${escapeMdInlineCode(refCase.mode)}\``];
      for (const p of providers) {
        const c = Array.isArray(p.cases) ? p.cases[i] : undefined;
        if (!c || c.status === "unsupported") {
          cells.push("unsupported");
        } else {
          const badge = c.passed ? "PASS" : "FAIL";
          const latBit = c.latencyMs !== null && c.latencyMs !== undefined ? `${c.latencyMs}ms` : "err";
          const judgeBit = c.judge?.error
            ? ", judge err"
            : c.judge && typeof c.judge.overall === "number" && Number.isFinite(c.judge.overall)
              ? `, ${c.judge.overall}/100`
              : "";
          cells.push(`**${badge}** (${latBit}, ${c.resultCount} res${judgeBit})`);
        }
      }
      lines.push(`| ${cells.join(" | ")} |`);
    }
  }

  const shellQuote = (value) => {
    const s = String(value ?? "").replace(/[\r\n\0]/g, "");
    return /^[a-zA-Z0-9._:/-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
  };
  const providerIds = providers.map((p) => p.provider || p.id).filter(Boolean);
  const envExports = [];
  for (const p of providers) {
    const pid = p.provider || p.id;
    if (p.envVar) {
      envExports.push(`export ${p.envVar}="your-${pid}-key"`);
    }
  }
  const judgeMeta = report?.judge;
  if (judgeMeta) {
    if (judgeMeta.provider === "neon") {
      envExports.push('export NEON_AI_GATEWAY_URL="https://your-neon-gateway"');
      envExports.push('export NEON_AI_GATEWAY_KEY="your-neon-gateway-key"');
    } else {
      envExports.push('export OPENAI_API_KEY="your-openai-key"');
    }
  }
  if (envExports.length === 0) {
    envExports.push('export EXA_API_KEY="your-exa-key"');
  }
  const cmdParts = ["npx --yes github:algominds-ai/heyalgo-cli bench"];
  if (report?.repro?.customSuite) {
    cmdParts.push("'./your-suite.json'");
  }
  if (providerIds.length > 0) {
    cmdParts.push(`--providers ${shellQuote(providerIds.join(","))}`);
  }
  if (judgeMeta) {
    const judgeFlag = judgeMeta.provider === "neon" ? "neon" : "openai";
    cmdParts.push(`--judge ${shellQuote(judgeFlag)}`);
    if (judgeMeta.api) {
      cmdParts.push(`--api ${shellQuote(judgeMeta.api)}`);
    }
    if (judgeMeta.model) {
      cmdParts.push(`--model ${shellQuote(judgeMeta.model)}`);
    }
  }
  cmdParts.push("--markdown evals/SEARCH-BENCHMARK.md");

  lines.push(
    "",
    "## Reproduce Locally",
    "",
    "```bash",
    ...(report?.repro?.customSuite ? ["# Replace './your-suite.json' with your custom benchmark suite file"] : []),
    ...envExports,
    cmdParts.join(" "),
    "```",
    "",
  );
  return lines.join("\n");
}

export function renderBenchHtml(report, { generatedAt = new Date().toISOString() } = {}) {
  const providers = Array.isArray(report?.providers) ? report.providers : [];
  const summaryRows = providers
    .map((p) => {
      const hasCore = (p.coreTotal ?? 0) > 0 && p.corePassRate !== null;
      const coreClass = !hasCore ? "muted" : p.corePassed === p.coreTotal ? "ok" : "fail";
      const errNote = (p.coreErroredCount ?? 0) > 0 ? ` · ${p.coreErroredCount} err` : "";
      const coreText = hasCore ? `${p.corePassed}/${p.coreTotal} (${Math.round(p.corePassRate * 100)}%)${errNote}` : "n/a";
      let judgeText = "n/a";
      const coreJudgeFailed = p.coreJudgeFailedCount ?? p.judgeFailedCount ?? 0;
      if (coreJudgeFailed > 0 && (p.avgJudgeScore === null || p.avgJudgeScore === undefined)) {
        const denom = (p.coreJudgeExpected ?? 0) > 0 ? p.coreJudgeExpected : (p.judgeExpectedCount ?? 0);
        judgeText = `FAILED (0/${denom})`;
      } else if ((p.coreJudgeExpected ?? 0) === 0 && (p.judgeFailedCount ?? 0) > 0) {
        const capGraded = p.judgeGradedCount ?? 0;
        const capStatus = capGraded > 0 ? "PARTIAL" : "FAILED";
        judgeText = `${capStatus} (${capGraded}/${p.judgeExpectedCount ?? 0} cap)`;
      } else if (p.avgJudgeScore !== null && p.avgJudgeScore !== undefined) {
        const coreDenom = (p.coreTotal ?? 0) > 0 ? p.coreTotal : (p.coreJudgeExpected ?? 0);
        const subset =
          coreDenom > 0 && (p.coreJudgeGraded ?? 0) !== coreDenom
            ? ` (${p.coreJudgeGraded}/${coreDenom}${coreJudgeFailed ? `, ${coreJudgeFailed} judge err` : ""})`
            : "";
        judgeText = `${p.avgJudgeScore}/100${subset}`;
      }
      const domainText =
        p.domainHitRate !== null && p.domainHitRate !== undefined ? `${Math.round(p.domainHitRate * 100)}%` : "n/a";
      const latText =
        p.p50LatencyMs !== null && p.p50LatencyMs !== undefined
          ? `${p.p50LatencyMs}ms / ${p.p95LatencyMs ?? p.p50LatencyMs}ms`
          : "n/a";
      const capLabels = [
        p.capabilities?.snapshot ? "Snapshot" : null,
        p.capabilities?.decisions ? "Decisions" : null,
      ].filter(Boolean);
      const capText =
        (p.capabilityEvaluated ?? 0) > 0
          ? `${p.capabilityPassed}/${p.capabilityEvaluated}${capLabels.length ? ` (${capLabels.join(" + ")})` : ""}`
          : (p.capabilityUnsupported ?? 0) > 0
            ? "unsupported"
            : "n/a";
      return `<tr>
        <td><strong>${escapeHtml(p.label)}</strong></td>
        <td><span class="pill ${coreClass}">${escapeHtml(coreText)}</span></td>
        <td>${escapeHtml(domainText)}</td>
        <td>${escapeHtml(hasCore ? `${p.avgExcerptChars ?? 0} chars` : "n/a")}</td>
        <td><code>${escapeHtml(latText)}</code></td>
        <td>${escapeHtml(judgeText)}</td>
        <td>${escapeHtml(capText)}</td>
      </tr>`;
    })
    .join("\n");

  const caseHeaderCols = providers.map((p) => `<th>${escapeHtml(p.label)}</th>`).join("");
  const caseRows =
    providers.length > 0 && Array.isArray(providers[0].cases)
      ? providers[0].cases
          .map((refCase, i) => {
            const cells = providers
              .map((p) => {
                const c = Array.isArray(p.cases) ? p.cases[i] : undefined;
                if (!c || c.status === "unsupported") {
                  return `<td><span class="pill muted">unsupported</span></td>`;
                }
                const latPart = c.latencyMs !== null && c.latencyMs !== undefined ? `${c.latencyMs}ms` : "err";
                const judgeBit = c.judge?.error
                  ? " · judge err"
                  : c.judge && typeof c.judge.overall === "number" && Number.isFinite(c.judge.overall)
                    ? ` · ${c.judge.overall}/100`
                    : "";
                return `<td><span class="pill ${c.passed ? "ok" : "fail"}">${c.passed ? "PASS" : "FAIL"}</span> <span class="sub">${escapeHtml(`${latPart} · ${c.resultCount} res${judgeBit}`)}</span></td>`;
              })
              .join("");
            return `<tr><td><code>${escapeHtml(refCase.id)}</code></td><td><code>${escapeHtml(refCase.mode)}</code></td>${cells}</tr>`;
          })
          .join("\n")
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(report?.suite || "AI Agent Search API Benchmark")}</title>
  <style>
    :root { color-scheme: dark; --bg:#090c12; --card:#121722; --border:#232c3d; --text:#eef2ff; --muted:#94a3b8; }
    * { box-sizing: border-box; }
    body { margin:0; padding:32px 20px; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); }
    main { max-width: 1080px; margin: 0 auto; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:20px 24px; margin-bottom:18px; overflow-x:auto; }
    table { width:100%; border-collapse:collapse; margin-top:8px; font-size:0.88rem; }
    th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); vertical-align:top; }
    code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
    .pill { display:inline-block; padding:2px 9px; border-radius:999px; font-size:0.74rem; font-weight:700; }
    .pill.ok { background:rgba(34,197,94,0.16); color:#86efac; border:1px solid rgba(34,197,94,0.4); }
    .pill.fail { background:rgba(239,68,68,0.16); color:#fca5a5; border:1px solid rgba(239,68,68,0.4); }
    .pill.muted { background:rgba(148,163,184,0.12); color:#cbd5e1; border:1px solid rgba(148,163,184,0.28); }
    .sub { color:var(--muted); font-size:0.8rem; }
  </style>
</head>
<body>
  <main>
    <div class="card">
      <h1 style="margin:0 0 6px;font-size:1.4rem">${escapeHtml(report?.suite || "AI Agent Search API Benchmark")}</h1>
      <div class="sub">Generated ${escapeHtml(generatedAt)} · Zero-dependency multi-provider benchmark by <code>heyalgo-cli</code> (core search metrics computed strictly over identical queries)</div>
      <table>
        <thead><tr><th>Provider</th><th>Core Search</th><th>Domain Hit</th><th>Avg Excerpt</th><th>Core p50 / p95</th><th>Core Judge</th><th>Capabilities</th></tr></thead>
        <tbody>${summaryRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.05rem">Per-Case Breakdown</h2>
      <table>
        <thead><tr><th>Case</th><th>Mode</th>${caseHeaderCols}</tr></thead>
        <tbody>${caseRows}</tbody>
      </table>
    </div>
  </main>
</body>
</html>`;
}
