import { exaDecide, exaSearch, validateDecisionsRubric, validateIsoDate } from "./exa.mjs";
import { resolveAiProviderConfig } from "./openai.mjs";

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_URL_CHARS = 4_096;
export const MAX_BENCH_EXCERPT_CHARS = 2_000;
const VALID_CASE_MODES = new Set(["search", "snapshot", "decide"]);
const VALID_DECISION_RULE_KEYS = new Set(["choice", "minNoul", "maxNoul", "minScore", "maxScore"]);
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// Private WeakMap keeps tag-stripped pre-scrub metrics strictly in memory (unreachable by spread, Object.keys, symbols, or inspect).
const RAW_METRICS_MAP = new WeakMap();

export const BENCH_PROVIDER_ORDER = ["exa", "tavily", "brave", "serper", "firecrawl", "perplexity"];

export const BENCH_PROVIDERS = {
  exa: {
    id: "exa",
    label: "Exa",
    envVar: "EXA_API_KEY",
    baseUrlEnvVar: "EXA_BASE_URL",
    defaultBaseUrl: "https://api.exa.ai",
    docsUrl: "https://exa.ai/docs/search/quickstart",
    capabilities: {
      search: true,
      cleanHighlights: true,
      snapshot: true,
      decisions: true,
      hostedMcp: true,
    },
  },
  tavily: {
    id: "tavily",
    label: "Tavily",
    envVar: "TAVILY_API_KEY",
    baseUrlEnvVar: "TAVILY_BASE_URL",
    defaultBaseUrl: "https://api.tavily.com",
    docsUrl: "https://docs.tavily.com/documentation/api-reference/endpoint/search",
    capabilities: {
      search: true,
      cleanHighlights: true,
      snapshot: false,
      decisions: false,
      hostedMcp: true,
    },
  },
  brave: {
    id: "brave",
    label: "Brave Search",
    envVar: "BRAVE_API_KEY",
    baseUrlEnvVar: "BRAVE_BASE_URL",
    defaultBaseUrl: "https://api.search.brave.com",
    docsUrl: "https://api-dashboard.search.brave.com/app/documentation/web-search",
    capabilities: {
      search: true,
      cleanHighlights: false,
      snapshot: false,
      decisions: false,
      hostedMcp: false,
    },
  },
  serper: {
    id: "serper",
    label: "Serper (Google SERP)",
    envVar: "SERPER_API_KEY",
    baseUrlEnvVar: "SERPER_BASE_URL",
    defaultBaseUrl: "https://google.serper.dev",
    docsUrl: "https://serper.dev/",
    capabilities: {
      search: true,
      cleanHighlights: false,
      snapshot: false,
      decisions: false,
      hostedMcp: false,
    },
  },
  firecrawl: {
    id: "firecrawl",
    label: "Firecrawl Search",
    envVar: "FIRECRAWL_API_KEY",
    baseUrlEnvVar: "FIRECRAWL_BASE_URL",
    defaultBaseUrl: "https://api.firecrawl.dev",
    docsUrl: "https://docs.firecrawl.dev/features/search",
    capabilities: {
      search: true,
      cleanHighlights: true,
      snapshot: false,
      decisions: false,
      hostedMcp: true,
    },
  },
  perplexity: {
    id: "perplexity",
    label: "Perplexity Search",
    envVar: "PERPLEXITY_API_KEY",
    baseUrlEnvVar: "PERPLEXITY_BASE_URL",
    defaultBaseUrl: "https://api.perplexity.ai",
    docsUrl: "https://docs.perplexity.ai/guides/search-quickstart",
    capabilities: {
      search: true,
      cleanHighlights: true,
      snapshot: false,
      decisions: false,
      hostedMcp: false,
    },
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|session[_-]?token|session[_-]?id|id[_-]?token|refresh[_-]?token|key|token|auth|secret|sig|signature|password|passwd|pwd|jwt|credential|bearer)(?:$|[_-])/i;
// Scheme opener matcher (no leading \b so _https://... matches; up to 32-char DSN schemes like postgresql+psycopg2://;
// supports standard :// and JSON-escaped :\/\/). Actual URI extent is scanned linearly in sanitizeEmbeddedUris.
const EMBEDDED_URI_START_RE = /[a-z][a-z0-9+.-]{1,31}:(?:\/\/|\\\/\\\/)/gi;
const URI_STOP_CHARS = new Set([" ", "\t", "\r", "\n", '"', "<", ">", "|"]);
const TRAILING_PUNCT_CHARS = new Set([",", ".", ";", ":", "!", "?", "`", "*"]);
const AUTH_HEADER_RE =
  /(["']?)\b(Authorization|Proxy-Authorization|X-Api-Key|X-Subscription-Token)\b\1\s*[:=]\s*(?:"[^"]*"|'[^']*'|(?:\b(?:Bearer|Basic|Digest|Token|ApiKey)\s+)?[^\s,;}\]]+)/gi;
// Case-sensitive regexes so `[a-z][A-Z]` detects genuine mixed-case tokens/base64 without matching ordinary lowercase words.
const BEARER_SCHEME_RE =
  /\b([Bb][Ee][Aa][Rr][Ee][Rr])\s+(?=[A-Za-z0-9._~+/=-]*(?:\d|[a-z][A-Z]|[_./+=-])|[A-Za-z0-9._~+/=-]{20,})[^\s,;}"']+/g;
const AUTH_SCHEME_TOKEN_RE =
  /\b(Basic|basic|BASIC|Token|token|TOKEN)\s+(?=[A-Za-z0-9._~+/=-]*(?:\d|[a-z][A-Z]|[_/+=-])|[A-Za-z0-9._~+/=-]{16,})[A-Za-z0-9._~+/=-]+/g;
const SENSITIVE_KV_RE =
  /(["']?)\b((?:[A-Za-z0-9_-]{1,24}[_-])?(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|refresh[_-]?token|id[_-]?token|session[_-]?(?:token|id)|password|passwd|pwd|secret|token|jwt|credential)(?:[_-][A-Za-z0-9]{1,12})?)\b\1\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}\]&]+)/gi;
const DANGLING_QUERY_PARAM_RE = /([?&]|&amp;)([A-Za-z0-9_.-]{1,64})=([^\s"'<>|&#]+)/gi;
// Require token-like entropy (digit, mixed-case, or underscore) on ambiguous 2-letter prefixes (`sk-`, `fc-`)
// so ordinary URL slugs like `fc-barcelona` or `sk-learn-tutorial` are never falsely redacted.
const KNOWN_KEY_PREFIX_RE =
  /\b(?:(?:sk|fc)-(?=[A-Za-z0-9_-]*(?:\d|[a-z][A-Z]|_))[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|tvly-[A-Za-z0-9_-]{8,}|pplx-[A-Za-z0-9_-]{8,}|BSA[A-Za-z0-9_-]{12,})\b/g;
const SCHEME_REL_START_RE = /(^|[^A-Za-z0-9+.\-:/\\])(\/\/)(?=[^\s"'<>|])/g;
const HTML_TAG_NAMES = new Set([
  "a", "abbr", "b", "br", "cite", "code", "del", "div", "em", "font",
  "h1", "h2", "h3", "h4", "h5", "h6", "i", "ins", "kbd", "li", "mark",
  "ol", "p", "pre", "q", "s", "samp", "small", "span", "strong", "sub",
  "sup", "tt", "u", "ul", "var", "wbr",
]);
const HTML_BLOCK_TAG_NAMES = new Set([
  "br", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol", "p", "pre", "ul",
]);

const EXTRA_SECRET_ENV_VARS = [
  "OPENAI_API_KEY",
  "NEON_AI_GATEWAY_KEY",
  "HEYALGO_API_KEY",
  "HEYALGO_TOKEN",
  "HEYALGO_ACCESS_TOKEN",
  "HEYALGO_SERVER_TOKEN",
  "NEON_DATABASE_URL",
  "DATABASE_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "UPSTASH_VECTOR_REST_TOKEN",
  "HEYALGO_SENTRY_DSN",
  "SENTRY_DSN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "SLACK_WEBHOOK_URL",
];
const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|DSN|WEBHOOK_URL|DATABASE_URL)$/i;

const COMMON_DB_PASSWORDS = new Set([
  "postgres", "password", "root", "admin", "secret", "local", "localhost", "changeme", "database", "test",
]);
const STRICT_AUTH_HEADER_CAPTURE_RE =
  /(["']?)\b(?:Authorization|Proxy-Authorization|X-Api-Key|X-Subscription-Token)\b\1\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|(?:\b(?:Bearer|Basic|Digest|Token|ApiKey)\s+)?([^\s,;}\]]+))/gi;
const STRICT_BEARER_CAPTURE_RE = /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+([^\s,;}"']+)/g;
const STRICT_CRED_KV_CAPTURE_RE =
  /(["']?)\b(?:[A-Za-z0-9_-]{1,24}[_-])?(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|refresh[_-]?token|id[_-]?token|session[_-]?(?:token|id)|jwt|secret|password|passwd|pwd|token)(?:[_-][A-Za-z0-9]{1,12}){0,2}\b\1\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^\s,;}\]&"']+))/gi;

// Linear non-backtracking technical standard/identifier matcher (mandatory separator between repeated segments).
const TECH_IDENTIFIER_RE =
  /^(?:RFC|ISO|IEEE|NIST|TLS|SSL|SHA|AES|RSA|HMAC|HTTP|OAUTH|OIDC|SAML|JWT|JWS|JWE|RS|ES|HS|PS)\d+[-_]?[A-Za-z]{2,}(?:[-_][A-Za-z]{2,})*$/i;
const PLACEHOLDER_VALUE_RE =
  /^(?:YOUR_[A-Z0-9_]+|(?:your|my|enter|replace)[_-][a-z0-9_-]+|<[^>]+>|\{\{?[^}]+\}\}?|xxx+|placeholder|example|sample|demo|changeme|redacted|none|null|api[_-]?key|access[_-]?token|token|secret)$/i;

function isPlaceholderSecretValue(rawVal) {
  const val = String(rawVal ?? "").trim().replace(/^["']|["']$/g, "");
  return !val || PLACEHOLDER_VALUE_RE.test(val);
}

function stripTrailingProsePunct(str) {
  let end = str.length;
  while (end > 0) {
    const ch = str[end - 1];
    if (TRAILING_PUNCT_CHARS.has(ch) || ch === ")" || ch === "]") {
      end--;
      continue;
    }
    break;
  }
  return str.slice(0, end);
}

function looksLikeOpaqueSecretValue(rawVal) {
  const strippedQuotes = String(rawVal ?? "").trim().replace(/^["'([]+|["']+$/g, "");
  const val = stripTrailingProsePunct(strippedQuotes);
  if (!val || val.length < 12 || /\s/.test(val)) return false;
  if (isPlaceholderSecretValue(val) || TECH_IDENTIFIER_RE.test(val)) return false;
  // Reject hyphenated standard/prose compounds like `RFC6750-compliant` or `oauth2-provider-guide`
  if (/^[A-Za-z]+\d+-[a-z][a-z-]+$/.test(val) || /^[a-z]+(?:-[a-z0-9]+)+$/.test(val)) return false;
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}$/.test(val)) return true;
  const digitCount = (val.match(/\d/g) || []).length;
  const hasDigit = digitCount > 0;
  const hasMixedCase = /[a-z]/.test(val) && /[A-Z]/.test(val);
  const hasBase64Pad = /^[A-Za-z0-9+/]{12,}={1,2}$/.test(val);
  const hasTokenPunct = /[_/+=]/.test(val);
  if (hasBase64Pad && (hasMixedCase || hasDigit)) return true;
  if (hasMixedCase && digitCount >= 2 && !val.includes("-")) return true;
  if (val.length >= 16) {
    if (digitCount >= 2 && /[a-zA-Z]/.test(val)) return true;
    if (hasMixedCase && hasTokenPunct) return true;
  }
  return false;
}

function isDistinctivePassword(pw) {
  if (!pw || pw.length < 12) return false;
  if (COMMON_DB_PASSWORDS.has(pw.toLowerCase())) return false;
  const classes =
    (/[a-z]/.test(pw) ? 1 : 0) +
    (/[A-Z]/.test(pw) ? 1 : 0) +
    (/\d/.test(pw) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(pw) ? 1 : 0);
  return classes >= 2;
}

function collectConfiguredSecrets(env = {}) {
  const seen = new Set();
  const knownKeyVars = new Set([
    ...BENCH_PROVIDER_ORDER.map((id) => BENCH_PROVIDERS[id].envVar),
    ...EXTRA_SECRET_ENV_VARS,
  ]);
  const addSecret = (raw, { requireDistinctive = false } = {}) => {
    if (typeof raw !== "string") return;
    const val = raw.trim();
    if (!val || val.length < 6 || val === "true" || val === "false") return;
    if (val.includes("://")) {
      seen.add(val);
      try {
        const parsed = new URL(val);
        if (parsed.password) {
          if (isDistinctivePassword(parsed.password)) seen.add(parsed.password);
          try {
            const dec = decodeURIComponent(parsed.password);
            if (isDistinctivePassword(dec)) seen.add(dec);
          } catch {
            // ignore malformed percent encoding
          }
        }
      } catch {
        // ignore unparseable URL
      }
      return;
    }
    if (COMMON_DB_PASSWORDS.has(val.toLowerCase())) return;
    if (requireDistinctive && !isDistinctivePassword(val)) return;
    seen.add(val);
  };
  for (const k of knownKeyVars) {
    addSecret(env?.[k], { requireDistinctive: false });
  }
  if (env && typeof env === "object") {
    for (const [k, v] of Object.entries(env)) {
      if (!knownKeyVars.has(k) && SECRET_ENV_NAME_RE.test(k)) {
        // Require distinctive entropy on generic env-name matches so common local values like POSTGRES_PASSWORD=postgres
        // never abort queries or redact ordinary words.
        addSecret(v, { requireDistinctive: true });
      }
    }
  }
  return [...seen];
}

function redactAllSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  return out;
}

function isSensitiveParamName(key) {
  const cleaned = String(key ?? "").replace(/^amp;/i, "");
  const snake = cleaned
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([a-zA-Z])(\d)/g, "$1_$2");
  return SENSITIVE_QUERY_PARAM_RE.test(snake);
}

function sanitizeQueryParamValue(val, secrets, depth) {
  const candidate = String(val ?? "");
  let decodedForNested = candidate;
  EMBEDDED_URI_START_RE.lastIndex = 0;
  const hasExplicitScheme = EMBEDDED_URI_START_RE.test(decodedForNested);
  EMBEDDED_URI_START_RE.lastIndex = 0;
  if (
    !hasExplicitScheme &&
    !/^\s*\/\//.test(decodedForNested) &&
    (/%3a%2f%2f/i.test(decodedForNested) || /^\s*%2f%2f/i.test(decodedForNested))
  ) {
    try {
      decodedForNested = decodeURIComponent(decodedForNested);
    } catch {
      return "[REDACTED_URL]";
    }
  }
  EMBEDDED_URI_START_RE.lastIndex = 0;
  if (EMBEDDED_URI_START_RE.test(decodedForNested)) {
    EMBEDDED_URI_START_RE.lastIndex = 0;
    if (depth >= 2) return "[REDACTED_URL]";
    const standalone = sanitizeParsedUri(decodedForNested.trim(), secrets, {
      httpOnly: false,
      depth: depth + 1,
    });
    if (standalone) return scrubGenericSecrets(redactAllSecrets(standalone, secrets));
    return scrubGenericSecrets(
      redactAllSecrets(sanitizeEmbeddedUris(decodedForNested, secrets, depth + 1), secrets),
    );
  }
  EMBEDDED_URI_START_RE.lastIndex = 0;
  // Scheme-relative nested URLs (e.g. //alice:pass@internal.example/ or //[::1]/doc?token=...)
  if (/^\s*\/\//.test(decodedForNested)) {
    if (depth >= 2) return "[REDACTED_URL]";
    const trimmedRel = decodedForNested.trim();
    const asHttps = sanitizeParsedUri(`https:${trimmedRel}`, secrets, {
      httpOnly: false,
      depth: depth + 1,
    });
    if (!asHttps) return "[REDACTED_URL]";
    const restored = asHttps.replace(/^https:/i, "");
    return scrubGenericSecrets(redactAllSecrets(restored, secrets));
  }
  if (/(^|[^A-Za-z0-9+.\-:/\\])\/\/[^\s"'<>|]*@/.test(decodedForNested)) {
    return "[REDACTED_URL]";
  }
  return scrubGenericSecrets(redactAllSecrets(candidate, secrets));
}

function sanitizeParsedUri(rawUri, secrets, { httpOnly = false, depth = 0 } = {}) {
  const trimmed = String(rawUri ?? "").trim();
  if (!trimmed || trimmed.length > MAX_RESULT_URL_CHARS) return "";
  // Normalize HTML-encoded query separators (&amp;) before URL parsing so encoded token params are caught.
  const normalized = trimmed.replace(/&amp;/gi, "&");
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return "";
  }
  if (httpOnly && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }
  // Reject opaque-path URIs (e.g. `jdbc:postgresql://...`, `view-source:https://...`) where WHATWG URL
  // ignores pathname mutations so callers fall back to scanning embedded hierarchical URIs.
  if (!normalized.toLowerCase().startsWith(`${parsed.protocol}//`)) {
    return "";
  }
  const hadCredentials = Boolean(parsed.username || parsed.password);
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  if (parsed.pathname && parsed.pathname !== "/") {
    let workingPath = parsed.pathname;
    EMBEDDED_URI_START_RE.lastIndex = 0;
    if (EMBEDDED_URI_START_RE.test(workingPath)) {
      EMBEDDED_URI_START_RE.lastIndex = 0;
      workingPath = depth >= 2 ? "/[REDACTED_URL]" : sanitizeEmbeddedUris(workingPath, secrets, depth + 1);
    } else {
      EMBEDDED_URI_START_RE.lastIndex = 0;
    }
    // Redact scheme-relative userinfo anywhere in path (e.g. `/redirect//alice:pass@internal/`), without touching `/@user` or `//@user`.
    if (/\/\/[^/\s@]+@/.test(workingPath)) {
      workingPath = workingPath.replace(/\/\/[^/\s@]+@/g, "//[REDACTED]@");
    }
    const cleanSegments = workingPath.split("/").map((seg) => {
      if (!seg) return seg;
      let decoded = seg;
      let decodeFailed = false;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        decodeFailed = true;
      }
      const cleaned = sanitizeQueryParamValue(decoded, secrets, depth);
      if (decodeFailed) {
        return cleaned !== seg ? encodeURIComponent(cleaned) : seg;
      }
      return cleaned !== decoded ? encodeURIComponent(cleaned) : seg;
    });
    parsed.pathname = cleanSegments.join("/");
  }
  if (parsed.search) {
    // Rebuild query parameters in a single O(n) pass, sanitizing BOTH parameter names and values
    // (while classifying sensitivity against the original key name before redaction).
    const rebuilt = new URLSearchParams();
    for (const [key, val] of parsed.searchParams.entries()) {
      const sensitive = isSensitiveParamName(key);
      const safeKey = sanitizeQueryParamValue(key, secrets, depth);
      const safeVal = sensitive ? "REDACTED" : sanitizeQueryParamValue(val, secrets, depth);
      rebuilt.append(safeKey, safeVal);
    }
    parsed.search = rebuilt.toString();
  }
  let sanitized = parsed.toString();
  if (hadCredentials && parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    sanitized = sanitized.replace(`${parsed.protocol}//`, `${parsed.protocol}//[REDACTED]@`);
  }
  // Avoid substring-redacting the hostname of http(s) URLs so public hosts (e.g. postgresql.org) stay parseable.
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    const origin = parsed.origin;
    if (sanitized.startsWith(origin)) {
      return origin + redactAllSecrets(sanitized.slice(origin.length), secrets);
    }
  }
  return redactAllSecrets(sanitized, secrets);
}

function sanitizeResultUrl(rawUrl, secrets) {
  return sanitizeParsedUri(rawUrl, secrets, { httpOnly: true });
}

function findAuthorityAtIndex(str, fromIdx) {
  // Single linear scan up to authority end so unbalanced `)` / `]` and apostrophe checks in the URI scanner are O(1).
  // Intentionally does NOT stop on `'` (or `',` / `';`), which are valid userinfo characters in passwords.
  let lastAt = -1;
  for (let i = fromIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "@") {
      lastAt = i;
      continue;
    }
    if (
      URI_STOP_CHARS.has(ch) ||
      ch === "/" ||
      ch === "?" ||
      ch === "#" ||
      (ch === "\\" && str[i + 1] === "/")
    ) {
      break;
    }
  }
  return lastAt;
}

function splitTrailingPunct(token) {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCT_CHARS.has(token[end - 1])) {
    end--;
  }
  return [token.slice(0, end), token.slice(end)];
}

function scanUriExtent(str, startAfterScheme) {
  let end = startAfterScheme;
  const authorityAtIdx = findAuthorityAtIndex(str, end);
  let openParen = 0;
  let openBracket = 0;
  while (end < str.length) {
    const ch = str[end];
    if (URI_STOP_CHARS.has(ch)) break;
    if (ch === "'" && end >= authorityAtIdx) break;
    if (ch === "(") {
      openParen++;
    } else if (ch === ")") {
      if (openParen > 0) {
        openParen--;
      } else if (end >= authorityAtIdx) {
        break;
      }
    } else if (ch === "[") {
      openBracket++;
    } else if (ch === "]") {
      if (openBracket > 0) {
        openBracket--;
      } else if (end >= authorityAtIdx) {
        break;
      }
    }
    end++;
  }
  return end;
}

function sanitizeSchemeRelativeUris(text, secrets, depth = 0) {
  const str = String(text ?? "");
  SCHEME_REL_START_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let match;
  while ((match = SCHEME_REL_START_RE.exec(str)) !== null) {
    const prefixLen = match[1].length;
    const start = match.index + prefixLen;
    if (start < cursor) continue;
    const end = scanUriExtent(str, start + 2);
    const rawToken = str.slice(start, end);
    const [core, trail] = splitTrailingPunct(rawToken);
    // Only rewrite scheme-relative references carrying credentials, query params, fragments, or recognizable tokens.
    const needsSanitize = /[?#@]/.test(core) || scrubGenericSecrets(core) !== core || redactAllSecrets(core, secrets) !== core;
    if (needsSanitize) {
      const sanitizedHttps =
        depth >= 2 ? "" : sanitizeParsedUri(`https:${core}`, secrets, { httpOnly: false, depth: depth + 1 });
      const replacement = sanitizedHttps ? `${sanitizedHttps.replace(/^https:/i, "")}${trail}` : `[REDACTED_URL]${trail}`;
      out += str.slice(cursor, start) + replacement;
      cursor = end;
    }
    SCHEME_REL_START_RE.lastIndex = end;
  }
  if (cursor === 0) return str;
  return out + str.slice(cursor);
}

function sanitizeEmbeddedUris(text, secrets, depth = 0) {
  const str = String(text ?? "");
  EMBEDDED_URI_START_RE.lastIndex = 0;
  let out = "";
  let cursor = 0;
  let match;
  while ((match = EMBEDDED_URI_START_RE.exec(str)) !== null) {
    const start = match.index;
    if (start < cursor) continue;
    const end = scanUriExtent(str, start + match[0].length);
    const rawToken = str.slice(start, end);
    const unescaped = rawToken.includes("\\/") ? rawToken.replace(/\\\//g, "/") : rawToken;
    const [core, trail] = splitTrailingPunct(unescaped);
    const sanitized = sanitizeParsedUri(core, secrets, { httpOnly: false, depth });
    out += str.slice(cursor, start) + (sanitized ? `${sanitized}${trail}` : `[REDACTED_URL]${trail}`);
    cursor = end;
    EMBEDDED_URI_START_RE.lastIndex = end;
  }
  const afterExplicit = cursor === 0 ? str : out + str.slice(cursor);
  return sanitizeSchemeRelativeUris(afterExplicit, secrets, depth);
}

function hasStrictInlineSecret(str, secrets) {
  if (!str) return false;
  if (redactAllSecrets(str, secrets) !== str) return true;
  KNOWN_KEY_PREFIX_RE.lastIndex = 0;
  if (KNOWN_KEY_PREFIX_RE.test(str)) {
    KNOWN_KEY_PREFIX_RE.lastIndex = 0;
    return true;
  }
  KNOWN_KEY_PREFIX_RE.lastIndex = 0;

  // Check Auth headers, Bearer tokens, and credential KV assignments strictly for opaque token-like values
  // so ordinary docs queries ("http bearer 401", "Authorization: Bearer header format", "jwt: authentication") pass.
  let m;
  STRICT_AUTH_HEADER_CAPTURE_RE.lastIndex = 0;
  while ((m = STRICT_AUTH_HEADER_CAPTURE_RE.exec(str)) !== null) {
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    const tokenPart = val.replace(/^(?:Bearer|Basic|Digest|Token|ApiKey)\s+/i, "");
    if (looksLikeOpaqueSecretValue(tokenPart)) {
      STRICT_AUTH_HEADER_CAPTURE_RE.lastIndex = 0;
      return true;
    }
  }
  STRICT_AUTH_HEADER_CAPTURE_RE.lastIndex = 0;

  STRICT_BEARER_CAPTURE_RE.lastIndex = 0;
  while ((m = STRICT_BEARER_CAPTURE_RE.exec(str)) !== null) {
    if (looksLikeOpaqueSecretValue(m[1])) {
      STRICT_BEARER_CAPTURE_RE.lastIndex = 0;
      return true;
    }
  }
  STRICT_BEARER_CAPTURE_RE.lastIndex = 0;

  STRICT_CRED_KV_CAPTURE_RE.lastIndex = 0;
  while ((m = STRICT_CRED_KV_CAPTURE_RE.exec(str)) !== null) {
    const val = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (looksLikeOpaqueSecretValue(val)) {
      STRICT_CRED_KV_CAPTURE_RE.lastIndex = 0;
      return true;
    }
  }
  STRICT_CRED_KV_CAPTURE_RE.lastIndex = 0;
  return false;
}

function uriPartContainsCredentials(part, secrets, depth) {
  const str = String(part ?? "");
  if (!str) return false;
  if (hasStrictInlineSecret(str, secrets)) return true;
  let candidate = str;
  if (/%3a%2f%2f|%2f%2f/i.test(candidate)) {
    try {
      candidate = decodeURIComponent(candidate);
    } catch {
      return true;
    }
  }
  if (candidate !== str && hasStrictInlineSecret(candidate, secrets)) return true;
  if (depth < 2 && containsCredentialsOrSecrets(candidate, secrets, depth + 1)) return true;
  if (/(?:[a-z][a-z0-9+.-]{1,31}:\/\/|\/\/)[^\s"'<>|/?#]*@/i.test(candidate)) return true;
  return false;
}

function uriContainsCredentials(rawUri, secrets, depth = 0) {
  const trimmed = String(rawUri ?? "").trim();
  if (!trimmed || trimmed.length > MAX_RESULT_URL_CHARS) return true;
  const normalized = trimmed.replace(/&amp;/gi, "&");
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return /@/.test(normalized) || hasStrictInlineSecret(normalized, secrets);
  }
  if (!normalized.toLowerCase().startsWith(`${parsed.protocol}//`)) {
    return /@/.test(normalized) || hasStrictInlineSecret(normalized, secrets) || (depth < 2 && containsCredentialsOrSecrets(normalized.slice(parsed.protocol.length), secrets, depth + 1));
  }
  if (parsed.username || parsed.password) return true;
  if (parsed.hash && parsed.hash.length > 1) {
    const hashBody = parsed.hash.slice(1);
    if (uriPartContainsCredentials(hashBody, secrets, depth)) return true;
    // Also inspect parameter-style fragments (e.g. `#key=...`, `#sig=...`, `#password=...`, `#/cb?token=...`).
    const qIdx = hashBody.indexOf("?");
    const fragParamStr = qIdx !== -1 ? hashBody.slice(qIdx + 1) : hashBody.includes("=") ? hashBody : "";
    if (fragParamStr) {
      const fragParams = new URLSearchParams(fragParamStr.replace(/&amp;/gi, "&"));
      for (const [k, v] of fragParams.entries()) {
        if (isSensitiveParamName(k) && v.trim() && !isPlaceholderSecretValue(v)) return true;
        if (uriPartContainsCredentials(k, secrets, depth) || uriPartContainsCredentials(v, secrets, depth)) {
          return true;
        }
      }
    }
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    if (/\/\/[^/\s@]+@/.test(parsed.pathname)) return true;
    if (depth < 2 && EMBEDDED_URI_START_RE.test(parsed.pathname)) {
      EMBEDDED_URI_START_RE.lastIndex = 0;
      if (containsCredentialsOrSecrets(parsed.pathname, secrets, depth + 1)) return true;
    }
    EMBEDDED_URI_START_RE.lastIndex = 0;
    for (const seg of parsed.pathname.split("/")) {
      if (!seg) continue;
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // inspect raw segment
      }
      if (uriPartContainsCredentials(decoded, secrets, depth)) return true;
    }
  }
  for (const [key, val] of parsed.searchParams.entries()) {
    if (isSensitiveParamName(key) && val.trim() && !isPlaceholderSecretValue(val)) return true;
    if (uriPartContainsCredentials(key, secrets, depth) || uriPartContainsCredentials(val, secrets, depth)) {
      return true;
    }
  }
  return false;
}

function containsCredentialsOrSecrets(text, secrets, depth = 0) {
  const str = String(text ?? "");
  if (!str) return false;
  if (hasStrictInlineSecret(str, secrets)) return true;
  if (depth > 2) return /@/.test(str);
  // Collect URI matches into a local array first so nested recursive calls never corrupt shared RegExp lastIndex.
  const explicitMatches = [];
  EMBEDDED_URI_START_RE.lastIndex = 0;
  let match;
  while ((match = EMBEDDED_URI_START_RE.exec(str)) !== null) {
    const start = match.index;
    const end = scanUriExtent(str, start + match[0].length);
    const rawToken = str.slice(start, end);
    const unescaped = rawToken.includes("\\/") ? rawToken.replace(/\\\//g, "/") : rawToken;
    const [core] = splitTrailingPunct(unescaped);
    explicitMatches.push(core);
    EMBEDDED_URI_START_RE.lastIndex = end;
  }
  EMBEDDED_URI_START_RE.lastIndex = 0;
  for (const core of explicitMatches) {
    if (uriContainsCredentials(core, secrets, depth)) return true;
  }

  const relMatches = [];
  SCHEME_REL_START_RE.lastIndex = 0;
  while ((match = SCHEME_REL_START_RE.exec(str)) !== null) {
    const start = match.index + match[1].length;
    const end = scanUriExtent(str, start + 2);
    const [core] = splitTrailingPunct(str.slice(start, end));
    if (/[?#@]/.test(core)) {
      relMatches.push(core);
    }
    SCHEME_REL_START_RE.lastIndex = end;
  }
  SCHEME_REL_START_RE.lastIndex = 0;
  for (const core of relMatches) {
    if (uriContainsCredentials(`https:${core}`, secrets, depth)) return true;
  }
  return false;
}

function objectContainsCredentials(value, secrets, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === "string") return containsCredentialsOrSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.some((item) => objectContainsCredentials(item, secrets, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (containsCredentialsOrSecrets(k, secrets) || objectContainsCredentials(v, secrets, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function scrubGenericSecrets(text) {
  return String(text ?? "")
    .replace(AUTH_HEADER_RE, "$2: [REDACTED]")
    .replace(BEARER_SCHEME_RE, "$1 [REDACTED]")
    .replace(AUTH_SCHEME_TOKEN_RE, "$1 [REDACTED]")
    .replace(SENSITIVE_KV_RE, "$2=[REDACTED]")
    .replace(KNOWN_KEY_PREFIX_RE, "[REDACTED]")
    .replace(DANGLING_QUERY_PARAM_RE, (full, sep, name) =>
      isSensitiveParamName(name) ? `${sep}${name}=REDACTED` : full,
    );
}

function stripKnownHtmlTags(value, scanLimit = MAX_BENCH_EXCERPT_CHARS * 4) {
  const bounded = String(value ?? "").slice(0, scanLimit);
  let out = "";
  let i = 0;
  while (i < bounded.length) {
    if (bounded[i] === "<") {
      const closeIdx = bounded.indexOf(">", i + 1);
      if (closeIdx !== -1 && closeIdx - i <= 512) {
        const inner = bounded.slice(i + 1, closeIdx);
        if (!inner.includes("<")) {
          const m = /^\/?([a-z][a-z0-9]{0,15})(?:\s|\/|$)/i.exec(inner);
          const tagName = m ? m[1].toLowerCase() : "";
          if (tagName && HTML_TAG_NAMES.has(tagName)) {
            // Only block tags emit a separating space; inline highlight tags (`<b>`, `<em>`, `<strong>`, `<mark>`, `<span>`)
            // collapse cleanly so markup never splits URL credentials or API keys before redaction.
            if (HTML_BLOCK_TAG_NAMES.has(tagName)) {
              out += " ";
            }
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }
    out += bounded[i];
    i++;
  }
  return out.replace(/\s+/g, " ").trim();
}

function normalizePlainText(rawText, maxLen = MAX_BENCH_EXCERPT_CHARS) {
  const scanLimit = MAX_BENCH_EXCERPT_CHARS * 8;
  const boundedForScan = String(rawText ?? "").slice(0, scanLimit);
  const clean = stripKnownHtmlTags(boundedForScan, scanLimit).replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function sanitizeMarkupAndSecrets(rawStr, secrets, maxLen, scanLimit) {
  // Shared markup-aware redaction pipeline used across search excerpts, provider errors, judge failures, and judge rationales:
  // collapse inline HTML tags first so highlight markup (`<b>`, `<wbr>`, `<mark>`, etc.) cannot split URIs or API keys.
  const bounded = String(rawStr ?? "").slice(0, scanLimit);
  const tagStripped = stripKnownHtmlTags(bounded, scanLimit);
  const withoutCredUris = sanitizeEmbeddedUris(tagStripped, secrets);
  const withoutKnownSecrets = redactAllSecrets(withoutCredUris, secrets);
  const clean = scrubGenericSecrets(withoutKnownSecrets).replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function sanitizeText(rawText, secrets, maxLen = MAX_BENCH_EXCERPT_CHARS) {
  return sanitizeMarkupAndSecrets(rawText, secrets, maxLen, MAX_BENCH_EXCERPT_CHARS * 8);
}

function sanitizeErrorString(rawStr, secrets, maxLen = 220) {
  return sanitizeMarkupAndSecrets(rawStr, secrets, maxLen, 4096);
}

function extractSafeErrorDetail(value, secrets, maxLen = 220, depth = 0) {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return sanitizeErrorString(String(value), secrets, maxLen);
  }
  if (Array.isArray(value)) {
    if (depth >= 2 || value.length === 0) return "";
    return extractSafeErrorDetail(value[0], secrets, maxLen, depth + 1);
  }
  if (isPlainObject(value)) {
    if (depth >= 2) return "";
    // Allowlist ONLY safe diagnostic fields — never JSON.stringify arbitrary error payloads that may carry tokens.
    const parts = [];
    if (typeof value.type === "string" && value.type.trim()) {
      parts.push(sanitizeErrorString(value.type, secrets, 60));
    }
    const rawCode = value.code ?? value.statusCode;
    if (
      (typeof rawCode === "string" && rawCode.trim()) ||
      (typeof rawCode === "number" && Number.isFinite(rawCode))
    ) {
      parts.push(`code=${sanitizeErrorString(String(rawCode), secrets, 40)}`);
    }
    let msg = "";
    if (typeof value.message === "string" && value.message.trim()) {
      msg = sanitizeErrorString(value.message, secrets, maxLen);
    } else if (typeof value.detail === "string" && value.detail.trim()) {
      msg = sanitizeErrorString(value.detail, secrets, maxLen);
    } else if (typeof value.error_description === "string" && value.error_description.trim()) {
      msg = sanitizeErrorString(value.error_description, secrets, maxLen);
    } else if (typeof value.error === "string" && value.error.trim()) {
      msg = sanitizeErrorString(value.error, secrets, maxLen);
    } else if (isPlainObject(value.error) || Array.isArray(value.error)) {
      msg = extractSafeErrorDetail(value.error, secrets, maxLen, depth + 1);
    } else if (Array.isArray(value.errors) && value.errors.length > 0) {
      msg = extractSafeErrorDetail(value.errors[0], secrets, maxLen, depth + 1);
    }
    if (msg) parts.push(msg);
    if (parts.length === 0) return "provider error payload";
    return parts.join(": ").slice(0, maxLen);
  }
  return "";
}

function sanitizeErrorText(rawText, secrets, maxLen = 220) {
  if (isPlainObject(rawText) || Array.isArray(rawText)) {
    return extractSafeErrorDetail(rawText, secrets, maxLen);
  }
  return sanitizeErrorString(String(rawText ?? ""), secrets, maxLen);
}

function validateBaseUrl(rawUrl, envName) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${envName}. Expected a valid https:// URL (credentials in URL are not allowed).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${envName}: credentials in URL are not allowed.`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error(`Invalid ${envName}: only https:// endpoints are allowed (got "${parsed.protocol}").`);
  }
  if (parsed.search || parsed.hash || rawUrl.includes("?") || rawUrl.includes("#")) {
    throw new Error(`Invalid ${envName}: query strings and fragments are not allowed in base URLs.`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function resolveProviderBaseUrl(providerId, env = process.env) {
  const spec = BENCH_PROVIDERS[providerId];
  if (!spec) throw new Error(`Unsupported benchmark provider "${providerId}".`);
  const raw = env?.[spec.baseUrlEnvVar]?.trim() || spec.defaultBaseUrl;
  return validateBaseUrl(raw, spec.baseUrlEnvVar);
}

function resolveDaysAgoUtc(daysAgo, todayUtc) {
  if (typeof daysAgo !== "number" || !Number.isInteger(daysAgo) || daysAgo < 0 || daysAgo > 3650) {
    throw new Error("snapshotDaysAgo must be an integer between 0 and 3650.");
  }
  const baseDate = todayUtc ? new Date(`${todayUtc}T00:00:00Z`) : new Date();
  baseDate.setUTCDate(baseDate.getUTCDate() - daysAgo);
  return baseDate.toISOString().slice(0, 10);
}

function matchesDomain(url, expectedDomain) {
  if (!url || !expectedDomain) return false;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    const target = String(expectedDomain).trim().toLowerCase().replace(/^www\./, "");
    return Boolean(target) && (host === target || host.endsWith(`.${target}`));
  } catch {
    return false;
  }
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

async function readBoundedText(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (!res.body) {
    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Provider response exceeded ${maxBytes} byte safety limit.`);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

export function detectConfiguredBenchProviders(env = process.env) {
  return BENCH_PROVIDER_ORDER.map((id) => {
    const spec = BENCH_PROVIDERS[id];
    return {
      ...spec,
      configured: Boolean(env?.[spec.envVar]?.trim()),
    };
  });
}

export function validateBenchProviderNames(requestedList, env = process.env) {
  if (!requestedList || requestedList.length === 0) return [];
  const secrets = collectConfiguredSecrets(env);
  const unknown = [];
  const seen = new Set();
  const valid = [];
  for (const raw of requestedList) {
    const id = String(raw).trim().toLowerCase();
    if (!Object.hasOwn(BENCH_PROVIDERS, id)) {
      unknown.push(sanitizeErrorString(String(raw), secrets, 60) || "[invalid]");
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      valid.push(id);
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown benchmark provider(s): ${unknown.join(", ")}. Supported providers: ${BENCH_PROVIDER_ORDER.join(", ")}.`,
    );
  }
  return valid;
}

export function resolveSelectedBenchProviders(requestedList, env = process.env, { requireKeys = true } = {}) {
  if (requestedList && requestedList.length > 0) {
    // Validate ALL provider names first before reporting any missing credentials.
    const valid = validateBenchProviderNames(requestedList, env);
    if (!requireKeys) return valid;
    const missing = valid
      .map((id) => ({ id, envVar: BENCH_PROVIDERS[id].envVar }))
      .filter((entry) => !env?.[entry.envVar]?.trim());
    if (missing.length > 0) {
      const details = missing.map((m) => `${m.id} (${m.envVar})`).join(", ");
      throw new Error(
        `Missing API key(s) for requested provider(s): ${details}. Export the required environment variable(s) or omit them from --providers.`,
      );
    }
    return valid;
  }

  const auto = BENCH_PROVIDER_ORDER.filter((id) => Boolean(env?.[BENCH_PROVIDERS[id].envVar]?.trim()));
  if (auto.length === 0) {
    if (!requireKeys) return [...BENCH_PROVIDER_ORDER];
    const allVars = BENCH_PROVIDER_ORDER.map((id) => BENCH_PROVIDERS[id].envVar).join(", ");
    throw new Error(
      `No search provider API keys detected. Set any of: ${allVars} — or run \`npx --yes github:algominds-ai/heyalgo-cli bench --list\` to inspect providers and cases with zero keys.`,
    );
  }
  return auto;
}

function validateDecisionRules(expectedDecisions, label, secrets = []) {
  if (!isPlainObject(expectedDecisions)) {
    throw new Error(`${label} "expectedDecisions" must be a JSON object.`);
  }
  for (const [qKey, rule] of Object.entries(expectedDecisions)) {
    const safeQKey = sanitizeErrorString(qKey, secrets, 60) || "key";
    if (RESERVED_KEYS.has(qKey)) {
      throw new Error(`${label} expectedDecisions key "${safeQKey}" is reserved.`);
    }
    if (!isPlainObject(rule)) {
      throw new Error(`${label} expectedDecisions["${safeQKey}"] must be an object.`);
    }
    for (const k of Object.keys(rule)) {
      if (!VALID_DECISION_RULE_KEYS.has(k)) {
        const safeK = sanitizeErrorString(k, secrets, 60) || "field";
        throw new Error(`${label} expectedDecisions["${safeQKey}"] has unsupported key "${safeK}".`);
      }
    }
    if (rule.choice !== undefined && (typeof rule.choice !== "string" || !rule.choice.trim())) {
      throw new Error(`${label} expectedDecisions["${safeQKey}"].choice must be a non-empty string.`);
    }
    for (const boundKey of ["minNoul", "maxNoul"]) {
      if (rule[boundKey] !== undefined) {
        if (typeof rule[boundKey] !== "number" || !Number.isFinite(rule[boundKey]) || rule[boundKey] < 0 || rule[boundKey] > 1) {
          throw new Error(`${label} expectedDecisions["${safeQKey}"].${boundKey} must be a finite number between 0 and 1.`);
        }
      }
    }
    if (rule.minNoul !== undefined && rule.maxNoul !== undefined && rule.minNoul > rule.maxNoul) {
      throw new Error(`${label} expectedDecisions["${safeQKey}"] has minNoul > maxNoul.`);
    }
    for (const boundKey of ["minScore", "maxScore"]) {
      if (rule[boundKey] !== undefined) {
        if (typeof rule[boundKey] !== "number" || !Number.isFinite(rule[boundKey]) || rule[boundKey] < 0) {
          throw new Error(`${label} expectedDecisions["${safeQKey}"].${boundKey} must be a finite number >= 0.`);
        }
      }
    }
    if (rule.minScore !== undefined && rule.maxScore !== undefined && rule.minScore > rule.maxScore) {
      throw new Error(`${label} expectedDecisions["${safeQKey}"] has minScore > maxScore.`);
    }
  }
}

export function validateBenchSuite(suite, ctx = {}) {
  if (!isPlainObject(suite)) {
    throw new Error("Benchmark suite must be a JSON object.");
  }
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
    throw new Error('Benchmark suite must contain a non-empty "cases" array.');
  }
  if (suite.cases.length > 50) {
    throw new Error("Benchmark suite supports at most 50 cases per run.");
  }
  const secrets = collectConfiguredSecrets(ctx.env ?? process.env);
  const seenIds = new Set();
  const seenDisplayIds = new Set();
  for (let i = 0; i < suite.cases.length; i++) {
    const c = suite.cases[i];
    const label = `cases[${i}]`;
    if (!isPlainObject(c)) {
      throw new Error(`${label} must be an object.`);
    }
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : `case-${i + 1}`;
    const safeId = sanitizeErrorString(id, secrets, 60) || `case-${i + 1}`;
    const displayId = sanitizeMarkupAndSecrets(id, secrets, 120, 4096) || `case-${i + 1}`;
    if (seenIds.has(id) || seenDisplayIds.has(displayId)) {
      throw new Error(`Duplicate benchmark case id "${safeId}".`);
    }
    seenIds.add(id);
    seenDisplayIds.add(displayId);
    const mode = c.mode === undefined ? "search" : c.mode;
    if (typeof mode !== "string" || !VALID_CASE_MODES.has(mode)) {
      const safeMode = sanitizeErrorString(String(mode), secrets, 40) || "invalid";
      throw new Error(`${label} (${safeId}) has unsupported mode "${safeMode}". Use search, snapshot, or decide.`);
    }
    if (typeof c.query !== "string" || !c.query.trim()) {
      throw new Error(`${label} (${safeId}) requires a non-empty string "query".`);
    }
    // Reject queries that contain configured API keys, credential-bearing URIs, or generic secret assignments
    // before any search provider or external judge request can be sent — without falsely rejecting harmless URLs.
    const qTrimmed = c.query.trim();
    if (containsCredentialsOrSecrets(qTrimmed, secrets)) {
      throw new Error(
        `${label} (${safeId}) query appears to contain credentials or configured API keys; remove sensitive values before running.`,
      );
    }
    if (c.type !== undefined) {
      if (typeof c.type !== "string" || !c.type.trim()) {
        throw new Error(`${label} (${safeId}) "type" must be a non-empty string.`);
      }
      if (containsCredentialsOrSecrets(c.type.trim(), secrets)) {
        throw new Error(
          `${label} (${safeId}) "type" appears to contain credentials or configured API keys; remove sensitive values before running.`,
        );
      }
    }
    if (c.domain !== undefined) {
      if (mode !== "decide") {
        throw new Error(`${label} (${safeId}) "domain" is only supported when mode is "decide".`);
      }
      if (typeof c.domain !== "string" || !c.domain.trim()) {
        throw new Error(`${label} (${safeId}) "domain" must be a non-empty string.`);
      }
      if (containsCredentialsOrSecrets(c.domain.trim(), secrets)) {
        throw new Error(
          `${label} (${safeId}) "domain" appears to contain credentials or configured API keys; remove sensitive values before running.`,
        );
      }
    }
    if (c.decisions !== undefined) {
      if (mode !== "decide") {
        throw new Error(`${label} (${safeId}) "decisions" is only supported when mode is "decide".`);
      }
      try {
        validateDecisionsRubric(c.decisions, `${label} (${safeId}) decisions`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        throw new Error(sanitizeErrorString(msg, secrets, 180) || `${label} (${safeId}) invalid "decisions" rubric.`);
      }
      if (objectContainsCredentials(c.decisions, secrets)) {
        throw new Error(
          `${label} (${safeId}) "decisions" appears to contain credentials or configured API keys; remove sensitive values before running.`,
        );
      }
    }
    const effectiveNumResults = c.numResults ?? (mode === "decide" ? 6 : 5);
    if (c.numResults !== undefined && (!Number.isInteger(c.numResults) || c.numResults < 1 || c.numResults > 20)) {
      throw new Error(`${label} (${safeId}) numResults must be an integer between 1 and 20.`);
    }
    if (c.minResults !== undefined && (!Number.isInteger(c.minResults) || c.minResults < 0 || c.minResults > 20)) {
      throw new Error(`${label} (${safeId}) minResults must be an integer between 0 and 20.`);
    }
    if (c.minResults !== undefined && c.minResults > effectiveNumResults) {
      throw new Error(`${label} (${safeId}) minResults (${c.minResults}) cannot exceed numResults (${effectiveNumResults}).`);
    }
    const hasSnapshotAsOf = c.snapshotAsOf !== undefined;
    const hasSnapshotDaysAgo = c.snapshotDaysAgo !== undefined;
    if (mode !== "snapshot" && (hasSnapshotAsOf || hasSnapshotDaysAgo)) {
      throw new Error(`${label} (${safeId}) snapshotAsOf/snapshotDaysAgo are only supported when mode is "snapshot".`);
    }
    if (mode === "snapshot" && hasSnapshotAsOf && hasSnapshotDaysAgo) {
      throw new Error(
        `${label} (${safeId}) with mode "snapshot" cannot set both snapshotAsOf and snapshotDaysAgo; provide exactly one.`,
      );
    }
    if (hasSnapshotAsOf) {
      try {
        validateIsoDate(c.snapshotAsOf, `${label} snapshotAsOf`, { allowFuture: false, todayUtc: ctx.todayUtc });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? "");
        throw new Error(sanitizeErrorString(msg, secrets, 160) || `${label} snapshotAsOf must be a valid YYYY-MM-DD date.`);
      }
    }
    if (hasSnapshotDaysAgo) {
      resolveDaysAgoUtc(c.snapshotDaysAgo, ctx.todayUtc);
    }
    if (mode === "snapshot" && !hasSnapshotAsOf && !hasSnapshotDaysAgo) {
      throw new Error(`${label} (${safeId}) with mode "snapshot" requires snapshotAsOf or snapshotDaysAgo.`);
    }
    for (const arrKey of ["expectedDomains", "expectedAnyDomain", "expectedKeywords"]) {
      if (c[arrKey] !== undefined) {
        if (!Array.isArray(c[arrKey]) || c[arrKey].some((v) => typeof v !== "string" || !v.trim())) {
          throw new Error(`${label} (${safeId}) "${arrKey}" must be an array of non-empty strings.`);
        }
        if (c[arrKey].some((v) => containsCredentialsOrSecrets(v.trim(), secrets))) {
          throw new Error(
            `${label} (${safeId}) "${arrKey}" appears to contain credentials or configured API keys; remove sensitive values before running.`,
          );
        }
      }
    }
    if (c.expectedDecisions !== undefined) {
      validateDecisionRules(c.expectedDecisions, `${label} (${safeId})`, secrets);
      if (mode !== "decide" && Object.keys(c.expectedDecisions).length > 0) {
        throw new Error(`${label} (${safeId}) "expectedDecisions" is only supported when mode is "decide".`);
      }
    }
  }
}

export function validateSafeJudgeConfig(gateway, env = process.env, { requireKey = true } = {}) {
  const effGateway = gateway === "neon" ? "neon" : "openai";
  const secrets = collectConfiguredSecrets(env);
  const probeEnv = requireKey
    ? env
    : effGateway === "neon"
      ? { ...env, NEON_AI_GATEWAY_KEY: env?.NEON_AI_GATEWAY_KEY?.trim() || "probe" }
      : { ...env, OPENAI_API_KEY: env?.OPENAI_API_KEY?.trim() || "probe" };
  try {
    const envName = effGateway === "neon" ? "NEON_AI_GATEWAY_URL" : "OPENAI_BASE_URL";
    const rawConfiguredUrl = effGateway === "neon" ? env?.NEON_AI_GATEWAY_URL?.trim() : env?.OPENAI_BASE_URL?.trim();
    if (rawConfiguredUrl && (rawConfiguredUrl.includes("?") || rawConfiguredUrl.includes("#"))) {
      throw new Error(`Invalid ${envName}: query strings and fragments are not allowed in base URLs.`);
    }
    const cfg = resolveAiProviderConfig(effGateway, probeEnv);
    if (cfg?.baseUrl) {
      const parsed = new URL(cfg.baseUrl);
      if (parsed.search || parsed.hash || cfg.baseUrl.includes("?") || cfg.baseUrl.includes("#")) {
        throw new Error(`Invalid ${envName}: query strings and fragments are not allowed in base URLs.`);
      }
    }
    return cfg;
  } catch (err) {
    const envName = effGateway === "neon" ? "NEON_AI_GATEWAY_URL" : "OPENAI_BASE_URL";
    const rawErr = err instanceof Error ? err.message : String(err);
    // Never echo raw endpoint URLs in case credentials were embedded in a malformed URL.
    const safeErr =
      rawErr.includes("://") || rawErr.includes("@")
        ? `Invalid ${envName}. Expected a valid https:// URL without embedded credentials.`
        : sanitizeErrorText(rawErr, secrets);
    throw new Error(safeErr);
  }
}

export function sanitizeBenchDisplayText(rawText, env = process.env, maxLen = 240) {
  return sanitizeMarkupAndSecrets(rawText, collectConfiguredSecrets(env), maxLen, 4096);
}

export function sanitizeValidatedQueryDisplay(rawText, env = process.env, maxLen = 240) {
  // Display helper for already-validated queries (--list): strips HTML, scrubs credential URIs, configured secrets,
  // and known key prefixes without applying broad prose patterns to ordinary words like "Basic TypeScript".
  const secrets = collectConfiguredSecrets(env);
  const bounded = String(rawText ?? "").slice(0, 4096);
  const tagStripped = stripKnownHtmlTags(bounded, 4096);
  const withoutCredUris = sanitizeEmbeddedUris(tagStripped, secrets);
  const clean = redactAllSecrets(withoutCredUris, secrets)
    .replace(KNOWN_KEY_PREFIX_RE, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

export function validateBenchModel(rawModel, env = process.env) {
  const trimmed = String(rawModel ?? "").trim();
  if (!trimmed || trimmed.length > 128 || /\s/.test(trimmed) || trimmed.includes("://") || trimmed.includes("//")) {
    throw new Error("Invalid --model: expected a plain model identifier without whitespace, URLs, or credentials.");
  }
  const sanitized = sanitizeBenchDisplayText(trimmed, env, 128);
  if (sanitized !== trimmed) {
    throw new Error("Invalid --model: model identifier cannot contain credentials or configured API keys.");
  }
  return trimmed;
}

function summarizeProviderCaseSupport(suite, providerId) {
  const spec = BENCH_PROVIDERS[providerId];
  let coreQueries = 0;
  let capabilityQueries = 0;
  let unsupportedCases = 0;
  for (const c of suite.cases) {
    const mode = c.mode === undefined ? "search" : c.mode;
    if (mode === "search") {
      coreQueries++;
    } else if ((mode === "snapshot" && spec.capabilities.snapshot) || (mode === "decide" && spec.capabilities.decisions)) {
      capabilityQueries++;
    } else {
      unsupportedCases++;
    }
  }
  return {
    coreQueries,
    capabilityQueries,
    unsupportedCases,
    totalSearchCalls: coreQueries + capabilityQueries,
  };
}

export function buildBenchPlan(suite, { providers, judgeMode = null, gateway = null, api = null, model = null } = {}, env = process.env) {
  validateBenchSuite(suite, { env });
  const selectedIds = resolveSelectedBenchProviders(providers, env, { requireKeys: false });
  const providerPlans = selectedIds.map((id) => {
    const spec = BENCH_PROVIDERS[id];
    const counts = summarizeProviderCaseSupport(suite, id);
    return {
      id,
      label: spec.label,
      envVar: spec.envVar,
      configured: Boolean(env?.[spec.envVar]?.trim()),
      ...counts,
      estimatedJudgeCalls: judgeMode ? counts.totalSearchCalls : 0,
    };
  });

  let judgePlan = null;
  const missingEnvVars = providerPlans.filter((p) => !p.configured).map((p) => p.envVar);
  const unsupportedProviders = providerPlans.filter((p) => p.totalSearchCalls === 0).map((p) => p.id);
  const invalidEndpoints = [];
  for (const p of providerPlans) {
    try {
      resolveProviderBaseUrl(p.id, env);
    } catch (err) {
      invalidEndpoints.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (judgeMode) {
    const effGateway = gateway || (judgeMode === "neon" ? "neon" : "openai");
    const judgeConfigured =
      effGateway === "neon"
        ? Boolean(env?.NEON_AI_GATEWAY_URL?.trim() && env?.NEON_AI_GATEWAY_KEY?.trim())
        : Boolean(env?.OPENAI_API_KEY?.trim());
    const judgeEnvHint = effGateway === "neon" ? "NEON_AI_GATEWAY_URL + NEON_AI_GATEWAY_KEY" : "OPENAI_API_KEY";
    if (!judgeConfigured) {
      missingEnvVars.push(judgeEnvHint);
    }
    // Validate configured judge endpoint URLs up front (even if key is missing, validate custom base URL when set).
    const hasJudgeUrl =
      effGateway === "neon"
        ? Boolean(env?.NEON_AI_GATEWAY_URL?.trim())
        : Boolean(env?.OPENAI_BASE_URL?.trim());
    if (judgeConfigured || hasJudgeUrl) {
      try {
        validateSafeJudgeConfig(effGateway, env, { requireKey: false });
      } catch (err) {
        invalidEndpoints.push(err instanceof Error ? err.message : String(err));
      }
    }
    judgePlan = {
      mode: judgeMode,
      gateway: effGateway,
      api: api || (effGateway === "neon" ? "chat" : "responses"),
      model: model ? sanitizeBenchDisplayText(model, env, 128) : model,
      envVar: judgeEnvHint,
      configured: judgeConfigured,
    };
  }

  return {
    suite: sanitizeBenchDisplayText(suite.name || "AI Agent Search API Benchmark", env, 200),
    totalCases: suite.cases.length,
    ready:
      missingEnvVars.length === 0 &&
      unsupportedProviders.length === 0 &&
      invalidEndpoints.length === 0,
    missingEnvVars,
    unsupportedProviders,
    invalidEndpoints,
    judge: judgePlan,
    providers: providerPlans,
    totalSearchCalls: providerPlans.reduce((s, p) => s + p.totalSearchCalls, 0),
    totalJudgeCalls: providerPlans.reduce((s, p) => s + p.estimatedJudgeCalls, 0),
  };
}

async function fetchJsonStrict(url, init, secrets, providerLabel, fetchImpl, timeoutMs) {
  let res;
  let raw;
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    raw = await readBoundedText(res);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    const safeMsg = sanitizeErrorText(msg, secrets);
    throw new Error(`${providerLabel} request failed${safeMsg ? `: ${safeMsg}` : "."}`);
  }
  let body = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    // When body parsed as JSON, extract ONLY allowlisted safe error fields — never fall back to raw JSON text.
    const safeDetail =
      isPlainObject(body) || Array.isArray(body)
        ? extractSafeErrorDetail(body, secrets)
        : sanitizeErrorText(raw || "", secrets);
    throw new Error(`${providerLabel} API HTTP ${res.status}${safeDetail ? `: ${safeDetail}` : ""}`);
  }
  if (!body || typeof body !== "object") {
    throw new Error(`${providerLabel} returned non-JSON response.`);
  }
  return body;
}

function normalizeItems(items, limit, secrets = []) {
  // Enforce the top-N rank cutoff BEFORE skipping invalid entries so a malformed item at rank 1
  // never promotes an out-of-cutoff item into the scored result set.
  const sliced = Array.isArray(items) ? items.slice(0, limit) : [];
  const normalized = [];
  for (let rankIdx = 0; rankIdx < sliced.length; rankIdx++) {
    const item = sliced[rankIdx];
    if (!item || typeof item.url !== "string" || !item.url.trim()) continue;
    const safeUrl = sanitizeResultUrl(item.url, secrets);
    if (!safeUrl) continue;
    const title = sanitizeText(item.title || "", secrets, 500);
    const excerpt = sanitizeText(item.excerpt || "", secrets, MAX_BENCH_EXCERPT_CHARS);
    // Keep tag-stripped pre-scrub text and original 1-based rank in a module-private WeakMap strictly in memory
    // so ordinary prose never false-fails assertions, judge sampling never promotes rank 6+ into top 5,
    // and reports/JSON/spreads/inspect receive ONLY the scrubbed fields.
    const rawTitle = normalizePlainText(item.title || "", 500);
    const rawExcerpt = normalizePlainText(item.excerpt || "", MAX_BENCH_EXCERPT_CHARS);
    const entry = {
      url: safeUrl,
      title,
      excerpt,
      publishedDate:
        typeof item.publishedDate === "string" && item.publishedDate.trim()
          ? sanitizeText(item.publishedDate.trim(), secrets, 64)
          : null,
    };
    RAW_METRICS_MAP.set(entry, {
      corpus: `${rawTitle} ${rawExcerpt}`,
      excerptChars: rawExcerpt.length,
      originalRank: rankIdx + 1,
    });
    normalized.push(entry);
  }
  return normalized;
}

function rawExaExcerpt(result) {
  if (Array.isArray(result?.highlights) && result.highlights.length) {
    return result.highlights.join(" ... ");
  }
  return result?.summary || result?.text || "";
}

export async function runProviderQuery(providerId, testCase, ctx = {}) {
  const env = ctx.env ?? process.env;
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const spec = BENCH_PROVIDERS[providerId];
  const apiKey = env?.[spec.envVar]?.trim();
  if (!apiKey) {
    throw new Error(`Missing ${spec.envVar} for provider "${providerId}".`);
  }
  const baseUrl = resolveProviderBaseUrl(providerId, env);
  const secrets = collectConfiguredSecrets(env);
  const mode = testCase.mode === undefined ? "search" : testCase.mode;
  const numResults = testCase.numResults ?? (mode === "decide" ? 6 : 5);

  if (mode === "snapshot" && !spec.capabilities.snapshot) {
    return { supported: false, results: [], answers: null, costDollars: null };
  }
  if (mode === "decide" && !spec.capabilities.decisions) {
    return { supported: false, results: [], answers: null, costDollars: null };
  }

  if (providerId === "exa") {
    const exaCtx = { ...ctx, apiKey, baseUrl, fetchImpl };
    if (mode === "decide") {
      const res = await exaDecide(
        testCase.query,
        {
          numResults,
          type: testCase.type ?? "auto",
          domain: testCase.domain,
          decisions: testCase.decisions,
        },
        exaCtx,
      );
      const results = normalizeItems(
        (res.results ?? []).map((r) => ({
          url: r.url || r.id,
          title: r.title || "",
          excerpt: rawExaExcerpt(r),
          publishedDate: r.publishedDate ?? null,
        })),
        numResults,
        secrets,
      );
      return {
        supported: true,
        results,
        answers: res.answers ?? null,
        costDollars: typeof res.costDollars?.total === "number" ? res.costDollars.total : null,
      };
    }

    const snapshotAsOf =
      mode === "snapshot"
        ? (testCase.snapshotAsOf ?? resolveDaysAgoUtc(testCase.snapshotDaysAgo, ctx.todayUtc))
        : undefined;
    const res = await exaSearch(
      testCase.query,
      {
        numResults,
        type: testCase.type ?? "auto",
        snapshotAsOf,
        highlights: true,
      },
      exaCtx,
    );
    const results = normalizeItems(
      (res.results ?? []).map((r) => ({
        url: r.url || r.id,
        title: r.title || "",
        excerpt: rawExaExcerpt(r),
        publishedDate: r.publishedDate ?? null,
      })),
      numResults,
      secrets,
    );
    return {
      supported: true,
      results,
      answers: null,
      costDollars: typeof res.costDollars?.total === "number" ? res.costDollars.total : null,
    };
  }

  if (providerId === "tavily") {
    const data = await fetchJsonStrict(
      `${baseUrl}/search`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "heyalgo-cli-bench",
        },
        body: JSON.stringify({
          query: testCase.query,
          max_results: numResults,
          search_depth: "basic",
          include_answer: false,
          include_raw_content: false,
        }),
      },
      secrets,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    if (!isPlainObject(data) || data.error || !Array.isArray(data.results)) {
      const errDetail = data?.error ? sanitizeErrorText(data.error, secrets) : 'missing "results" array';
      throw new Error(`${spec.label} returned invalid response: ${errDetail}`);
    }
    return {
      supported: true,
      results: normalizeItems(
        data.results.map((r) => ({
          url: r?.url,
          title: r?.title,
          excerpt: r?.content || r?.raw_content || "",
          publishedDate: r?.published_date ?? null,
        })),
        numResults,
        secrets,
      ),
      answers: null,
      costDollars: null,
    };
  }

  if (providerId === "brave") {
    const qs = new URLSearchParams({
      q: testCase.query,
      count: String(numResults),
      text_decorations: "false",
    });
    const data = await fetchJsonStrict(
      `${baseUrl}/res/v1/web/search?${qs.toString()}`,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey,
          "User-Agent": "heyalgo-cli-bench",
        },
      },
      secrets,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    if (
      !isPlainObject(data) ||
      data.error ||
      data.type !== "search" ||
      !isPlainObject(data.query) ||
      (data.web !== undefined && (!isPlainObject(data.web) || !Array.isArray(data.web.results)))
    ) {
      const errDetail = data?.error || data?.message
        ? sanitizeErrorText(data.error || data.message, secrets)
        : 'unrecognized Brave Search response envelope (expected type="search" and query object)';
      throw new Error(`${spec.label} returned invalid response: ${errDetail}`);
    }
    const rawItems = Array.isArray(data?.web?.results) ? data.web.results : [];
    return {
      supported: true,
      results: normalizeItems(
        rawItems.map((r) => ({
          url: r?.url,
          title: r?.title,
          excerpt: [r?.description, ...(Array.isArray(r?.extra_snippets) ? r.extra_snippets : [])]
            .filter(Boolean)
            .join(" "),
          publishedDate: r?.page_age ?? r?.age ?? null,
        })),
        numResults,
        secrets,
      ),
      answers: null,
      costDollars: null,
    };
  }

  if (providerId === "serper") {
    const data = await fetchJsonStrict(
      `${baseUrl}/search`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-KEY": apiKey,
          "User-Agent": "heyalgo-cli-bench",
        },
        body: JSON.stringify({
          q: testCase.query,
          num: numResults,
        }),
      },
      secrets,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    if (
      !isPlainObject(data) ||
      data.error ||
      (typeof data.statusCode === "number" && data.statusCode >= 400) ||
      (data.organic !== undefined && !Array.isArray(data.organic)) ||
      (data.organic === undefined && !isPlainObject(data.searchParameters))
    ) {
      const errDetail = data?.error || data?.message
        ? sanitizeErrorText(data.error || data.message, secrets)
        : 'unrecognized Serper response envelope (expected "organic" array or "searchParameters")';
      throw new Error(`${spec.label} returned invalid response: ${errDetail}`);
    }
    const rawItems = Array.isArray(data.organic) ? data.organic : [];
    return {
      supported: true,
      results: normalizeItems(
        rawItems.map((r) => ({
          url: r?.link || r?.url,
          title: r?.title,
          excerpt: r?.snippet || "",
          publishedDate: r?.date ?? null,
        })),
        numResults,
        secrets,
      ),
      answers: null,
      costDollars: null,
    };
  }

  if (providerId === "firecrawl") {
    const data = await fetchJsonStrict(
      `${baseUrl}/v2/search`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "heyalgo-cli-bench",
        },
        body: JSON.stringify({
          query: testCase.query,
          limit: numResults,
        }),
      },
      secrets,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    if (!isPlainObject(data) || data.success === false || data.error) {
      const errDetail = sanitizeErrorText(data?.error || data?.message || "API returned success=false", secrets);
      throw new Error(`${spec.label} returned API error: ${errDetail}`);
    }
    const rawItems = Array.isArray(data.data)
      ? data.data
      : Array.isArray(data?.data?.web)
        ? data.data.web
        : null;
    if (rawItems === null) {
      throw new Error(`${spec.label} returned malformed response: missing "data" array.`);
    }
    return {
      supported: true,
      results: normalizeItems(
        rawItems.map((r) => ({
          url: r?.url || r?.metadata?.sourceURL,
          title: r?.title || r?.metadata?.title || "",
          excerpt: r?.markdown || r?.description || r?.metadata?.description || "",
          publishedDate: r?.metadata?.publishedTime ?? null,
        })),
        numResults,
        secrets,
      ),
      answers: null,
      costDollars: null,
    };
  }

  if (providerId === "perplexity") {
    const data = await fetchJsonStrict(
      `${baseUrl}/search`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "heyalgo-cli-bench",
        },
        body: JSON.stringify({
          query: testCase.query,
          max_results: numResults,
        }),
      },
      secrets,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    if (!isPlainObject(data) || data.error || !Array.isArray(data.results)) {
      const errDetail = data?.error ? sanitizeErrorText(data.error, secrets) : 'missing "results" array';
      throw new Error(`${spec.label} returned invalid response: ${errDetail}`);
    }
    return {
      supported: true,
      results: normalizeItems(
        data.results.map((r) => ({
          url: r?.url,
          title: r?.title,
          excerpt: r?.snippet || "",
          publishedDate: r?.date ?? r?.last_updated ?? null,
        })),
        numResults,
        secrets,
      ),
      answers: null,
      costDollars: null,
    };
  }

  throw new Error(`Unsupported benchmark provider "${providerId}".`);
}

export function evaluateCaseAssertions(testCase, results, answers, secrets = []) {
  const failures = [];
  const minResults = testCase.minResults ?? 1;
  if (results.length < minResults) {
    failures.push(`Expected >= ${minResults} result(s), got ${results.length}.`);
  }

  let domainMatched = null;
  if (Array.isArray(testCase.expectedDomains) && testCase.expectedDomains.length > 0) {
    let allHit = true;
    for (const domain of testCase.expectedDomains) {
      const hit = results.some((r) => matchesDomain(r.url, domain));
      if (!hit) {
        allHit = false;
        const safeDomain = sanitizeErrorString(domain, secrets, 120);
        failures.push(`Expected domain "${safeDomain}" not found in top ${results.length} results.`);
      }
    }
    domainMatched = allHit;
  }

  if (Array.isArray(testCase.expectedAnyDomain) && testCase.expectedAnyDomain.length > 0) {
    const hit = testCase.expectedAnyDomain.some((domain) => results.some((r) => matchesDomain(r.url, domain)));
    if (!hit) {
      const safeDomains = testCase.expectedAnyDomain.map((d) => sanitizeErrorString(d, secrets, 80)).join(", ");
      failures.push(
        `None of expected domains [${safeDomains}] found in top ${results.length} results.`,
      );
    }
    domainMatched = domainMatched === null ? hit : domainMatched && hit;
  }

  let keywordMatched = null;
  if (Array.isArray(testCase.expectedKeywords) && testCase.expectedKeywords.length > 0) {
    const corpus = results
      .map((r) => RAW_METRICS_MAP.get(r)?.corpus ?? `${r.title} ${r.excerpt}`)
      .join("\n")
      .toLowerCase();
    let allKw = true;
    for (const kw of testCase.expectedKeywords) {
      if (!corpus.includes(String(kw).toLowerCase())) {
        allKw = false;
        const safeKw = sanitizeErrorString(kw, secrets, 120);
        failures.push(`Expected keyword "${safeKw}" not found in returned titles/snippets.`);
      }
    }
    keywordMatched = allKw;
  }

  if (testCase.expectedDecisions && isPlainObject(testCase.expectedDecisions)) {
    const ansObj = isPlainObject(answers) ? answers : {};
    for (const [qKey, rule] of Object.entries(testCase.expectedDecisions)) {
      const safeQKey = sanitizeErrorString(qKey, secrets, 80);
      const ans = Object.hasOwn(ansObj, qKey) ? ansObj[qKey] : undefined;
      if (!ans) {
        failures.push(`Missing decision answer for "${safeQKey}".`);
        continue;
      }
      if (ans.type === "refusal") {
        failures.push(`Decision "${safeQKey}" returned refusal.`);
        continue;
      }
      if (rule.choice !== undefined && ans.choice !== rule.choice) {
        const safeExpectedChoice = sanitizeErrorString(String(rule.choice), secrets, 60);
        const safeChoice =
          typeof ans.choice === "string"
            ? sanitizeErrorString(ans.choice, secrets, 60)
            : ans.choice === null || ans.choice === undefined
              ? "missing"
              : "non-string";
        failures.push(`Decision "${safeQKey}" expected choice "${safeExpectedChoice}", got "${safeChoice}".`);
      }
      const noulNumeric = typeof ans.noul === "number" && Number.isFinite(ans.noul) ? ans.noul : null;
      const noulValid = noulNumeric !== null && noulNumeric >= 0 && noulNumeric <= 1 ? noulNumeric : null;
      const noulDisplay =
        noulNumeric === null ? "non-numeric" : noulValid === null ? `out-of-range (${noulNumeric})` : String(noulValid);
      const scoreVal = typeof ans.score === "number" && Number.isFinite(ans.score) && ans.score >= 0 ? ans.score : null;
      if (rule.minNoul !== undefined && !(noulValid !== null && noulValid >= rule.minNoul)) {
        failures.push(`Decision "${safeQKey}" expected noul >= ${rule.minNoul}, got ${noulDisplay}.`);
      }
      if (rule.maxNoul !== undefined && !(noulValid !== null && noulValid <= rule.maxNoul)) {
        failures.push(`Decision "${safeQKey}" expected noul <= ${rule.maxNoul}, got ${noulDisplay}.`);
      }
      if (rule.minScore !== undefined && !(scoreVal !== null && scoreVal >= rule.minScore)) {
        failures.push(`Decision "${safeQKey}" expected score >= ${rule.minScore}, got ${scoreVal ?? "non-numeric"}.`);
      }
      if (rule.maxScore !== undefined && !(scoreVal !== null && scoreVal <= rule.maxScore)) {
        failures.push(`Decision "${safeQKey}" expected score <= ${rule.maxScore}, got ${scoreVal ?? "non-numeric"}.`);
      }
    }
  }

  return { failures, domainMatched, keywordMatched };
}

export async function runSearchBenchmark(suite, opts = {}, ctx = {}) {
  validateBenchSuite(suite, ctx);
  const env = ctx.env ?? process.env;
  const now = ctx.now ?? (() => Date.now());
  const selectedIds = resolveSelectedBenchProviders(opts.providers, env);
  const secrets = collectConfiguredSecrets(env);
  const judgingRequested = typeof ctx.judgeCase === "function";

  // Pre-validate base URLs and supported-case coverage up front so unrunnable plans fail BEFORE any paid API calls.
  for (const providerId of selectedIds) {
    resolveProviderBaseUrl(providerId, env);
  }
  const unsupportedProviders = selectedIds.filter(
    (providerId) => summarizeProviderCaseSupport(suite, providerId).totalSearchCalls === 0,
  );
  if (unsupportedProviders.length > 0) {
    throw new Error(
      `Selected provider(s) [${unsupportedProviders.join(", ")}] cannot evaluate any case in this suite (0 supported cases). Remove them via --providers or add mode: "search" cases.`,
    );
  }

  const providerSummaries = [];

  for (const providerId of selectedIds) {
    const spec = BENCH_PROVIDERS[providerId];
    const caseResults = [];

    for (let i = 0; i < suite.cases.length; i++) {
      const testCase = suite.cases[i];
      const rawId = typeof testCase.id === "string" && testCase.id.trim() ? testCase.id.trim() : `case-${i + 1}`;
      const mode = testCase.mode === undefined ? "search" : testCase.mode;
      const safeId = sanitizeMarkupAndSecrets(rawId, secrets, 120, 4096) || `case-${i + 1}`;
      const safeCategory = sanitizeMarkupAndSecrets(testCase.category || mode, secrets, 120, 4096) || mode;
      const started = now();

      let outcome = null;
      let errored = false;
      let errorMsg = null;
      try {
        outcome = await runProviderQuery(providerId, testCase, ctx);
      } catch (err) {
        errored = true;
        const rawErr = err instanceof Error ? err.message : String(err ?? "");
        errorMsg = sanitizeErrorText(rawErr, secrets, 300) || "Provider request failed.";
      }
      const latencyMs = Math.max(0, now() - started);

      if (!errored && outcome && outcome.supported === false) {
        caseResults.push({
          id: safeId,
          category: safeCategory,
          mode,
          status: "unsupported",
          errored: false,
          passed: null,
          latencyMs: null,
          resultCount: 0,
          avgExcerptChars: 0,
          domainMatched: null,
          keywordMatched: null,
          costDollars: null,
          sampleUrls: [],
          failures: [],
        });
        continue;
      }

      const hasDomainAssertion =
        (Array.isArray(testCase.expectedDomains) && testCase.expectedDomains.length > 0) ||
        (Array.isArray(testCase.expectedAnyDomain) && testCase.expectedAnyDomain.length > 0);
      const hasKeywordAssertion = Array.isArray(testCase.expectedKeywords) && testCase.expectedKeywords.length > 0;
      const results = outcome?.results ?? [];
      const evalMetrics = errored
        ? {
            failures: [errorMsg],
            domainMatched: hasDomainAssertion ? false : null,
            keywordMatched: hasKeywordAssertion ? false : null,
          }
        : evaluateCaseAssertions(testCase, results, outcome?.answers, secrets);
      const failures = evalMetrics.failures;
      const passed = failures.length === 0;
      const totalExcerptChars = results.reduce(
        (sum, r) => sum + (RAW_METRICS_MAP.get(r)?.excerptChars ?? (r.excerpt?.length || 0)),
        0,
      );
      const avgExcerptChars = results.length ? Math.round(totalExcerptChars / results.length) : 0;

      const entry = {
        id: safeId,
        category: safeCategory,
        mode,
        status: passed ? "pass" : "fail",
        errored,
        passed,
        latencyMs: errored ? null : latencyMs,
        resultCount: results.length,
        avgExcerptChars,
        domainMatched: evalMetrics.domainMatched,
        keywordMatched: evalMetrics.keywordMatched,
        costDollars: outcome?.costDollars ?? null,
        sampleUrls: results.slice(0, 3).map((r) => r.url),
        failures,
      };

      if (judgingRequested && !errored) {
        try {
          // Preserve original 1-based result ranks so an invalid entry at rank 1 never promotes rank 6+ into top-5 judge sampling.
          const sampled = results.filter((r, idx) => (RAW_METRICS_MAP.get(r)?.originalRank ?? idx + 1) <= 5);
          const judgeEvalCase = {
            id: safeId,
            category: safeCategory,
            mode,
            query: testCase.query,
            ...(testCase.minResults !== undefined ? { minResults: testCase.minResults } : {}),
            ...(testCase.numResults !== undefined ? { numResults: testCase.numResults } : {}),
            ...(Array.isArray(testCase.expectedDomains) ? { expectedDomains: testCase.expectedDomains } : {}),
            ...(Array.isArray(testCase.expectedAnyDomain) ? { expectedAnyDomain: testCase.expectedAnyDomain } : {}),
            ...(Array.isArray(testCase.expectedKeywords) ? { expectedKeywords: testCase.expectedKeywords } : {}),
            ...(testCase.snapshotAsOf !== undefined ? { snapshotAsOf: testCase.snapshotAsOf } : {}),
            ...(testCase.snapshotDaysAgo !== undefined ? { snapshotDaysAgo: testCase.snapshotDaysAgo } : {}),
          };
          const judged = await ctx.judgeCase({
            evalCase: judgeEvalCase,
            resultCount: results.length,
            sampleUrls: sampled.map((r) => r.url),
            // Keep index alignment 1:1 with sampleUrls (preserve "" placeholders for empty excerpts).
            sampleSnippets: sampled.map((r) => r.excerpt.slice(0, 240)),
            deterministicPassed: passed,
          });
          const isValidScore = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
          if (!isPlainObject(judged) || !isValidScore(judged.overall)) {
            entry.judge = {
              error: "Judge returned an invalid or incomplete overall score (expected finite 0-100).",
            };
          } else {
            // Allowlist and sanitize persisted judge fields so raw extra properties or echoed secrets never reach output.
            entry.judge = {
              ...(typeof judged.provider === "string" && judged.provider.trim()
                ? { provider: sanitizeErrorString(judged.provider, secrets, 60) }
                : {}),
              ...(typeof judged.api === "string" && judged.api.trim()
                ? { api: sanitizeErrorString(judged.api, secrets, 40) }
                : {}),
              ...(typeof judged.model === "string" && judged.model.trim()
                ? { model: sanitizeErrorString(judged.model, secrets, 100) }
                : {}),
              overall: Number(judged.overall.toFixed(1)),
              ...(isValidScore(judged.relevance) ? { relevance: Number(judged.relevance.toFixed(1)) } : {}),
              ...(isValidScore(judged.freshness) ? { freshness: Number(judged.freshness.toFixed(1)) } : {}),
              ...(isValidScore(judged.actionability)
                ? { actionability: Number(judged.actionability.toFixed(1)) }
                : {}),
              ...(typeof judged.rationale === "string" && judged.rationale.trim()
                ? { rationale: sanitizeErrorString(judged.rationale, secrets, 400) }
                : {}),
            };
          }
        } catch (judgeErr) {
          const rawMsg = judgeErr instanceof Error ? judgeErr.message : String(judgeErr ?? "");
          entry.judge = {
            error: sanitizeErrorText(rawMsg.trim(), secrets) || "Judge invocation failed.",
          };
        }
      }

      caseResults.push(entry);
    }

    const evaluated = caseResults.filter((c) => c.status !== "unsupported");
    const coreCases = caseResults.filter((c) => c.mode === "search" && c.status !== "unsupported");
    const capabilityEvaluated = caseResults.filter((c) => c.mode !== "search" && c.status !== "unsupported");
    const capabilityUnsupported = caseResults.filter((c) => c.mode !== "search" && c.status === "unsupported");

    const corePassed = coreCases.filter((c) => c.passed).length;
    const coreErroredCount = coreCases.filter((c) => c.errored).length;
    const capabilityErroredCount = capabilityEvaluated.filter((c) => c.errored).length;
    const totalPassed = evaluated.filter((c) => c.passed).length;
    const totalFailed = evaluated.filter((c) => !c.passed).length;
    const erroredCount = evaluated.filter((c) => c.errored).length;

    // Head-to-head metrics strictly use coreCases (identical queries across all providers)
    // and exclude errored HTTP calls from latency percentiles so instant 401/429s never appear "fastest".
    const coreLatencies = coreCases
      .filter((c) => !c.errored && typeof c.latencyMs === "number")
      .map((c) => c.latencyMs)
      .sort((a, b) => a - b);
    const avgLatencyMs = coreLatencies.length
      ? Math.round(coreLatencies.reduce((a, b) => a + b, 0) / coreLatencies.length)
      : null;

    const coreDomainChecks = coreCases.filter((c) => c.domainMatched !== null);
    const domainHitRate = coreDomainChecks.length
      ? Number((coreDomainChecks.filter((c) => c.domainMatched).length / coreDomainChecks.length).toFixed(4))
      : null;

    const coreExcerptSamples = coreCases.filter((c) => !c.errored && c.resultCount > 0).map((c) => c.avgExcerptChars);
    const avgExcerptChars = coreExcerptSamples.length
      ? Math.round(coreExcerptSamples.reduce((a, b) => a + b, 0) / coreExcerptSamples.length)
      : 0;

    const coreJudgeExpected = judgingRequested ? coreCases.filter((c) => !c.errored).length : 0;
    const coreJudgeScores = coreCases
      .map((c) => c.judge?.overall)
      .filter((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 100);
    const coreJudgeFailedCount = judgingRequested
      ? coreCases.filter((c) => !c.errored && Boolean(c.judge?.error)).length
      : 0;
    const avgJudgeScore = coreJudgeScores.length
      ? Number((coreJudgeScores.reduce((a, b) => a + b, 0) / coreJudgeScores.length).toFixed(1))
      : null;

    const allJudgeExpected = judgingRequested ? evaluated.filter((c) => !c.errored).length : 0;
    const allJudgeGraded = evaluated.filter(
      (c) => !c.errored && typeof c.judge?.overall === "number" && Number.isFinite(c.judge.overall) && c.judge.overall >= 0 && c.judge.overall <= 100,
    ).length;
    const judgeFailedCount = judgingRequested ? Math.max(0, allJudgeExpected - allJudgeGraded) : 0;
    const capabilityJudgeFailedCount = judgingRequested
      ? capabilityEvaluated.filter((c) => !c.errored && Boolean(c.judge?.error)).length
      : 0;

    const capLatencies = capabilityEvaluated
      .filter((c) => !c.errored && typeof c.latencyMs === "number")
      .map((c) => c.latencyMs)
      .sort((a, b) => a - b);
    const capJudgeScores = capabilityEvaluated
      .map((c) => c.judge?.overall)
      .filter((n) => typeof n === "number" && Number.isFinite(n));

    const knownCosts = evaluated.map((c) => c.costDollars).filter((n) => typeof n === "number");
    const totalCostDollars =
      knownCosts.length > 0 && knownCosts.length === evaluated.length
        ? Number(knownCosts.reduce((a, b) => a + b, 0).toFixed(6))
        : null;

    providerSummaries.push({
      provider: providerId,
      label: spec.label,
      envVar: spec.envVar,
      capabilities: spec.capabilities,
      evaluatedCases: evaluated.length,
      passed: totalPassed,
      failed: totalFailed,
      erroredCount,
      unsupported: caseResults.filter((c) => c.status === "unsupported").length,
      coreTotal: coreCases.length,
      corePassed,
      coreErroredCount,
      corePassRate: coreCases.length > 0 ? Number((corePassed / coreCases.length).toFixed(4)) : null,
      capabilityEvaluated: capabilityEvaluated.length,
      capabilityPassed: capabilityEvaluated.filter((c) => c.passed).length,
      capabilityFailed: capabilityEvaluated.filter((c) => !c.passed).length,
      capabilityErroredCount,
      capabilityUnsupported: capabilityUnsupported.length,
      capabilityTotal: capabilityEvaluated.length,
      capabilityMetrics: {
        evaluated: capabilityEvaluated.length,
        passed: capabilityEvaluated.filter((c) => c.passed).length,
        failed: capabilityEvaluated.filter((c) => !c.passed).length,
        unsupported: capabilityUnsupported.length,
        p50LatencyMs: capLatencies.length ? percentile(capLatencies, 50) : null,
        avgJudgeScore: capJudgeScores.length
          ? Number((capJudgeScores.reduce((a, b) => a + b, 0) / capJudgeScores.length).toFixed(1))
          : null,
      },
      domainHitRate,
      avgExcerptChars,
      p50LatencyMs: coreLatencies.length ? percentile(coreLatencies, 50) : null,
      p95LatencyMs: coreLatencies.length ? percentile(coreLatencies, 95) : null,
      avgLatencyMs,
      avgJudgeScore,
      coreJudgeGraded: coreJudgeScores.length,
      coreJudgeExpected,
      coreJudgeFailedCount,
      capabilityJudgeFailedCount,
      judgeGradedCount: allJudgeGraded,
      judgeExpectedCount: allJudgeExpected,
      judgeFailedCount,
      totalCostDollars,
      cases: caseResults,
    });
  }

  const totalFailedAcrossProviders = providerSummaries.reduce((sum, p) => sum + p.failed, 0);
  const totalJudgeFailedAcrossProviders = providerSummaries.reduce((sum, p) => sum + p.judgeFailedCount, 0);
  const anyProviderUnevaluated = providerSummaries.some((p) => p.evaluatedCases === 0);

  return {
    suite: sanitizeMarkupAndSecrets(suite.name || "AI Agent Search API Benchmark", secrets, 200, 4096),
    description: sanitizeMarkupAndSecrets(suite.description || "", secrets, 400, 4096),
    excerptNormalizationCapChars: MAX_BENCH_EXCERPT_CHARS,
    totalCases: suite.cases.length,
    coreCaseCount: suite.cases.filter((c) => (c.mode === undefined ? "search" : c.mode) === "search").length,
    capabilityCaseCount: suite.cases.filter((c) => (c.mode === undefined ? "search" : c.mode) !== "search").length,
    providers: providerSummaries,
    totalJudgeFailed: totalJudgeFailedAcrossProviders,
    anyProviderUnevaluated,
    allPassed:
      totalFailedAcrossProviders === 0 &&
      totalJudgeFailedAcrossProviders === 0 &&
      !anyProviderUnevaluated,
  };
}
