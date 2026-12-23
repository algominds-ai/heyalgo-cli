import { readFileSync } from "node:fs";

export const DEFAULT_EXA_BASE_URL = "https://api.exa.ai";
export const EXA_MCP_BASE_URL = "https://mcp.exa.ai/mcp";
export const DEFAULT_EXA_MCP_TOOLS = [
  "web_search_exa",
  "web_fetch_exa",
  "web_search_advanced_exa",
];

const VALID_SEARCH_TYPES = new Set(["auto", "fast", "deep", "neural", "lite"]);
const VALID_SNAPSHOT_SEARCH_TYPES = new Set(["auto", "lite"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_TIMEOUT_MS = 30_000;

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

export function validateIsoDate(value, label = "--as-of") {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value.trim())) {
    throw new Error(`${label} must be an ISO date in YYYY-MM-DD format (e.g. 2026-12-01).`);
  }
  const normalized = value.trim();
  const [y, m, d] = normalized.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`${label} is not a valid calendar date: ${normalized}`);
  }
  return normalized;
}

export function parseCsvList(value) {
  if (!value) return undefined;
  const items = (Array.isArray(value) ? value : [value])
    .flatMap((entry) => String(entry).split(","))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

export function parseNumResults(raw, fallback = 5) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("--num must be an integer between 1 and 100.");
  }
  return parsed;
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

function formatExaError(path, status, body, rawText) {
  const tag = body?.tag || body?.error?.tag || "";
  const message =
    (typeof body?.error === "string" ? body.error : body?.error?.message) ||
    body?.message ||
    rawText.slice(0, 240) ||
    `HTTP ${status}`;

  if (status === 401) {
    return `Exa API authentication failed (401): ${message}. Verify EXA_API_KEY at https://dashboard.exa.ai/api-keys.`;
  }
  if (status === 402) {
    return `Exa API credits exhausted or spending cap reached (402): ${message}. Check https://dashboard.exa.ai/billing.`;
  }
  if (status === 403 && (tag === "SNAPSHOT_NOT_ON_PLAN" || /snapshot/i.test(message))) {
    return `Exa Snapshot requires a Developer (pay-as-you-go), Growth, or Enterprise plan (403 ${tag || "SNAPSHOT_NOT_ON_PLAN"}).`;
  }
  if (status === 429) {
    return `Exa API rate limit reached (429): ${message}. Retry shortly.`;
  }
  return `Exa API ${path} failed (${status}${tag ? ` ${tag}` : ""}): ${message}`;
}

export async function exaRequest(path, payload, ctx = {}) {
  const apiKey = ctx.apiKey ?? resolveExaApiKey(ctx.env);
  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const timeoutMs = ctx.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const res = await fetchImpl(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await res.text();
  let body = null;
  try {
    body = rawText ? JSON.parse(rawText) : {};
  } catch {
    body = null;
  }

  if (!res.ok) {
    throw new Error(formatExaError(path, res.status, body, rawText));
  }
  if (!body || typeof body !== "object") {
    throw new Error(`Unexpected non-JSON response from Exa API ${path} (${res.status}).`);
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
  const type = opts.type ? String(opts.type).trim().toLowerCase() : "auto";
  if (!VALID_SEARCH_TYPES.has(type)) {
    throw new Error(`Invalid --type "${type}". Use one of: auto, fast, deep, lite, neural.`);
  }

  const contents = {};
  const explicitText = Boolean(opts.text);
  const explicitSummary = Boolean(opts.summary);
  const explicitHighlights = opts.highlights === undefined ? !(explicitText || explicitSummary) : Boolean(opts.highlights);

  if (explicitHighlights) contents.highlights = true;
  if (explicitText) contents.text = true;
  if (explicitSummary) contents.summary = true;

  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  if (opts.snapshotAsOf) {
    const asOf = validateIsoDate(opts.snapshotAsOf, "--as-of");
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
  if (opts.startPublishedDate) {
    payload.startPublishedDate = validateIsoDate(opts.startPublishedDate, "--since");
  }
  if (opts.endPublishedDate) {
    payload.endPublishedDate = validateIsoDate(opts.endPublishedDate, "--until");
  }

  const { data, requestId } = await exaRequest("/search", payload, { ...ctx, baseUrl });
  return {
    requestId,
    query: trimmed,
    type,
    snapshotAsOf: contents.snapshotAsOf ?? null,
    results: Array.isArray(data.results) ? data.results : [],
    searchTime: data.searchTime ?? null,
    costDollars: data.costDollars ?? null,
    warnings: data.warnings ?? [],
  };
}

export async function exaContents(urls, opts = {}, ctx = {}) {
  const ids = (Array.isArray(urls) ? urls : [urls])
    .map((u) => String(u ?? "").trim())
    .filter(Boolean);
  if (!ids.length) {
    throw new Error("Provide at least one URL to fetch with `heyalgo exa contents <url...>`.");
  }
  for (const id of ids) {
    if (!/^https?:\/\//i.test(id)) {
      throw new Error(`Invalid URL "${id}". URLs must start with http:// or https://.`);
    }
  }

  const explicitHighlights = Boolean(opts.highlights);
  const explicitSummary = Boolean(opts.summary);
  const explicitText = opts.text === undefined ? !(explicitHighlights || explicitSummary) : Boolean(opts.text);

  const payload = { ids };
  if (explicitText) payload.text = true;
  if (explicitHighlights) payload.highlights = true;
  if (explicitSummary) payload.summary = true;

  const baseUrl = (ctx.baseUrl ?? resolveExaBaseUrl(ctx.env)).replace(/\/+$/, "");
  if (opts.snapshotAsOf) {
    const asOf = validateIsoDate(opts.snapshotAsOf, "--as-of");
    assertSnapshotCompatible(baseUrl, {});
    payload.snapshotAsOf = asOf;
  }

  const { data, requestId } = await exaRequest("/contents", payload, { ...ctx, baseUrl });
  return {
    requestId,
    snapshotAsOf: payload.snapshotAsOf ?? null,
    results: Array.isArray(data.results) ? data.results : [],
    statuses: Array.isArray(data.statuses) ? data.statuses : [],
    costDollars: data.costDollars ?? null,
  };
}

export function buildQualifyDecisions(subject, domain) {
  const cleanSubject = String(subject ?? "").trim();
  const cleanDomain = domain ? String(domain).trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "") : "";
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

export function parseQuestionSpecs(rawQuestions) {
  const list = (Array.isArray(rawQuestions) ? rawQuestions : [rawQuestions])
    .map((q) => String(q ?? "").trim())
    .filter(Boolean);
  const questions = {};
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const colon = entry.indexOf(":");
    if (colon > 0 && /^[a-zA-Z0-9_-]{1,64}$/.test(entry.slice(0, colon).trim())) {
      const key = entry.slice(0, colon).trim();
      const instructions = entry.slice(colon + 1).trim();
      if (!instructions) {
        throw new Error(`Question "${key}" is missing instructions after ":".`);
      }
      questions[key] = { type: "noul", instructions };
    } else {
      questions[`q${i + 1}`] = { type: "noul", instructions: entry };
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
  if (!decisions || typeof decisions !== "object" || !decisions.questions || typeof decisions.questions !== "object") {
    throw new Error(`Decisions file "${filePath}" must contain a "questions" object.`);
  }
  return decisions;
}

export async function exaDecide(query, opts = {}, ctx = {}) {
  const trimmed = String(query ?? "").trim();
  if (!trimmed) {
    throw new Error("Provide a subject or search query for `heyalgo exa decide <query>`.");
  }

  let decisions;
  if (opts.decisions) {
    decisions = opts.decisions;
  } else if (opts.decisionsFile) {
    decisions = loadDecisionsFile(opts.decisionsFile);
  } else if (opts.questions?.length) {
    const questions = parseQuestionSpecs(opts.questions);
    decisions = {
      ...(opts.decisionPrompt ? { decisionPrompt: String(opts.decisionPrompt).trim() } : {}),
      questions,
    };
  } else {
    decisions = buildQualifyDecisions(trimmed, opts.domain);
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
  const type = opts.type ? String(opts.type).trim().toLowerCase() : "auto";
  if (!VALID_SEARCH_TYPES.has(type)) {
    throw new Error(`Invalid --type "${type}". Use one of: auto, fast, deep, lite, neural.`);
  }

  const searchQuery = opts.domain && !trimmed.includes(opts.domain)
    ? `${trimmed} (${opts.domain})`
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

  const { data, requestId } = await exaRequest("/search", payload, ctx);
  return {
    requestId,
    query: searchQuery,
    results: Array.isArray(data.results) ? data.results : [],
    answers: data.decisions?.answers ?? {},
    searchTime: data.searchTime ?? null,
    costDollars: data.costDollars ?? null,
  };
}

function normalizeUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = "";
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${u.hostname.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return String(rawUrl ?? "").trim().replace(/\/+$/, "");
  }
}

function extractExcerpt(result, maxLen = 280) {
  const raw = Array.isArray(result?.highlights) && result.highlights.length
    ? result.highlights.join(" ... ")
    : result?.text || result?.summary || "";
  const compact = String(raw).replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1)}…`;
}

function fingerprintResult(result) {
  const title = String(result?.title ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const excerpt = extractExcerpt(result, 240).toLowerCase();
  return `${title}::${excerpt}`;
}

export async function exaDiff(target, opts = {}, ctx = {}) {
  const query = String(target ?? "").trim();
  if (!query) {
    throw new Error("Provide a query or company/topic for `heyalgo exa diff <query> --as-of YYYY-MM-DD`.");
  }
  if (!opts.asOf) {
    throw new Error("Missing required --as-of YYYY-MM-DD flag for `heyalgo exa diff`.");
  }
  const asOf = validateIsoDate(opts.asOf, "--as-of");
  const numResults = parseNumResults(opts.numResults, 5);
  const type = opts.type ? String(opts.type).trim().toLowerCase() : "auto";
  if (!VALID_SNAPSHOT_SEARCH_TYPES.has(type)) {
    throw new Error(`Exa Snapshot diff only supports --type auto or lite (received "${type}").`);
  }

  const sharedOpts = {
    numResults,
    type,
    includeDomains: opts.includeDomains,
    excludeDomains: opts.excludeDomains,
    highlights: true,
  };

  const [live, snapshot] = await Promise.all([
    exaSearch(query, sharedOpts, ctx),
    exaSearch(query, { ...sharedOpts, snapshotAsOf: asOf }, ctx),
  ]);

  const snapshotByUrl = new Map();
  for (const r of snapshot.results) {
    snapshotByUrl.set(normalizeUrlKey(r.url || r.id), r);
  }
  const liveByUrl = new Map();
  for (const r of live.results) {
    liveByUrl.set(normalizeUrlKey(r.url || r.id), r);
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
        excerpt: extractExcerpt(liveItem),
      });
    } else if (fingerprintResult(liveItem) !== fingerprintResult(snapItem)) {
      changed.push({
        url: liveItem.url || liveItem.id,
        beforeTitle: snapItem.title || "",
        afterTitle: liveItem.title || "",
        beforeExcerpt: extractExcerpt(snapItem, 200),
        afterExcerpt: extractExcerpt(liveItem, 200),
      });
    } else {
      unchanged.push({
        url: liveItem.url || liveItem.id,
        title: liveItem.title || "",
      });
    }
  }

  for (const [key, snapItem] of snapshotByUrl.entries()) {
    if (!liveByUrl.has(key)) {
      removed.push({
        url: snapItem.url || snapItem.id,
        title: snapItem.title || "",
        excerpt: extractExcerpt(snapItem),
      });
    }
  }

  const liveCost = Number(live.costDollars?.total);
  const snapCost = Number(snapshot.costDollars?.total);
  const totalCostDollars =
    Number.isFinite(liveCost) || Number.isFinite(snapCost)
      ? Number(((Number.isFinite(liveCost) ? liveCost : 0) + (Number.isFinite(snapCost) ? snapCost : 0)).toFixed(6))
      : null;

  return {
    query,
    asOf,
    liveRequestId: live.requestId,
    snapshotRequestId: snapshot.requestId,
    summary: {
      liveCount: live.results.length,
      snapshotCount: snapshot.results.length,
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

export async function runExaEval(suite, ctx = {}) {
  if (!suite || !Array.isArray(suite.cases) || suite.cases.length === 0) {
    throw new Error('Eval suite must contain a non-empty "cases" array.');
  }

  const now = ctx.now ?? (() => Date.now());
  const caseResults = [];

  for (const testCase of suite.cases) {
    const id = testCase.id || `case-${caseResults.length + 1}`;
    const mode = testCase.mode || "search";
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
            snapshotAsOf: testCase.snapshotAsOf,
            highlights: true,
          },
          ctx,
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
          ctx,
        );
      } else if (mode === "contents") {
        response = await exaContents(
          testCase.urls,
          {
            snapshotAsOf: testCase.snapshotAsOf,
            highlights: testCase.highlights,
            text: testCase.text ?? !testCase.highlights,
          },
          ctx,
        );
      } else {
        throw new Error(`Unsupported eval case mode: "${mode}".`);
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
          const ans = answers[qKey];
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
    const results = response?.results ?? [];
    const excerptChars = results.reduce(
      (sum, r) => sum + ((r.highlights || []).join(" ").length || (r.text || "").length || (r.summary || "").length),
      0,
    );
    const costDollars = Number.isFinite(Number(response?.costDollars?.total))
      ? Number(response.costDollars.total)
      : null;

    caseResults.push({
      id,
      mode,
      passed: failures.length === 0,
      latencyMs,
      resultCount: results.length,
      excerptChars,
      costDollars,
      requestId: response?.requestId ?? null,
      failures,
    });
  }

  const latencies = caseResults.map((c) => c.latencyMs).sort((a, b) => a - b);
  const passed = caseResults.filter((c) => c.passed).length;
  const failed = caseResults.length - passed;
  const knownCosts = caseResults.filter((c) => c.costDollars !== null).map((c) => c.costDollars);

  return {
    suite: suite.name || "Exa Search & Signal Eval",
    totalCases: caseResults.length,
    passed,
    failed,
    passRate: Number((passed / caseResults.length).toFixed(4)),
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    totalExcerptChars: caseResults.reduce((s, c) => s + c.excerptChars, 0),
    totalCostDollars: knownCosts.length
      ? Number(knownCosts.reduce((s, v) => s + v, 0).toFixed(6))
      : null,
    cases: caseResults,
  };
}
