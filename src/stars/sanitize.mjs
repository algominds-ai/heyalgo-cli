const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
// Strip ANSI CSI/OSC sequences, C0/C1 control chars, and Unicode bidirectional override/isolate chars.
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const HAS_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const BIDI_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const RELATIVE_SINCE_RE = /^(\d+)([hd])$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseGitHubRepo(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error('Missing repository. Usage: heyalgo stars <owner/repo> (e.g. "algominds-ai/heyalgo-cli").');
  }
  const input = raw.trim();
  if (input.length > 300 || HAS_CONTROL_RE.test(input)) {
    throw new Error("Invalid repository identifier.");
  }

  let owner = "";
  let repo = "";

  if (input.includes("://") || input.toLowerCase().startsWith("github.com/") || input.toLowerCase().startsWith("www.github.com/")) {
    const withScheme = input.includes("://") ? input : `https://${input}`;
    let parsed;
    try {
      parsed = new URL(withScheme);
    } catch {
      throw new Error(`Invalid GitHub repository URL: "${cleanText(input, 80)}".`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error("GitHub repository URL must use https://.");
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== "github.com") {
      throw new Error(`Unsupported host "${cleanText(parsed.hostname, 60)}". Only github.com repositories are supported.`);
    }
    if (parsed.port || /^https:\/\/[^/?#]*:\d+/i.test(withScheme) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("GitHub repository URL must not include credentials, ports, query strings, or fragments.");
    }
    const parts = parsed.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error("GitHub repository URL must point directly to https://github.com/<owner>/<repo>.");
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, "");
  } else {
    const parts = input.replace(/^\/+|\/+$/g, "").split("/");
    if (parts.length !== 2) {
      throw new Error(`Invalid repository "${cleanText(input, 80)}". Expected "<owner>/<repo>" or "https://github.com/<owner>/<repo>".`);
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, "");
  }

  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === "." || repo === "..") {
    throw new Error(`Invalid GitHub repository "${cleanText(input, 80)}". Expected valid owner/repo characters.`);
  }

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    url: `https://github.com/${owner}/${repo}`,
  };
}

export function parseSinceWindow(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const text = String(raw).trim();

  const relMatch = RELATIVE_SINCE_RE.exec(text);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const maxQty = unit === "h" ? 24 * 365 : 365;
    if (!Number.isInteger(qty) || qty < 1 || qty > maxQty) {
      throw new Error(`Invalid --since "${cleanText(text, 40)}". Use 1h..8760h, 1d..365d, or YYYY-MM-DD.`);
    }
    const ms = unit === "h" ? qty * 3600 * 1000 : qty * 86400 * 1000;
    const cutoffMs = nowMs - ms;
    return { raw: text, cutoffMs, cutoffIso: new Date(cutoffMs).toISOString() };
  }

  if (ISO_DATE_RE.test(text)) {
    const [y, m, d] = text.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      throw new Error(`Invalid --since date "${text}". Expected a real calendar date YYYY-MM-DD.`);
    }
    const cutoffMs = dt.getTime();
    if (cutoffMs > nowMs + 60_000) {
      throw new Error(`Invalid --since date "${text}": date cannot be in the future.`);
    }
    return { raw: text, cutoffMs, cutoffIso: dt.toISOString() };
  }

  throw new Error(`Invalid --since "${cleanText(text, 40)}". Expected e.g. "24h", "7d", or "YYYY-MM-DD".`);
}

function stripUnsafeWithoutTruncating(value) {
  return String(value)
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(BIDI_RE, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(CONTROL_RE, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanText(value, maxLength = 160) {
  if (value === null || value === undefined) return "";
  const cleaned = stripUnsafeWithoutTruncating(value);
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

export function sanitizeProfileText(value, maxLength = 160) {
  if (value === null || value === undefined) return "";
  // Strip ANSI/control/bidi FIRST (without truncating) so invisible chars cannot split
  // an email or token past redaction, then redact, then truncate.
  const normalized = stripUnsafeWithoutTruncating(value);
  const redacted = redactTokens(normalized).replace(EMAIL_RE, "[REDACTED_EMAIL]");
  if (redacted.length <= maxLength) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

export function safeHost(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const cleaned = cleanText(rawUrl, 300);
  if (!cleaned) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)
    ? cleaned
    : /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/.*)?$/i.test(cleaned)
      ? `https://${cleaned}`
      : null;
  if (!candidate) return null;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (
    !host.includes(".") ||
    !/^[a-z0-9.-]+$/.test(host) ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
  ) {
    return null;
  }
  return host;
}

export function mdEscape(value, maxLength = 160) {
  return cleanText(value, maxLength)
    .replace(/\\/g, "\\\\")
    .replace(/([|[\]()<>*_~`!])/g, "\\$1")
    .replace(/(^|[^&\w])#(\d+)/g, "$1&#35;$2")
    .replace(/@([A-Za-z0-9-]+)/g, "&#64;$1");
}

export function slackPlainText(value, maxLength = 160) {
  // For Slack Block Kit `type: "plain_text"` fields: strip broadcast/link markup without HTML-encoding `&`, `<`, `>`.
  return cleanText(value, maxLength)
    .replace(/<!(?:channel|here|everyone|subteam[^>]*)>/gi, "")
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/gi, "$2")
    .replace(/<(https?:\/\/[^>]+)>/gi, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function slackEscape(value, maxLength = 160) {
  return slackPlainText(value, maxLength)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function redactTokens(input, secrets = []) {
  let out = String(input ?? "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 4) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  out = out.replace(/https:\/\/hooks\.slack\.com\/services\/[^\s"'`]+/gi, "[REDACTED_SLACK_WEBHOOK]");
  out = out.replace(/[a-z][a-z0-9+.-]*:\/\/[^/\s"'`@]+:[^/\s"'`@]*@[^\s"'`]+/gi, "[REDACTED_CONNECTION_URL]");
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g, "[REDACTED_GITHUB_TOKEN]");
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "[REDACTED_GITHUB_TOKEN]");
  out = out.replace(/\bhey_mcp_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]");
  out = out.replace(/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_API_KEY]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  return out;
}
