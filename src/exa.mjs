import { readFileSync } from "node:fs";

export const DEFAULT_EXA_BASE_URL = "https://api.exa.ai";

const VALID_SEARCH_TYPES = new Set(["auto", "fast", "deep", "neural", "lite"]);
const VALID_SNAPSHOT_SEARCH_TYPES = new Set(["auto", "lite"]);
const VALID_EVAL_MODES = new Set(["search", "decide", "contents"]);
const VALID_DECISION_TYPES = new Set(["noul", "choice", "score"]);
const VALID_DECISION_ASSERT_KEYS = new Set(["choice", "minNoul", "maxNoul", "minScore", "maxScore"]);
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EVAL_ALLOWED_KEYS = {
  search: new Set([
    "id", "mode", "query", "numResults", "type", "category",
    "includeDomains", "excludeDomains", "snapshotAsOf", "snapshotDaysAgo",
    "highlights", "text", "summary", "minResults", "expectedDomains", "expectedKeywords",
  ]),
  decide: new Set([
    "id", "mode", "query", "domain", "numResults", "type",
    "includeDomains", "excludeDomains", "decisions",
    "minResults", "expectedDomains", "expectedKeywords", "expectedDecisions",
  ]),
  contents: new Set([
    "id", "mode", "urls", "snapshotAsOf", "snapshotDaysAgo",
    "highlights", "text", "summary", "minResults", "expectedDomains", "expectedKeywords",
  ]),
};

function validateResultsArray(results, path) {
  if (!Array.isArray(results)) {
    throw new Error(`Malformed Exa API ${path} response: missing "results" array.`);
  }
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!isPlainObject(r)) {
      throw new Error(`Malformed Exa API ${path} response: results[${i}] must be an object.`);
    }
    const idOrUrl = typeof r.url === "string" && r.url.trim()
      ? r.url
      : typeof r.id === "string" && r.id.trim()
        ? r.id
        : null;
    if (!idOrUrl) {
      throw new Error(`Malformed Exa API ${path} response: results[${i}] is missing "url" or "id".`);
    }
    if (r.highlights !== undefined && r.highlights !== null) {
      if (!Array.isArray(r.highlights) || r.highlights.some((h) => typeof h !== "string")) {
        throw new Error(`Malformed Exa API ${path} response: results[${i}].highlights must be a string array.`);
      }
    }
    for (const field of ["title", "text", "summary"]) {
      if (r[field] !== undefined && r[field] !== null && typeof r[field] !== "string") {
        throw new Error(`Malformed Exa API ${path} response: results[${i}].${field} must be a string.`);
      }
    }
  }
  return results;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const DEFAULT_TIMEOUT_MS = 30_000;
const LONG_TIMEOUT_MS = 60_000;
const DIFF_EXCERPT_LEN = 240;

function resolveTimeoutMs(env = process.env, fallback = DEFAULT_TIMEOUT_MS) {
  const raw = env?.EXA_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 300_000) {
    throw new Error("EXA_TIMEOUT_MS must be an integer between 1000 and 300000.");
  }
  return parsed;
}

function resolveDaysAgoUtc(daysAgo, todayUtc) {
  if (typeof daysAgo !== "number" || !Number.isInteger(daysAgo) || daysAgo < 0 || daysAgo > 3650) {
    throw new Error("snapshotDaysAgo must be an integer between 0 and 3650.");
  }
  const baseDate = todayUtc ? new Date(`${todayUtc}T00:00:00Z`) : new Date();
  baseDate.setUTCDate(baseDate.getUTCDate() - daysAgo);
  return baseDate.toISOString().slice(0, 10);
}

export function validateDecisionsRubric(decisions, label = "decisions") {
  if (!isPlainObject(decisions) || !isPlainObject(decisions.questions)) {
    throw new Error(`${label} must contain a "questions" object (not an array).`);
  }
  if (
    decisions.decisionPrompt !== undefined &&
    (typeof decisions.decisionPrompt !== "string" || !decisions.decisionPrompt.trim())
  ) {
    throw new Error(`${label} "decisionPrompt" must be a non-empty string.`);
  }
  const entries = Object.entries(decisions.questions);
  if (entries.length === 0) {
    throw new Error(`${label} requires at least one question.`);
  }
  if (entries.length > 100) {
    throw new Error(`${label} supports at most 100 questions per request.`);
  }
  for (const [key, q] of entries) {
    if (RESERVED_OBJECT_KEYS.has(key)) {
      throw new Error(`Question key "${key}" in ${label} is reserved. Choose a different key.`);
    }
    if (!isPlainObject(q) || !VALID_DECISION_TYPES.has(q.type)) {
      throw new Error(`Question "${key}" in ${label} must be an object with type "noul", "choice", or "score".`);
    }
    if (typeof q.instructions !== "string" || !q.instructions.trim()) {
      throw new Error(`Question "${key}" in ${label} must include non-empty string "instructions".`);
    }
    if (q.type === "choice") {
      if (!isPlainObject(q.criteria)) {
        throw new Error(`Choice question "${key}" in ${label} requires a "criteria" object mapping 2-255 options.`);
      }
      const options = Object.entries(q.criteria);
      if (options.length < 2 || options.length > 255) {
        throw new Error(`Choice question "${key}" in ${label} must define between 2 and 255 criteria options.`);
      }
      for (const [optKey, optDesc] of options) {
        if (!optKey.trim() || typeof optDesc !== "string" || !optDesc.trim()) {
          throw new Error(`Choice question "${key}" option "${optKey}" in ${label} must have a non-empty string description.`);
        }
      }
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2 || q.criteria.length > 10) {
        throw new Error(`Score question "${key}" in ${label} requires a "criteria" array of 2-10 ordered levels.`);
      }
      if (q.criteria.some((lvl) => typeof lvl !== "string" || !lvl.trim())) {
        throw new Error(`Score question "${key}" in ${label} criteria levels must be non-empty strings.`);
      }
    } else if (q.type === "noul" && q.criteria !== undefined) {
      if (!isPlainObject(q.criteria)) {
        throw new Error(`Noul question "${key}" in ${label} "criteria" must be an object with true/false descriptions.`);
      }
      for (const [ck, cv] of Object.entries(q.criteria)) {
        if ((ck !== "true" && ck !== "false") || typeof cv !== "string" || !cv.trim()) {
          throw new Error(`Noul question "${key}" in ${label} criteria may only contain non-empty string "true"/"false" keys.`);
        }
      }
    }
  }
  return decisions;
}

function toFiniteCost(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function resolveExaApiKey(env = process.env) {
  const key = env.EXA_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "Missing EXA_API_KEY environment variable. Create a key at https://dashboard.exa.ai/api-keys and export EXA_API_KEY=...",
    );
  }
  return key;
}

export function resolveExaBaseUrl(env = process.env) {
  return (env.EXA_BASE_URL?.trim() || DEFAULT_EXA_BASE_URL).replace(/\/+$/, "");
}

export function validateIsoDate(value, label = "--as-of", { allowFuture = true, todayUtc } = {}) {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value.trim())) {
    throw new Error(`${label} must be an ISO date in YYYY-MM-DD format (e.g. 2026-12-01).`);
  }
  const normalized = value.trim();
  const [y, m, d] = normalized.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`${label} is not a valid calendar date: ${normalized}`);
  }
  if (!allowFuture) {
    const today = todayUtc ?? new Date().toISOString().slice(0, 10);
    if (normalized > today) {
      throw new Error(`${label} cannot be in the future (${normalized} > ${today} UTC).`);
    }
  }
  return normalized;
}

export function parseCsvList(value, label = "value") {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") {
    throw new Error(`Missing value for ${label}.`);
  }
  const items = (Array.isArray(value) ? value : [value])
    .flatMap((entry) => String(entry).split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!items.length) {
    throw new Error(`${label} cannot be empty.`);
  }
  return items;
}

export function parseNumResults(raw, fallback = 5) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "boolean" || String(raw).trim() === "") {
    throw new Error("--num must be an integer between 1 and 100.");
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("--num must be an integer between 1 and 100.");
  }
  return parsed;
}

export function extractExcerpt(result, maxLen = 280) {
  const raw = Array.isArray(result?.highlights) && result.highlights.length
    ? result.highlights.join(" ... ")
    : result?.summary || result?.text || "";
  const compact = String(raw).replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function assertSnapshotCompatible(baseUrl, opts = {}) {
  let host = "";
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    // Let fetch handle malformed URLs.
  }
  if (host === "api.eu.exa.ai") {
    throw new Error(
      "Exa Snapshot is not supported on the EU endpoint (api.eu.exa.ai). Unset EXA_BASE_URL or use https://api.exa.ai.",
    );
  }
  if (opts.startPublishedDate || opts.endPublishedDate) {
    throw new Error(
      "Do not combine --as-of (Exa Snapshot) with --since or --until; Snapshot searches ignore published-date filters.",
    );
  }
}

function redactSecret(text, secret) {
  if (!secret || !text) return text;
  return String(text).split(secret).join("[REDACTED]");
}

function formatExaError(path, status, body, rawText, secret = null) {
  const safeRawText = redactSecret(rawText || "", secret);
  const tag = redactSecret(body?.tag || body?.error?.tag || "", secret);
  const rawMessage =
    (typeof body?.error === "string" ? body.error : body?.error?.message) ||
    body?.message ||
    safeRawText.slice(0, 240) ||
    `HTTP ${status}`;
  const message = redactSecret(rawMessage, secret);

  let formatted;
  if (status === 401) {
    formatted = `Exa API authentication failed (401): ${message}. Verify EXA_API_KEY at https://dashboard.exa.ai/api-keys.`;
  } else if (status === 402) {
    formatted = `Exa API credits exhausted or spending cap reached (402): ${message}. Check https://dashboard.exa.ai/billing.`;
  } else if (status === 403 && (tag === "SNAPSHOT_NOT_ON_PLAN" || /snapshot/i.test(message))) {
    formatted = `Exa Snapshot requires a Developer (pay-as-you-go), Growth, or Enterprise plan (403 ${tag || "SNAPSHOT_NOT_ON_PLAN"}).`;
  } else if (status === 429) {
    formatted = `Exa API rate limit reached (429): ${message}. Retry shortly.`;
  } else {
    formatted = `Exa API ${path} failed (${status}${tag ? ` ${tag}` : ""}): ${message}`;
  }
  return redactSecret(formatted, secret);
}

export async function exaRequest(path, payload, ctx = {}) {
  const apiKey = ctx.apiKey ?? resolveExaApiKey(ctx.env);
  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? resolveTimeoutMs(ctx.env, DEFAULT_TIMEOUT_MS);

  let res;
  let rawText;
  try {
    res = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-api-key": apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    rawText = await res.text();
  } catch (err) {
    if (err && typeof err === "object" && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new Error(`Exa API ${path} timed out after ${timeoutMs}ms. Set EXA_TIMEOUT_MS to increase the timeout.`);
    }
    throw err;
  }

  let body = null;
  if (rawText.trim()) {
    try {
      body = JSON.parse(rawText);
    } catch {
      body = null;
    }
  }

  if (!res.ok) {
    throw new Error(formatExaError(path, res.status, body, rawText, apiKey));
  }
  if (!isPlainObject(body)) {
    throw new Error(`Unexpected empty or non-JSON response from Exa API ${path} (${res.status}).`);
  }

  return {
    data: body,
    requestId: body.requestId || res.headers.get("x-request-id") || null,
    status: res.status,
  };
}

export async function exaSearch(query, opts = {}, ctx = {}) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) {
    throw new Error("Search query cannot be empty.");
  }

  const numResults = parseNumResults(opts.numResults, 5);
  const type = opts.type !== undefined ? String(opts.type).trim().toLowerCase() : "auto";
  if (!VALID_SEARCH_TYPES.has(type)) {
    throw new Error(`Invalid --type "${opts.type}". Use one of: auto, fast, deep, lite, neural.`);
  }

  const contents = {};
  const explicitText = Boolean(opts.text);
  const explicitSummary = Boolean(opts.summary);
  const explicitHighlights = opts.highlights === undefined
    ? !(explicitText || explicitSummary)
    : Boolean(opts.highlights);

  if (explicitHighlights) contents.highlights = true;
  if (explicitText) contents.text = true;
  if (explicitSummary) contents.summary = true;

  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  if (opts.snapshotAsOf !== undefined) {
    const asOf = validateIsoDate(opts.snapshotAsOf, "--as-of", {
      allowFuture: false,
      todayUtc: ctx.todayUtc,
    });
    if (!VALID_SNAPSHOT_SEARCH_TYPES.has(type)) {
      throw new Error(`Exa Snapshot search only supports --type auto or lite (received "${type}").`);
    }
    assertSnapshotCompatible(baseUrl, opts);
    contents.snapshotAsOf = asOf;
  }

  const payload = {
    query: trimmed,
    numResults,
    type,
    contents,
  };

  if (opts.category) payload.category = String(opts.category).trim();
  if (opts.includeDomains?.length) payload.includeDomains = opts.includeDomains;
  if (opts.excludeDomains?.length) payload.excludeDomains = opts.excludeDomains;
  if (opts.startPublishedDate !== undefined) {
    payload.startPublishedDate = validateIsoDate(opts.startPublishedDate, "--since");
  }
  if (opts.endPublishedDate !== undefined) {
    payload.endPublishedDate = validateIsoDate(opts.endPublishedDate, "--until");
  }

  const defaultTimeout = type === "deep" ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const { data, requestId } = await exaRequest("/search", payload, {
    ...ctx,
    baseUrl,
    timeoutMs: ctx.timeoutMs ?? resolveTimeoutMs(ctx.env, defaultTimeout),
  });
  const results = validateResultsArray(data.results, "/search");
  return {
    requestId,
    query: trimmed,
    type,
    snapshotAsOf: contents.snapshotAsOf ?? null,
    results,
    searchTime: data.searchTime ?? null,
    costDollars: data.costDollars ?? null,
    warnings: data.warnings ?? [],
  };
}

function validateHttpUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL "${raw}". URLs must be valid http:// or https:// addresses.`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(`Invalid URL "${raw}". URLs must be valid http:// or https:// addresses.`);
  }
  return parsed.href;
}

export async function exaContents(urls, opts = {}, ctx = {}) {
  const rawIds = (Array.isArray(urls) ? urls : [urls])
    .map((u) => String(u ?? "").trim())
    .filter(Boolean);
  if (!rawIds.length) {
    throw new Error("Provide at least one URL to fetch with `heyalgo exa contents <url...>`.");
  }
  const ids = rawIds.map(validateHttpUrl);

  const explicitHighlights = Boolean(opts.highlights);
  const explicitSummary = Boolean(opts.summary);
  const explicitText = opts.text === undefined
    ? !(explicitHighlights || explicitSummary)
    : Boolean(opts.text);

  const payload = { ids };
  if (explicitText) payload.text = true;
  if (explicitHighlights) payload.highlights = true;
  if (explicitSummary) payload.summary = true;

  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  if (opts.snapshotAsOf !== undefined) {
    const asOf = validateIsoDate(opts.snapshotAsOf, "--as-of", {
      allowFuture: false,
      todayUtc: ctx.todayUtc,
    });
    assertSnapshotCompatible(baseUrl, {});
    payload.snapshotAsOf = asOf;
  }

  const { data, requestId } = await exaRequest("/contents", payload, { ...ctx, baseUrl });
  const results = validateResultsArray(data.results, "/contents");
  return {
    requestId,
    snapshotAsOf: payload.snapshotAsOf ?? null,
    results,
    statuses: Array.isArray(data.statuses) ? data.statuses : [],
    searchTime: null,
    costDollars: data.costDollars ?? null,
  };
}

function normalizeDomain(domain) {
  if (!domain) return "";
  return String(domain).trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

export function buildQualifyDecisions(subject, domain) {
  const cleanSubject = String(subject ?? "").trim();
  const cleanDomain = normalizeDomain(domain);
  const targetDesc = cleanDomain ? `${cleanSubject} (https://${cleanDomain})` : cleanSubject;

  return {
    decisionPrompt: `Answer about ${targetDesc}. Ignore other companies with a similar name.`,
    questions: {
      operating_status: {
        type: "choice",
        instructions: `What is ${cleanSubject}'s operating status today?`,
        criteria: {
          operating: "Still operating as an independent company (private or public)",
          acquired: "Acquired by or merged into another company",
          shut_down: "Shut down or stopped operating",
        },
      },
      is_b2b: {
        type: "noul",
        instructions: `Does ${cleanSubject} primarily sell software or services to businesses (B2B)?`,
      },
      active_growth_signals: {
        type: "noul",
        instructions: `Are there visible growth or buying signals for ${cleanSubject} (recent product launches, hiring, funding, or expansion)?`,
      },
      technical_buyer_fit: {
        type: "score",
        instructions: `How closely does ${cleanSubject} build software, AI, or developer/data infrastructure?`,
        criteria: [
          "Not a software or technology company",
          "General software company with limited technical buyer focus",
          "Software company using AI or serving technical teams",
          "Core AI, data, or developer infrastructure company",
        ],
      },
    },
  };
}

export function parseQuestionSpecs(rawQuestions, existingKeys = new Set()) {
  const list = Array.isArray(rawQuestions) ? rawQuestions : [rawQuestions];
  const questions = {};
  let autoIndex = 1;

  for (const rawEntry of list) {
    if (typeof rawEntry !== "string" || !rawEntry.trim()) {
      throw new Error("--question cannot be empty. Use --question \"key:Is this company B2B?\".");
    }
    const entry = rawEntry.trim();
    const colon = entry.indexOf(":");
    if (colon > 0 && /^[a-zA-Z0-9_-]{1,64}$/.test(entry.slice(0, colon).trim())) {
      const key = entry.slice(0, colon).trim();
      if (RESERVED_OBJECT_KEYS.has(key)) {
        throw new Error(`Question key "${key}" is reserved. Choose a different key.`);
      }
      const instructions = entry.slice(colon + 1).trim();
      if (!instructions) {
        throw new Error(`Question "${key}" is missing instructions after ":".`);
      }
      if (Object.hasOwn(questions, key) || existingKeys.has(key)) {
        throw new Error(`Duplicate question key "${key}". Use unique keys for each --question.`);
      }
      questions[key] = { type: "noul", instructions };
    } else {
      while (Object.hasOwn(questions, `q${autoIndex}`) || existingKeys.has(`q${autoIndex}`)) {
        autoIndex++;
      }
      questions[`q${autoIndex}`] = { type: "noul", instructions: entry };
      autoIndex++;
    }
  }
  return questions;
}

export function loadDecisionsFile(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`Could not read decisions JSON file "${filePath}": ${err.message}`);
  }
  const decisions = parsed?.decisions ?? parsed;
  return validateDecisionsRubric(decisions, `decisions file "${filePath}"`);
}

export async function exaDecide(query, opts = {}, ctx = {}) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) {
    throw new Error("Provide a subject or search query for `heyalgo exa decide <query>`.");
  }

  const cleanDomain = normalizeDomain(opts.domain);
  const preset = opts.preset !== undefined ? String(opts.preset).trim().toLowerCase() : null;
  if (preset !== null && preset !== "qualify") {
    throw new Error(`Invalid --preset "${opts.preset}". Supported presets: qualify.`);
  }

  let decisions;
  if (opts.decisions !== undefined) {
    decisions = validateDecisionsRubric(opts.decisions, "decisions");
  } else if (opts.decisionsFile !== undefined) {
    if (typeof opts.decisionsFile !== "string" || !opts.decisionsFile.trim()) {
      throw new Error("Missing or empty file path for --decisions-file.");
    }
    const fromFile = loadDecisionsFile(opts.decisionsFile.trim());
    const base = preset === "qualify" ? buildQualifyDecisions(trimmed, cleanDomain) : null;
    if (base) {
      for (const key of Object.keys(fromFile.questions)) {
        if (Object.hasOwn(base.questions, key)) {
          throw new Error(
            `Duplicate question key "${key}" in --decisions-file conflicts with --preset qualify. Rename the key or omit --preset qualify.`,
          );
        }
      }
    }
    const mergedQuestions = { ...(base?.questions || {}), ...fromFile.questions };
    if (opts.questions?.length) {
      const extra = parseQuestionSpecs(opts.questions, new Set(Object.keys(mergedQuestions)));
      Object.assign(mergedQuestions, extra);
    }
    const prompt = opts.decisionPrompt
      ? String(opts.decisionPrompt).trim()
      : fromFile.decisionPrompt || base?.decisionPrompt;
    decisions = {
      ...(prompt ? { decisionPrompt: prompt } : {}),
      questions: mergedQuestions,
    };
  } else if (opts.questions?.length) {
    if (preset === "qualify") {
      const base = buildQualifyDecisions(trimmed, cleanDomain);
      const extra = parseQuestionSpecs(opts.questions, new Set(Object.keys(base.questions)));
      decisions = {
        decisionPrompt: opts.decisionPrompt ? String(opts.decisionPrompt).trim() : base.decisionPrompt,
        questions: { ...base.questions, ...extra },
      };
    } else {
      const questions = parseQuestionSpecs(opts.questions);
      decisions = {
        ...(opts.decisionPrompt ? { decisionPrompt: String(opts.decisionPrompt).trim() } : {}),
        questions,
      };
    }
  } else {
    decisions = buildQualifyDecisions(trimmed, cleanDomain);
    if (opts.decisionPrompt) {
      decisions.decisionPrompt = String(opts.decisionPrompt).trim();
    }
  }

  const questionKeys = Object.keys(decisions.questions || {});
  if (questionKeys.length === 0) {
    throw new Error("Exa Decisions requires at least one question.");
  }
  if (questionKeys.length > 100) {
    throw new Error("Exa Decisions supports at most 100 questions per request.");
  }

  const numResults = parseNumResults(opts.numResults, 8);
  const type = opts.type !== undefined ? String(opts.type).trim().toLowerCase() : "auto";
  if (!VALID_SEARCH_TYPES.has(type)) {
    throw new Error(`Invalid --type "${opts.type}". Use one of: auto, fast, deep, lite, neural.`);
  }

  const searchQuery = cleanDomain && !trimmed.toLowerCase().includes(cleanDomain.toLowerCase())
    ? `${trimmed} (${cleanDomain})`
    : trimmed;

  const payload = {
    query: searchQuery,
    numResults,
    type,
    contents: { highlights: true },
    decisions,
  };
  if (opts.includeDomains?.length) payload.includeDomains = opts.includeDomains;
  if (opts.excludeDomains?.length) payload.excludeDomains = opts.excludeDomains;

  const { data, requestId } = await exaRequest("/search", payload, {
    ...ctx,
    timeoutMs: ctx.timeoutMs ?? resolveTimeoutMs(ctx.env, LONG_TIMEOUT_MS),
  });
  const results = validateResultsArray(data.results, "/search");
  if (!isPlainObject(data.decisions?.answers)) {
    throw new Error('Malformed Exa Decisions response: missing "decisions.answers" object.');
  }
  for (const qKey of questionKeys) {
    if (!Object.hasOwn(data.decisions.answers, qKey)) {
      throw new Error(`Malformed Exa Decisions response: missing answer for requested question "${qKey}".`);
    }
    const q = decisions.questions[qKey];
    const ans = data.decisions.answers[qKey];
    if (!isPlainObject(ans) || typeof ans.type !== "string") {
      throw new Error(`Malformed Exa Decisions answer for "${qKey}": expected object with "type".`);
    }
    if (ans.type === "refusal") continue;
    if (ans.type !== q.type) {
      throw new Error(`Malformed Exa Decisions answer for "${qKey}": expected type "${q.type}", got "${ans.type}".`);
    }
    if (ans.type === "noul") {
      if (typeof ans.noul !== "number" || !Number.isFinite(ans.noul) || ans.noul < 0 || ans.noul > 1) {
        throw new Error(`Malformed Exa Decisions noul answer for "${qKey}": expected probability in [0, 1].`);
      }
    } else if (ans.type === "choice") {
      if (typeof ans.choice !== "string" || !Object.hasOwn(q.criteria, ans.choice)) {
        throw new Error(`Malformed Exa Decisions choice answer for "${qKey}": "${ans.choice}" is not in rubric criteria.`);
      }
    } else if (ans.type === "score") {
      const maxLevel = q.criteria.length - 1;
      if (typeof ans.score !== "number" || !Number.isFinite(ans.score) || ans.score < 0 || ans.score > maxLevel) {
        throw new Error(`Malformed Exa Decisions score answer for "${qKey}": expected score in [0, ${maxLevel}].`);
      }
    }
  }
  const validatedAnswers = Object.fromEntries(
    questionKeys.map((qKey) => [qKey, data.decisions.answers[qKey]]),
  );
  return {
    requestId,
    query: searchQuery,
    results,
    questions: Object.fromEntries(
      Object.entries(decisions.questions).map(([k, q]) => [k, q?.instructions || k]),
    ),
    answers: validatedAnswers,
    searchTime: data.searchTime ?? null,
    costDollars: data.costDollars ?? null,
  };
}

function normalizeUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return String(rawUrl ?? "").trim().replace(/\/+$/, "");
  }
}

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function extractAlignedPairContent(snapItem, liveItem) {
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const snapText = clean(snapItem?.text);
  const liveText = clean(liveItem?.text);
  if (snapText && liveText) {
    return { comparable: true, beforeFull: snapText, afterFull: liveText };
  }
  const snapHl = Array.isArray(snapItem?.highlights) && snapItem.highlights.length
    ? clean(snapItem.highlights.join(" ... "))
    : "";
  const liveHl = Array.isArray(liveItem?.highlights) && liveItem.highlights.length
    ? clean(liveItem.highlights.join(" ... "))
    : "";
  if (snapHl && liveHl) {
    return { comparable: true, beforeFull: snapHl, afterFull: liveHl };
  }
  const snapSummary = clean(snapItem?.summary);
  const liveSummary = clean(liveItem?.summary);
  if (snapSummary && liveSummary) {
    return { comparable: true, beforeFull: snapSummary, afterFull: liveSummary };
  }
  return {
    comparable: false,
    beforeFull: snapText || snapHl || snapSummary,
    afterFull: liveText || liveHl || liveSummary,
  };
}

function formatDiffExcerpts(beforeFull, afterFull, maxLen = DIFF_EXCERPT_LEN) {
  if (beforeFull.length <= maxLen && afterFull.length <= maxLen) {
    return { beforeExcerpt: beforeFull, afterExcerpt: afterFull };
  }
  if (beforeFull === afterFull) {
    const truncated = `${beforeFull.slice(0, maxLen - 1)}…`;
    return { beforeExcerpt: truncated, afterExcerpt: truncated };
  }
  let diffAt = 0;
  const minLen = Math.min(beforeFull.length, afterFull.length);
  while (diffAt < minLen && beforeFull[diffAt] === afterFull[diffAt]) {
    diffAt++;
  }
  if (diffAt < maxLen - 20) {
    return {
      beforeExcerpt: beforeFull.length > maxLen ? `${beforeFull.slice(0, maxLen - 1)}…` : beforeFull,
      afterExcerpt: afterFull.length > maxLen ? `${afterFull.slice(0, maxLen - 1)}…` : afterFull,
    };
  }
  const start = Math.max(0, diffAt - 40);
  const windowLen = maxLen - 2;
  const sliceWithEllipsis = (str) => {
    const body = str.slice(start, start + windowLen);
    return `${start > 0 ? "…" : ""}${body}${start + windowLen < str.length ? "…" : ""}`;
  };
  return {
    beforeExcerpt: sliceWithEllipsis(beforeFull),
    afterExcerpt: sliceWithEllipsis(afterFull),
  };
}

export async function exaDiff(target, opts = {}, ctx = {}) {
  const query = String(target ?? "").trim();
  if (!query) {
    throw new Error("Provide a query or company/topic for `heyalgo exa diff <query> --as-of YYYY-MM-DD`.");
  }
  if (!opts.asOf) {
    throw new Error("Missing required --as-of YYYY-MM-DD flag for `heyalgo exa diff`.");
  }
  const asOf = validateIsoDate(opts.asOf, "--as-of", {
    allowFuture: false,
    todayUtc: ctx.todayUtc,
  });
  const numResults = parseNumResults(opts.numResults, 5);
  const type = opts.type !== undefined ? String(opts.type).trim().toLowerCase() : "auto";
  if (!VALID_SNAPSHOT_SEARCH_TYPES.has(type)) {
    throw new Error(`Exa Snapshot diff only supports --type auto or lite (received "${opts.type ?? type}").`);
  }

  // Validate snapshot endpoint and API key upfront so no live search is billed if Snapshot is unsupported.
  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  assertSnapshotCompatible(baseUrl, {});
  const apiKey = ctx.apiKey ?? resolveExaApiKey(ctx.env);
  const resolvedCtx = { ...ctx, apiKey, baseUrl };

  const sharedOpts = {
    numResults,
    type,
    includeDomains: opts.includeDomains,
    excludeDomains: opts.excludeDomains,
    text: true,
    highlights: true,
  };

  // Run Snapshot first so accounts without Snapshot entitlement (403 SNAPSHOT_NOT_ON_PLAN)
  // fail before billing a live search request.
  const snapshot = await exaSearch(query, { ...sharedOpts, snapshotAsOf: asOf }, resolvedCtx);
  const live = await exaSearch(query, sharedOpts, resolvedCtx);

  const snapshotByUrl = new Map();
  for (const r of snapshot.results) {
    const key = normalizeUrlKey(r.url || r.id);
    if (!snapshotByUrl.has(key)) snapshotByUrl.set(key, r);
  }
  const liveByUrl = new Map();
  for (const r of live.results) {
    const key = normalizeUrlKey(r.url || r.id);
    if (!liveByUrl.has(key)) liveByUrl.set(key, r);
  }

  const added = [];
  const changed = [];
  const unchanged = [];
  const removed = [];

  for (const [key, liveItem] of liveByUrl.entries()) {
    const snapItem = snapshotByUrl.get(key);
    if (!snapItem) {
      added.push({
        url: liveItem.url || liveItem.id,
        title: liveItem.title || "",
        publishedDate: liveItem.publishedDate ?? null,
        excerpt: extractExcerpt(liveItem, DIFF_EXCERPT_LEN),
      });
    } else {
      const { comparable, beforeFull, afterFull } = extractAlignedPairContent(snapItem, liveItem);
      const titleChanged = normalizeText(liveItem.title) !== normalizeText(snapItem.title);
      const excerptChanged = comparable && normalizeText(afterFull) !== normalizeText(beforeFull);
      if (titleChanged || excerptChanged) {
        const { beforeExcerpt, afterExcerpt } = formatDiffExcerpts(beforeFull, afterFull, DIFF_EXCERPT_LEN);
        changed.push({
          url: liveItem.url || liveItem.id,
          changeKind: titleChanged && excerptChanged
            ? "title_and_excerpt"
            : titleChanged
              ? "title"
              : "excerpt_only",
          beforeTitle: snapItem.title || "",
          afterTitle: liveItem.title || "",
          beforeExcerpt,
          afterExcerpt,
        });
      } else {
        unchanged.push({
          url: liveItem.url || liveItem.id,
          title: liveItem.title || "",
        });
      }
    }
  }

  for (const [key, snapItem] of snapshotByUrl.entries()) {
    if (!liveByUrl.has(key)) {
      removed.push({
        url: snapItem.url || snapItem.id,
        title: snapItem.title || "",
        excerpt: extractExcerpt(snapItem, DIFF_EXCERPT_LEN),
      });
    }
  }

  const liveCost = toFiniteCost(live.costDollars?.total);
  const snapCost = toFiniteCost(snapshot.costDollars?.total);
  const totalCostDollars =
    liveCost !== null && snapCost !== null
      ? Number((liveCost + snapCost).toFixed(6))
      : null;

  return {
    query,
    asOf,
    liveRequestId: live.requestId,
    snapshotRequestId: snapshot.requestId,
    summary: {
      liveCount: liveByUrl.size,
      snapshotCount: snapshotByUrl.size,
      addedCount: added.length,
      removedCount: removed.length,
      changedCount: changed.length,
      unchangedCount: unchanged.length,
    },
    added,
    changed,
    removed,
    unchanged,
    totalCostDollars,
  };
}

function matchesDomain(urlString, expectedDomain) {
  try {
    const host = new URL(urlString).hostname.toLowerCase();
    const target = expectedDomain.toLowerCase().replace(/^www\./, "");
    return host === target || host === `www.${target}` || host.endsWith(`.${target}`);
  } catch {
    return false;
  }
}

function percentile(sortedNumbers, p) {
  if (!sortedNumbers.length) return 0;
  const idx = Math.min(sortedNumbers.length - 1, Math.ceil((p / 100) * sortedNumbers.length) - 1);
  return sortedNumbers[Math.max(0, idx)];
}

function assertNonEmptyStringArray(value, label) {
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== "string" || !v.trim())) {
    throw new Error(`${label} must be a non-empty array of non-empty strings.`);
  }
}

function assertFiniteBound(value, label, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number between ${min} and ${max}.`);
  }
}

export function validateEvalSuite(suite, ctx = {}) {
  if (!isPlainObject(suite)) {
    throw new Error('Eval suite must be a JSON object with a non-empty "cases" array.');
  }
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) {
    throw new Error('Eval suite must contain a non-empty "cases" array.');
  }

  for (let i = 0; i < suite.cases.length; i++) {
    const c = suite.cases[i];
    if (!isPlainObject(c)) {
      throw new Error(`Eval case #${i + 1} must be an object.`);
    }
    if (c.id !== undefined && (typeof c.id !== "string" || !c.id.trim())) {
      throw new Error(`Eval case #${i + 1} "id" must be a non-empty string.`);
    }
    const label = c.id ? `Eval case "${c.id}"` : `Eval case #${i + 1}`;
    const mode = c.mode ?? "search";
    if (!VALID_EVAL_MODES.has(mode)) {
      throw new Error(`${label} has invalid mode "${mode}". Use: search, decide, or contents.`);
    }
    const allowedKeys = EVAL_ALLOWED_KEYS[mode];
    for (const key of Object.keys(c)) {
      if (!allowedKeys.has(key)) {
        throw new Error(`${label} (mode: ${mode}) has unsupported field "${key}".`);
      }
    }
    if (mode === "contents") {
      if (!Array.isArray(c.urls) || c.urls.length === 0) {
        throw new Error(`${label} (mode: contents) requires a non-empty "urls" array.`);
      }
      c.urls.forEach(validateHttpUrl);
    } else if (typeof c.query !== "string" || !c.query.trim()) {
      throw new Error(`${label} (mode: ${mode}) requires a non-empty string "query".`);
    }
    const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
    if (c.numResults !== undefined) {
      parseNumResults(c.numResults);
    }
    if (c.includeDomains !== undefined) {
      assertNonEmptyStringArray(c.includeDomains, `${label} includeDomains`);
    }
    if (c.excludeDomains !== undefined) {
      assertNonEmptyStringArray(c.excludeDomains, `${label} excludeDomains`);
    }
    if (c.category !== undefined && (typeof c.category !== "string" || !c.category.trim())) {
      throw new Error(`${label} category must be a non-empty string.`);
    }
    if (c.domain !== undefined && (typeof c.domain !== "string" || !c.domain.trim())) {
      throw new Error(`${label} domain must be a non-empty string.`);
    }
    for (const boolField of ["highlights", "text", "summary"]) {
      if (c[boolField] !== undefined && typeof c[boolField] !== "boolean") {
        throw new Error(`${label} "${boolField}" must be a boolean.`);
      }
    }
    const searchType = c.type !== undefined ? String(c.type).trim().toLowerCase() : "auto";
    if (mode !== "contents" && !VALID_SEARCH_TYPES.has(searchType)) {
      throw new Error(`${label} has invalid type "${c.type}". Use one of: auto, fast, deep, lite, neural.`);
    }
    if (c.snapshotAsOf !== undefined && c.snapshotDaysAgo !== undefined) {
      throw new Error(`${label} cannot specify both snapshotAsOf and snapshotDaysAgo.`);
    }
    if (c.snapshotAsOf !== undefined || c.snapshotDaysAgo !== undefined) {
      if (mode === "decide") {
        throw new Error(`${label} (mode: decide) does not support snapshotAsOf or snapshotDaysAgo.`);
      }
      if (c.snapshotAsOf !== undefined) {
        validateIsoDate(c.snapshotAsOf, `${label} snapshotAsOf`, {
          allowFuture: false,
          todayUtc: ctx.todayUtc,
        });
      } else {
        resolveDaysAgoUtc(c.snapshotDaysAgo, ctx.todayUtc);
      }
      if (mode === "search" && !VALID_SNAPSHOT_SEARCH_TYPES.has(searchType)) {
        throw new Error(`${label} Snapshot search only supports type auto or lite (received "${searchType}").`);
      }
      assertSnapshotCompatible(baseUrl, {});
    }
    if (c.decisions !== undefined) {
      if (mode !== "decide") {
        throw new Error(`${label} decisions is only valid for mode "decide".`);
      }
      validateDecisionsRubric(c.decisions, `${label} decisions`);
    }
    if (c.minResults !== undefined) {
      if (typeof c.minResults !== "number" || !Number.isInteger(c.minResults) || c.minResults < 0) {
        throw new Error(`${label} minResults must be an integer >= 0.`);
      }
    }
    if (c.expectedDomains !== undefined) {
      assertNonEmptyStringArray(c.expectedDomains, `${label} expectedDomains`);
    }
    if (c.expectedKeywords !== undefined) {
      assertNonEmptyStringArray(c.expectedKeywords, `${label} expectedKeywords`);
    }
    if (c.expectedDecisions !== undefined) {
      if (mode !== "decide") {
        throw new Error(`${label} expectedDecisions is only valid for mode "decide".`);
      }
      if (!isPlainObject(c.expectedDecisions) || Object.keys(c.expectedDecisions).length === 0) {
        throw new Error(`${label} expectedDecisions must be a non-empty object.`);
      }
      const effectiveRubric = c.decisions ?? buildQualifyDecisions(c.query, c.domain);
      for (const [qKey, rule] of Object.entries(c.expectedDecisions)) {
        if (!Object.hasOwn(effectiveRubric.questions, qKey)) {
          throw new Error(
            `${label} expectedDecisions["${qKey}"] does not match any question in the rubric (${Object.keys(effectiveRubric.questions).join(", ")}).`,
          );
        }
        const qDef = effectiveRubric.questions[qKey];
        if (!isPlainObject(rule) || Object.keys(rule).length === 0) {
          throw new Error(`${label} expectedDecisions["${qKey}"] must be a non-empty rule object.`);
        }
        for (const op of Object.keys(rule)) {
          if (!VALID_DECISION_ASSERT_KEYS.has(op)) {
            throw new Error(
              `${label} expectedDecisions["${qKey}"] has unsupported operator "${op}". Allowed: ${[...VALID_DECISION_ASSERT_KEYS].join(", ")}.`,
            );
          }
          if (qDef.type === "noul" && op !== "minNoul" && op !== "maxNoul") {
            throw new Error(`${label} expectedDecisions["${qKey}"] (noul) does not support "${op}".`);
          }
          if (qDef.type === "choice" && op !== "choice") {
            throw new Error(`${label} expectedDecisions["${qKey}"] (choice) does not support "${op}".`);
          }
          if (qDef.type === "score" && op !== "minScore" && op !== "maxScore") {
            throw new Error(`${label} expectedDecisions["${qKey}"] (score) does not support "${op}".`);
          }
        }
        if (rule.choice !== undefined) {
          if (typeof rule.choice !== "string" || !Object.hasOwn(qDef.criteria, rule.choice)) {
            throw new Error(
              `${label} expectedDecisions["${qKey}"].choice "${rule.choice}" is not a valid option (${Object.keys(qDef.criteria).join(", ")}).`,
            );
          }
        }
        if (rule.minNoul !== undefined) {
          assertFiniteBound(rule.minNoul, `${label} expectedDecisions["${qKey}"].minNoul`, { min: 0, max: 1 });
        }
        if (rule.maxNoul !== undefined) {
          assertFiniteBound(rule.maxNoul, `${label} expectedDecisions["${qKey}"].maxNoul`, { min: 0, max: 1 });
        }
        if (rule.minNoul !== undefined && rule.maxNoul !== undefined && rule.minNoul > rule.maxNoul) {
          throw new Error(`${label} expectedDecisions["${qKey}"] has minNoul > maxNoul.`);
        }
        const maxScoreLevel = qDef.type === "score" ? qDef.criteria.length - 1 : Infinity;
        if (rule.minScore !== undefined) {
          assertFiniteBound(rule.minScore, `${label} expectedDecisions["${qKey}"].minScore`, { min: 0, max: maxScoreLevel });
        }
        if (rule.maxScore !== undefined) {
          assertFiniteBound(rule.maxScore, `${label} expectedDecisions["${qKey}"].maxScore`, { min: 0, max: maxScoreLevel });
        }
        if (rule.minScore !== undefined && rule.maxScore !== undefined && rule.minScore > rule.maxScore) {
          throw new Error(`${label} expectedDecisions["${qKey}"] has minScore > maxScore.`);
        }
      }
    }
  }
}

export async function runExaEval(suite, ctx = {}) {
  validateEvalSuite(suite, ctx);
  const apiKey = ctx.apiKey ?? resolveExaApiKey(ctx.env);
  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  const resolvedCtx = { ...ctx, apiKey, baseUrl };

  const now = ctx.now ?? (() => Date.now());
  const caseResults = [];

  for (const testCase of suite.cases) {
    const id = testCase.id || `case-${caseResults.length + 1}`;
    const mode = testCase.mode || "search";
    const resolvedSnapshotAsOf = testCase.snapshotAsOf !== undefined
      ? testCase.snapshotAsOf
      : testCase.snapshotDaysAgo !== undefined
        ? resolveDaysAgoUtc(testCase.snapshotDaysAgo, ctx.todayUtc)
        : undefined;
    const started = now();
    const failures = [];
    let response = null;

    try {
      if (mode === "search") {
        response = await exaSearch(
          testCase.query,
          {
            numResults: testCase.numResults ?? 5,
            type: testCase.type ?? "auto",
            category: testCase.category,
            includeDomains: testCase.includeDomains,
            excludeDomains: testCase.excludeDomains,
            snapshotAsOf: resolvedSnapshotAsOf,
            highlights: testCase.highlights,
            text: testCase.text,
            summary: testCase.summary,
          },
          resolvedCtx,
        );
      } else if (mode === "decide") {
        response = await exaDecide(
          testCase.query,
          {
            numResults: testCase.numResults ?? 6,
            type: testCase.type ?? "auto",
            domain: testCase.domain,
            includeDomains: testCase.includeDomains,
            excludeDomains: testCase.excludeDomains,
            decisions: testCase.decisions,
          },
          resolvedCtx,
        );
      } else {
        response = await exaContents(
          testCase.urls,
          {
            snapshotAsOf: resolvedSnapshotAsOf,
            highlights: testCase.highlights,
            text: testCase.text,
            summary: testCase.summary,
          },
          resolvedCtx,
        );
      }

      const results = response.results ?? [];
      const minResults = testCase.minResults ?? 1;
      if (results.length < minResults) {
        failures.push(`Expected at least ${minResults} result(s), got ${results.length}.`);
      }

      if (Array.isArray(testCase.expectedDomains)) {
        for (const domain of testCase.expectedDomains) {
          const hit = results.some((r) => matchesDomain(r.url || r.id, domain));
          if (!hit) failures.push(`Expected domain "${domain}" not found in top ${results.length} results.`);
        }
      }

      if (Array.isArray(testCase.expectedKeywords)) {
        const corpus = results
          .map((r) => `${r.title || ""} ${(r.highlights || []).join(" ")} ${r.text || ""} ${r.summary || ""}`)
          .join("\n")
          .toLowerCase();
        for (const kw of testCase.expectedKeywords) {
          if (!corpus.includes(String(kw).toLowerCase())) {
            failures.push(`Expected keyword "${kw}" not found in retrieved content.`);
          }
        }
      }

      if (testCase.expectedDecisions && typeof testCase.expectedDecisions === "object") {
        const answers = response.answers ?? {};
        for (const [qKey, rule] of Object.entries(testCase.expectedDecisions)) {
          const ans = Object.hasOwn(answers, qKey) ? answers[qKey] : undefined;
          if (!ans) {
            failures.push(`Missing decision answer for "${qKey}".`);
            continue;
          }
          if (ans.type === "refusal") {
            failures.push(`Decision "${qKey}" returned refusal.`);
            continue;
          }
          if (rule.choice !== undefined && ans.choice !== rule.choice) {
            failures.push(`Decision "${qKey}" expected choice "${rule.choice}", got "${ans.choice}".`);
          }
          if (rule.minNoul !== undefined && !(typeof ans.noul === "number" && ans.noul >= rule.minNoul)) {
            failures.push(`Decision "${qKey}" expected noul >= ${rule.minNoul}, got ${ans.noul}.`);
          }
          if (rule.maxNoul !== undefined && !(typeof ans.noul === "number" && ans.noul <= rule.maxNoul)) {
            failures.push(`Decision "${qKey}" expected noul <= ${rule.maxNoul}, got ${ans.noul}.`);
          }
          if (rule.minScore !== undefined && !(typeof ans.score === "number" && ans.score >= rule.minScore)) {
            failures.push(`Decision "${qKey}" expected score >= ${rule.minScore}, got ${ans.score}.`);
          }
          if (rule.maxScore !== undefined && !(typeof ans.score === "number" && ans.score <= rule.maxScore)) {
            failures.push(`Decision "${qKey}" expected score <= ${rule.maxScore}, got ${ans.score}.`);
          }
        }
      }
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
    }

    const latencyMs = Math.max(0, now() - started);
    const results = Array.isArray(response?.results) ? response.results : [];
    const excerptChars = results.reduce((sum, r) => {
      if (!isPlainObject(r)) return sum;
      const hlLen = Array.isArray(r.highlights) ? r.highlights.join(" ").length : 0;
      const textLen = typeof r.text === "string" ? r.text.length : 0;
      const sumLen = typeof r.summary === "string" ? r.summary.length : 0;
      return sum + (hlLen || textLen || sumLen);
    }, 0);
    const costDollars = toFiniteCost(response?.costDollars?.total);

    const caseResult = {
      id,
      mode,
      passed: failures.length === 0,
      latencyMs,
      resultCount: results.length,
      excerptChars,
      costDollars,
      requestId: response?.requestId ?? null,
      failures,
    };
    if (typeof ctx.judgeCase === "function") {
      try {
        caseResult.judge = await ctx.judgeCase({
          evalCase: testCase,
          resultCount: results.length,
          sampleUrls: results.slice(0, 5).map((r) => r?.url || r?.id || "").filter(Boolean),
          sampleSnippets: results.slice(0, 5).map((r) => extractExcerpt(r, 240)).filter(Boolean),
          deterministicPassed: caseResult.passed,
        });
      } catch (judgeErr) {
        caseResult.judge = {
          error: judgeErr instanceof Error ? judgeErr.message : String(judgeErr),
        };
      }
    }
    caseResults.push(caseResult);
  }

  const latencies = caseResults.map((c) => c.latencyMs).sort((a, b) => a - b);
  const passed = caseResults.filter((c) => c.passed).length;
  const failed = caseResults.length - passed;
  const allCostsKnown = caseResults.every((c) => c.costDollars !== null);

  return {
    suite: suite.name || "Exa Search & Signal Eval",
    totalCases: caseResults.length,
    passed,
    failed,
    passRate: Number((passed / caseResults.length).toFixed(4)),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    totalExcerptChars: caseResults.reduce((s, c) => s + c.excerptChars, 0),
    totalCostDollars: allCostsKnown
      ? Number(caseResults.reduce((s, c) => s + c.costDollars, 0).toFixed(6))
      : null,
    cases: caseResults,
  };
}
