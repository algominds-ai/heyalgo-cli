import { cleanText, mdEscape } from "./sanitize.mjs";
import { SCORING_VERSION } from "./score.mjs";

export const STARS_SCHEMA_VERSION = 1;
export const HEYALGO_OSS_CLI_URL = "https://heyalgo.ai/open-source?utm_source=heyalgo-cli&utm_medium=cli&utm_campaign=stars";

export function describeReportSource(mode) {
  switch (mode) {
    case "rest-forks":
      return {
        isStargazerMode: false,
        sourceKind: "forks",
        displayMode: "public forks",
        monitorTitle: "GitHub Fork Signal Monitor",
        reportTitle: "GitHub Fork Signal Report",
        slackTitle: "GitHub Fork Signals",
        sectionHeading: "Ranked Fork Contributors",
        pluralLabel: "fork contributor(s)",
        emptyLabel: "fork contributors",
        dateColumn: "Forked (UTC)",
      };
    case "rest-issues":
      return {
        isStargazerMode: false,
        sourceKind: "issues",
        displayMode: "public issues/PRs",
        monitorTitle: "GitHub Issue/PR Signal Monitor",
        reportTitle: "GitHub Issue/PR Signal Report",
        slackTitle: "GitHub Issue/PR Signals",
        sectionHeading: "Ranked Issue/PR Contributors",
        pluralLabel: "issue/PR contributor(s)",
        emptyLabel: "issue/PR contributors",
        dateColumn: "Activity (UTC)",
      };
    case "rest-community":
      return {
        isStargazerMode: false,
        sourceKind: "community",
        displayMode: "forks & issues fallback",
        monitorTitle: "GitHub Community Signal Monitor",
        reportTitle: "GitHub Community Signal Report",
        slackTitle: "GitHub Community Signals",
        sectionHeading: "Ranked Community Contributors",
        pluralLabel: "community contributor(s)",
        emptyLabel: "community contributors",
        dateColumn: "Activity (UTC)",
      };
    default:
      return {
        isStargazerMode: true,
        sourceKind: "stargazers",
        displayMode: mode === "graphql" ? "GraphQL stargazers" : "REST stargazers",
        monitorTitle: "Stargazer Signal Monitor",
        reportTitle: "Stargazer Signal Report",
        slackTitle: "Stargazer Signals",
        sectionHeading: "Ranked Stargazers",
        pluralLabel: "stargazer(s)",
        emptyLabel: "stargazers",
        dateColumn: "Starred (UTC)",
      };
  }
}

function formatUtcReset(resetAt) {
  if (typeof resetAt !== "string" || !resetAt) return "";
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms)) return "";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function buildStarsReport({
  fetchResult,
  scoredStargazers,
  minScore = 0,
  generatedAt = new Date().toISOString(),
}) {
  const src = describeReportSource(fetchResult.mode);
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
    sourceKind: src.sourceKind,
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
    profiles: filtered,
    stargazers: filtered,
    nextSteps: {
      cliLogin: "npx --yes github:algominds-ai/heyalgo-cli login",
      openSourceProgram: HEYALGO_OSS_CLI_URL,
    },
  };
}

export function renderStarsTable(report) {
  const src = describeReportSource(report.mode);
  const lines = [];
  const sinceTag = report.since ? ` · since ${report.since}` : "";
  const minTag = report.minScore > 0 ? ` · min-score ${report.minScore}` : "";
  const resetStr = formatUtcReset(report.rateLimit?.resetAt);
  lines.push("");
  lines.push(`${src.monitorTitle}: ${cleanText(report.repo.fullName, 100)} (${src.displayMode}${sinceTag}${minTag})`);
  lines.push(
    `Fetched: ${report.summary.fetched} · Matched: ${report.summary.matched} (${report.summary.hotCount} hot, ${report.summary.warmCount} warm, ${report.summary.coldCount} cold)${report.partial ? " [PARTIAL]" : ""}`,
  );
  if (report.partial && report.partialReason) {
    const resetSuffix = resetStr ? ` (resets ${resetStr})` : "";
    lines.push(`Notice: ${cleanText(report.partialReason, 220)}${resetSuffix}`);
  }
  for (const w of report.warnings || []) {
    lines.push(`Warning: ${cleanText(w, 220)}`);
  }
  lines.push("");

  if (!report.stargazers.length) {
    if (report.partial && report.summary.fetched === 0) {
      const isRateLimit = /rate[- ]?limit/i.test(String(report.partialReason || ""));
      if (isRateLimit) {
        const resetNote = resetStr ? ` (resets ${resetStr})` : "";
        lines.push(
          `0 profiles fetched due to GitHub API rate limit${resetNote}. Set GITHUB_TOKEN (e.g. GITHUB_TOKEN=$(gh auth token)) for 5,000 req/hr access.`,
        );
      } else {
        lines.push(`0 profiles fetched due to an upstream GitHub API error (${cleanText(report.partialReason || "partial failure", 180)}).`);
      }
    } else {
      lines.push(`No ${src.emptyLabel} matched the current filters.`);
    }
  } else {
    for (const s of report.stargazers) {
      const badge = `[${s.tier.toUpperCase().padEnd(4)} ${String(s.score).padStart(3)}]`;
      const identity = s.name ? `@${s.login} (${s.name})` : `@${s.login}`;
      const activityTag = !src.isStargazerMode || (s.signalSource && s.signalSource !== "stargazer")
        ? `via ${cleanText(s.signalSource || "activity", 20)}`
        : "";
      const dateIso = s.activityAt || s.starredAt;
      const dateLabel = dateIso ? `${dateIso.slice(0, 10)} UTC` : "";
      const meta = [activityTag, s.company, s.websiteHost, dateLabel].filter(Boolean).join(" · ");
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
  lines.push(`Next: run \`npx --yes github:algominds-ai/heyalgo-cli login\` or learn about HeyAlgo for Open Source at ${HEYALGO_OSS_CLI_URL}`);
  lines.push("");
  return lines.join("\n");
}

export function renderStarsMarkdown(report) {
  const src = describeReportSource(report.mode);
  const resetStr = formatUtcReset(report.rateLimit?.resetAt);
  const partialDetail = report.partial
    ? `Yes (${mdEscape(report.partialReason || "rate limit", 140)}${resetStr ? `; resets ${resetStr}` : ""})`
    : "No";
  const lines = [
    `# ${src.reportTitle}: ${mdEscape(report.repo.fullName, 100)}`,
    "",
    `Generated: \`${cleanText(report.generatedAt, 40)}\` · Source: \`${src.displayMode}\` · Scoring: \`v${report.scoringVersion}\``,
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Repository | \`${mdEscape(report.repo.fullName, 100)}\` |`,
    `| Fetched / Matched | **${report.summary.fetched} / ${report.summary.matched}** |`,
    `| Hot / Warm / Cold | **${report.summary.hotCount}** hot · ${report.summary.warmCount} warm · ${report.summary.coldCount} cold |`,
    `| Partial | ${partialDetail} |`,
  ];

  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    lines.push("");
    for (const w of report.warnings) {
      lines.push(`> **Notice:** ${mdEscape(w, 240)}`);
    }
  }

  lines.push("");
  lines.push(`## ${src.sectionHeading}`);
  lines.push("");
  if (src.isStargazerMode) {
    lines.push(`| Score | Tier | Handle | Company / Domain | ${src.dateColumn} | Signals |`);
    lines.push("|---|---|---|---|---|---|");
  } else {
    lines.push(`| Score | Tier | Source | Handle | Company / Domain | ${src.dateColumn} | Signals |`);
    lines.push("|---|---|---|---|---|---|---|");
  }

  if (!report.stargazers.length) {
    const isRateLimit = /rate[- ]?limit/i.test(String(report.partialReason || ""));
    const emptyText = report.partial && report.summary.fetched === 0
      ? isRateLimit
        ? "*(0 fetched due to GitHub rate limit; set GITHUB_TOKEN)*"
        : "*(0 fetched due to upstream GitHub API failure)*"
      : `*(no matching ${src.emptyLabel})*`;
    lines.push(
      src.isStargazerMode
        ? `| - | - | ${emptyText} | - | - | - |`
        : `| - | - | - | ${emptyText} | - | - | - |`,
    );
  } else {
    for (const s of report.stargazers) {
      const companyDomain = [s.company ? mdEscape(s.company, 60) : "", s.websiteHost ? `\`${cleanText(s.websiteHost, 60)}\`` : ""]
        .filter(Boolean)
        .join(" · ") || "-";
      const dateIso = s.activityAt || s.starredAt;
      const dateStr = dateIso ? cleanText(dateIso.slice(0, 10), 16) : "-";
      const signalsStr = mdEscape((s.reasons || []).join(", "), 140) || "-";
      if (src.isStargazerMode) {
        lines.push(
          `| **${s.score}** | \`${s.tier}\` | \`${cleanText(s.login, 50)}\` | ${companyDomain} | ${dateStr} | ${signalsStr} |`,
        );
      } else {
        const sourceBadge = `\`${cleanText(s.signalSource || "activity", 20)}\``;
        lines.push(
          `| **${s.score}** | \`${s.tier}\` | ${sourceBadge} | \`${cleanText(s.login, 50)}\` | ${companyDomain} | ${dateStr} | ${signalsStr} |`,
        );
      }
    }
  }

  lines.push("");
  lines.push(`> Warm community signal monitor by \`heyalgo-cli\` (no emails queried or exported). Run \`npx --yes github:algominds-ai/heyalgo-cli login\` or learn about HeyAlgo for Open Source at ${HEYALGO_OSS_CLI_URL}.`);
  lines.push("");
  return lines.join("\n");
}
