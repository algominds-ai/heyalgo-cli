import { describeReportSource } from "./render.mjs";
import { redactTokens, slackEscape, slackPlainText } from "./sanitize.mjs";

const SLACK_PATH_RE = /^\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+$/;
const SLACK_TIMEOUT_MS = 10_000;
const SLACK_OSS_URL = "https://heyalgo.ai/open-source?utm_source=heyalgo-cli&utm_medium=slack&utm_campaign=stars";

export function validateSlackWebhook(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Missing SLACK_WEBHOOK_URL environment variable. Set SLACK_WEBHOOK_URL to post Slack digests.");
  }
  const trimmed = rawUrl.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid SLACK_WEBHOOK_URL: must be a valid https://hooks.slack.com/services/... URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Invalid SLACK_WEBHOOK_URL: must use https://.");
  }
  if (parsed.hostname.toLowerCase() !== "hooks.slack.com") {
    throw new Error("Invalid SLACK_WEBHOOK_URL: host must be exactly hooks.slack.com.");
  }
  if (parsed.port || /^https:\/\/[^/?#]*:\d+/i.test(trimmed) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Invalid SLACK_WEBHOOK_URL: must not contain a port, credentials, query string, or fragment.");
  }
  if (!SLACK_PATH_RE.test(parsed.pathname)) {
    throw new Error("Invalid SLACK_WEBHOOK_URL: path must match /services/<T>/<B>/<token>.");
  }
  return parsed.toString();
}

export function buildSlackDigestPayload(report, { maxItems = 10 } = {}) {
  const src = describeReportSource(report?.mode);
  const repoPlain = slackPlainText(report?.repo?.fullName || "repository", 100);
  const repoFallback = slackEscape(report?.repo?.fullName || "repository", 100);
  const hot = report?.summary?.hotCount ?? 0;
  const warm = report?.summary?.warmCount ?? 0;
  const matched = report?.summary?.matched ?? 0;
  const items = (Array.isArray(report?.stargazers) ? report.stargazers : []).slice(0, maxItems);
  const warnings = Array.isArray(report?.warnings) ? report.warnings : [];

  const blocks = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `${src.slackTitle}: ${repoPlain}`.slice(0, 150),
        emoji: false,
      },
    },
    {
      type: "section",
      text: {
        type: "plain_text",
        text: `Matched ${matched} ${src.pluralLabel} (${hot} hot, ${warm} warm)${report?.partial ? " [partial result]" : ""}.`,
        emoji: false,
      },
    },
  ];

  if (warnings.length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "plain_text",
        text: `Notice: ${slackPlainText(warnings[0], 240)}`,
        emoji: false,
      },
    });
  }

  if (items.length === 0) {
    blocks.push({
      type: "section",
      text: {
        type: "plain_text",
        text: `No ${src.emptyLabel} matched the current filter window and minimum score.`,
        emoji: false,
      },
    });
  } else {
    for (const s of items) {
      const sourceTag = !src.isStargazerMode || (s.signalSource && s.signalSource !== "stargazer")
        ? `[${slackPlainText(s.signalSource || "activity", 20)}]`
        : "";
      const parts = [
        `[${String(s.tier || "cold").toUpperCase()} ${s.score}/100]`,
        sourceTag,
        `@${slackPlainText(s.login, 40)}`,
        s.name ? `(${slackPlainText(s.name, 50)})` : "",
        s.company ? `| ${slackPlainText(s.company, 60)}` : "",
        s.websiteHost ? `| ${slackPlainText(s.websiteHost, 60)}` : "",
      ].filter(Boolean);
      const reasonLine = Array.isArray(s.reasons) && s.reasons.length
        ? `Signals: ${slackPlainText(s.reasons.join(", "), 140)}`
        : "";
      const text = [parts.join(" "), s.bio ? slackPlainText(s.bio, 140) : "", reasonLine]
        .filter(Boolean)
        .join("\n")
        .slice(0, 2900);
      blocks.push({
        type: "section",
        text: {
          type: "plain_text",
          text,
          emoji: false,
        },
      });
    }
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "plain_text",
        text: `Warm community signal monitor by heyalgo-cli | npx --yes github:algominds-ai/heyalgo-cli login | ${SLACK_OSS_URL}`,
        emoji: false,
      },
    ],
  });

  return {
    text: `${src.slackTitle} for ${repoFallback}: ${matched} matched (${hot} hot, ${warm} warm)`,
    link_names: false,
    blocks,
  };
}

export async function postSlackDigest(payload, ctx = {}) {
  const rawUrl = ctx.env?.SLACK_WEBHOOK_URL;
  const webhookUrl = validateSlackWebhook(rawUrl);
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = ctx.timeoutMs || SLACK_TIMEOUT_MS;

  let res;
  try {
    res = await fetchImpl(webhookUrl, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(
      `Slack webhook delivery failed: ${redactTokens(err instanceof Error ? err.message : String(err), [webhookUrl]).slice(0, 160)}`,
    );
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Slack webhook returned HTTP ${res.status}: ${redactTokens(body || "error", [webhookUrl]).slice(0, 140)}`,
    );
  }

  return { ok: true, status: res.status };
}
