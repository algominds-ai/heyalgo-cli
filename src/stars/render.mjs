import { cleanText, mdEscape } from "./sanitize.mjs";
import { SCORING_VERSION } from "./score.mjs";

export const STARS_SCHEMA_VERSION = 1;
export const HEYALGO_OSS_CLI_URL = "https://heyalgo.ai/open-source?utm_source=heyalgo-cli&utm_medium=cli&utm_campaign=stars";

export function buildStarsReport({
  fetchResult,
  scoredStargazers,
  minScore = 0,
  generatedAt = new Date().toISOString(),
}) {
  const filtered = scoredStargazers.filter((s) => s.score >= minScore);
  const hotCount = filtered.filter((s) => s.tier === "hot").length;
  const warmCount = filtered.filter((s) => s.tier === "warm").length;
  const coldCount = filtered.filter((s) => s.tier === "cold").length;

  return {
    schemaVersion: STARS_SCHEMA_VERSION,
    scoringVersion: SCORING_VERSION,
    generatedAt,
    repo: fetchResult.repo,
    mode: fetchResult.mode,
    totalStars: fetchResult.totalStars,
    since: fetchResult.since?.raw || null,
    minScore,
    partial: Boolean(fetchResult.partial),
    partialReason: fetchResult.partialReason || null,
    rateLimit: fetchResult.rateLimit || null,
    warnings: Array.isArray(fetchResult.warnings) ? fetchResult.warnings : [],
    summary: {
      fetched: fetchResult.profiles.length,
      matched: filtered.length,
      hotCount,
      warmCount,
      coldCount,
    },
    stargazers: filtered,
    nextSteps: {
      cliLogin: "npx heyalgo login",
      openSourceProgram: HEYALGO_OSS_CLI_URL,
    },
  };
}

export function renderStarsTable(report) {
  const lines = [];
  const sinceTag = report.since ? ` · since ${report.since}` : "";
  const minTag = report.minScore > 0 ? ` · min-score ${report.minScore}` : "";
  lines.push("");
  lines.push(`Stargazer Signal Monitor: ${cleanText(report.repo.fullName, 100)} (${report.mode}${sinceTag}${minTag})`);
  lines.push(
    `Fetched: ${report.summary.fetched} · Matched: ${report.summary.matched} (${report.summary.hotCount} hot, ${report.summary.warmCount} warm, ${report.summary.coldCount} cold)${report.partial ? " [PARTIAL]" : ""}`,
  );
  if (report.partial && report.partialReason) {
    lines.push(`Notice:  ${cleanText(report.partialReason, 220)}`);
  }
  for (const w of report.warnings || []) {
    lines.push(`Warning: ${cleanText(w, 220)}`);
  }
  lines.push("");

  if (!report.stargazers.length) {
    lines.push("No stargazers matched the current filters.");
  } else {
    for (const s of report.stargazers) {
      const badge = `[${s.tier.toUpperCase().padEnd(4)} ${String(s.score).padStart(3)}]`;
      const identity = s.name ? `@${s.login} (${s.name})` : `@${s.login}`;
      const meta = [s.company, s.websiteHost, s.starredAt ? s.starredAt.slice(0, 10) : ""].filter(Boolean).join(" · ");
      lines.push(`  ${badge} ${identity}${meta ? ` — ${meta}` : ""}`);
      if (s.bio) {
        lines.push(`             ${s.bio}`);
      }
      if (s.reasons?.length) {
        lines.push(`             Signals: ${s.reasons.join(", ")}`);
      }
    }
  }

  lines.push("");
  lines.push("Privacy note: public GitHub profile metadata only (no emails queried or exported).");
  lines.push(`Next: run \`npx heyalgo login\` or apply for $1,500 in free OSS GTM credits at ${HEYALGO_OSS_CLI_URL}`);
  lines.push("");
  return lines.join("\n");
}

export function renderStarsMarkdown(report) {
  const lines = [
    `# Stargazer Signal Report: ${mdEscape(report.repo.fullName, 100)}`,
    "",
    `Generated: \`${cleanText(report.generatedAt, 40)}\` · Mode: \`${report.mode}\` · Scoring: \`v${report.scoringVersion}\``,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Repository | \`${mdEscape(report.repo.fullName, 100)}\` |`,
    `| Fetched / Matched | **${report.summary.fetched} / ${report.summary.matched}** |`,
    `| Hot / Warm / Cold | **${report.summary.hotCount}** hot · ${report.summary.warmCount} warm · ${report.summary.coldCount} cold |`,
    `| Partial | ${report.partial ? `Yes (${mdEscape(report.partialReason || "rate limit", 140)})` : "No"} |`,
    "",
    "## Ranked Stargazers",
    "",
    "| Score | Tier | Handle | Company / Domain | Starred | Signals |",
    "|---|---|---|---|---|---|",
  ];

  if (!report.stargazers.length) {
    lines.push("| - | - | *(no matching stargazers)* | - | - | - |");
  } else {
    for (const s of report.stargazers) {
      const companyDomain = [s.company ? mdEscape(s.company, 60) : "", s.websiteHost ? `\`${cleanText(s.websiteHost, 60)}\`` : ""]
        .filter(Boolean)
        .join(" · ") || "-";
      const dateStr = s.starredAt ? cleanText(s.starredAt.slice(0, 10), 16) : "-";
      const signalsStr = mdEscape((s.reasons || []).join(", "), 140) || "-";
      lines.push(
        `| **${s.score}** | \`${s.tier}\` | \`${cleanText(s.login, 50)}\` | ${companyDomain} | ${dateStr} | ${signalsStr} |`,
      );
    }
  }

  lines.push("");
  lines.push(`> Warm community signal monitor by \`heyalgo-cli\` (no emails queried or exported). Run \`npx heyalgo login\` or apply for OSS maintainer credits at ${HEYALGO_OSS_CLI_URL}.`);
  lines.push("");
  return lines.join("\n");
}
