import { randomBytes } from "node:crypto";

const DEFAULT_TIMEOUT_MS = 5_000;
const SENSITIVE_ENV_KEY_RE = /(KEY|TOKEN|SECRET|DSN|DATABASE_URL|PASSWORD|AUTH)/i;
const SENSITIVE_FIELD_NAME_RE = /(?:api[_-]?key|private[_-]?key|access[_-]?token|token|secret|password|authorization|auth|session|dsn|cookie|credential)s?$/i;
const MAX_SCRUB_DEPTH = 8;
const MAX_SCRUB_KEYS = 50;

export function parseSentryDsn(rawDsn) {
  if (typeof rawDsn !== "string" || !rawDsn.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawDsn.trim());
  } catch {
    throw new Error("Invalid HEYALGO_SENTRY_DSN: must be a valid URL.");
  }
  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error("Invalid HEYALGO_SENTRY_DSN: must use https://.");
  }
  const publicKey = parsed.username;
  if (!publicKey) {
    throw new Error("Invalid HEYALGO_SENTRY_DSN: missing public key before @.");
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const projectId = segments.pop();
  if (!projectId || !/^\d+$/.test(projectId)) {
    throw new Error("Invalid HEYALGO_SENTRY_DSN: missing numeric project ID.");
  }
  const pathPrefix = segments.length ? `/${segments.join("/")}` : "";
  const publicDsn = `${parsed.protocol}//${publicKey}@${parsed.host}${pathPrefix}/${projectId}`;
  const envelopeUrl = `${parsed.protocol}//${parsed.host}${pathPrefix}/api/${projectId}/envelope/`;
  return {
    dsn: publicDsn,
    publicKey,
    host: parsed.host,
    projectId,
    envelopeUrl,
  };
}

export function resolveSentryConfig(env = process.env) {
  const raw = env?.HEYALGO_SENTRY_DSN?.trim();
  if (!raw) return null;
  return parseSentryDsn(raw);
}

export function redactSecrets(input, env = process.env) {
  let out = String(input ?? "");
  if (env && typeof env === "object") {
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === "string" && v.length >= 6 && SENSITIVE_ENV_KEY_RE.test(k)) {
        out = out.split(v).join(`[REDACTED_${k}]`);
      }
    }
  }
  out = out.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_POSTGRES_URL]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_OPENAI_KEY]");
  out = out.replace(/\bhey_mcp_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_HEYALGO_KEY]");
  return out;
}

export function scrubValue(value, env = process.env, seen = new WeakSet(), depth = 0) {
  if (depth > MAX_SCRUB_DEPTH) return "[TRUNCATED]";
  if (typeof value === "string") return redactSecrets(value, env);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return String(value);
  if (value instanceof Error) {
    return {
      name: redactSecrets(value.name || "Error", env),
      message: redactSecrets(value.message || "", env),
    };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      return value.slice(0, MAX_SCRUB_KEYS).map((item) => scrubValue(item, env, seen, depth + 1));
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      const out = {};
      for (const [k, v] of Object.entries(value).slice(0, MAX_SCRUB_KEYS)) {
        if (SENSITIVE_FIELD_NAME_RE.test(k) && v !== null && v !== undefined) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = scrubValue(v, env, seen, depth + 1);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return redactSecrets(String(value), env);
}

export async function captureSentryException(error, context = {}, ctx = {}) {
  let cfg;
  try {
    cfg = resolveSentryConfig(ctx.env);
  } catch {
    return { sent: false, reason: "invalid_dsn" };
  }
  if (!cfg) return { sent: false, reason: "unconfigured" };

  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const eventId = randomBytes(16).toString("hex");
  const timestamp = Date.now() / 1000;
  const env = ctx.env || process.env;

  const errObj = error instanceof Error ? error : new Error(String(error));
  const scrubbedMessage = redactSecrets(errObj.message || "Unknown error", env);
  const scrubbedExtra =
    context && typeof context === "object" && !Array.isArray(context)
      ? scrubValue(context, env)
      : {};

  const envelopeHeader = JSON.stringify({
    event_id: eventId,
    dsn: cfg.dsn,
    sent_at: new Date().toISOString(),
  });
  const itemHeader = JSON.stringify({ type: "event" });
  const eventPayload = JSON.stringify({
    event_id: eventId,
    timestamp,
    platform: "node",
    level: "error",
    release: ctx.release || "heyalgo-cli",
    environment: env?.HEYALGO_ENV || "cli",
    exception: {
      values: [
        {
          type: errObj.name || "Error",
          value: scrubbedMessage,
        },
      ],
    },
    extra: scrubbedExtra,
  });

  const body = `${envelopeHeader}\n${itemHeader}\n${eventPayload}\n`;

  try {
    const res = await fetchImpl(cfg.envelopeUrl, {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/x-sentry-envelope",
        "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=heyalgo-cli, sentry_key=${cfg.publicKey}`,
      },
      body,
      signal: AbortSignal.timeout(ctx.timeoutMs || DEFAULT_TIMEOUT_MS),
    });
    return { sent: res.ok, status: res.status, eventId };
  } catch {
    return { sent: false, reason: "network_error", eventId };
  }
}
