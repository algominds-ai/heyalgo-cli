import { resolveNeonAiGatewayConfig } from "./neon.mjs";
import { validateRestEndpoint } from "./upstash.mjs";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-4.1-mini";
const DEFAULT_TIMEOUT_MS = 30_000;

export const SIGNAL_ANALYSIS_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "confidence", "recommendedAction", "signals"],
  properties: {
    summary: { type: "string" },
    confidence: { type: "number" },
    recommendedAction: { type: "string" },
    signals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["title", "category", "urgency", "evidenceUrl", "reason"],
        properties: {
          title: { type: "string" },
          category: {
            type: "string",
            enum: ["hiring", "funding", "launch", "pricing", "partnership", "expansion", "other"],
          },
          urgency: { type: "string", enum: ["high", "medium", "low"] },
          evidenceUrl: { type: "string" },
          reason: { type: "string" },
        },
      },
    },
  },
};

export const EVAL_JUDGE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["relevance", "freshness", "actionability", "overall", "rationale"],
  properties: {
    relevance: { type: "integer" },
    freshness: { type: "integer" },
    actionability: { type: "integer" },
    overall: { type: "integer" },
    rationale: { type: "string" },
  },
};

function redactKey(text, apiKey) {
  let out = String(text ?? "");
  if (apiKey) out = out.split(apiKey).join("[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]");
  out = out.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_POSTGRES_URL]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_OPENAI_KEY]");
  out = out.replace(/\bhey_mcp_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_HEYALGO_KEY]");
  return out;
}

export function resolveAiApiMode(api, gateway = "openai", env = process.env) {
  const gw = String(gateway || "openai").trim().toLowerCase();
  if (api === undefined || api === null || String(api).trim() === "") {
    if (gw !== "openai") return "chat";
    const customBase = env?.OPENAI_BASE_URL?.trim()?.replace(/\/+$/, "");
    if (customBase && customBase !== DEFAULT_OPENAI_BASE_URL) {
      return "chat";
    }
    return "responses";
  }
  const mode = String(api).trim().toLowerCase();
  if (mode !== "responses" && mode !== "chat") {
    throw new Error(`Invalid --api "${api}". Expected "responses" or "chat".`);
  }
  return mode;
}

export function resolveAiProviderConfig(gateway = "openai", env = process.env) {
  const mode = String(gateway || "openai").trim().toLowerCase();
  if (mode === "neon") {
    const neonCfg = resolveNeonAiGatewayConfig(env);
    if (!neonCfg) {
      throw new Error(
        "Missing Neon AI Gateway configuration. Set NEON_AI_GATEWAY_URL and NEON_AI_GATEWAY_KEY.",
      );
    }
    return {
      provider: "neon",
      baseUrl: neonCfg.baseUrl,
      apiKey: neonCfg.apiKey,
    };
  }
  if (mode !== "openai") {
    throw new Error(`Invalid --gateway "${gateway}". Expected "openai" or "neon".`);
  }
  const apiKey = env?.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "Missing OPENAI_API_KEY. Set OPENAI_API_KEY (or pass --gateway neon with NEON_AI_GATEWAY_URL and NEON_AI_GATEWAY_KEY).",
    );
  }
  const rawBaseUrl = env?.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL;
  return {
    provider: "openai",
    baseUrl: validateRestEndpoint(rawBaseUrl, "OPENAI_BASE_URL"),
    apiKey,
  };
}

function extractResponsesApiOutput(parsed, apiKey = "") {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Responses API returned a malformed JSON envelope.");
  }
  if (parsed.status === "failed" || parsed.status === "cancelled") {
    const rawReason = parsed.error?.message || parsed.error?.code || parsed.status;
    const safeReason = redactKey(rawReason, apiKey).slice(0, 160);
    throw new Error(`Responses API returned ${parsed.status} status: ${safeReason}`);
  }
  if (parsed.status === "incomplete") {
    const rawReason = parsed.incomplete_details?.reason || "truncated";
    const safeReason = redactKey(rawReason, apiKey).slice(0, 160);
    throw new Error(`Responses API returned an incomplete output (${safeReason}).`);
  }
  if (typeof parsed.output_text === "string" && parsed.output_text.trim()) {
    return parsed.output_text;
  }
  const output = Array.isArray(parsed.output) ? parsed.output : [];
  for (const item of output) {
    if (item?.type && item.type !== "message") continue;
    const parts = Array.isArray(item?.content) ? item.content : [];
    for (const part of parts) {
      if (part?.type === "refusal" && typeof part.refusal === "string") {
        const safeRefusal = redactKey(part.refusal, apiKey).slice(0, 160);
        throw new Error(`Model refused structured output request: ${safeRefusal}`);
      }
      if (part?.type === "output_text" && typeof part?.text === "string" && part.text.trim()) {
        return part.text;
      }
    }
  }
  throw new Error("Responses API returned an empty output.");
}

export async function callStructuredJson(
  { instructions, input, messages, schemaName, schema, model = DEFAULT_OPENAI_MODEL, gateway = "openai", api },
  ctx = {},
) {
  const cfg = resolveAiProviderConfig(gateway, ctx.env);
  const apiMode = resolveAiApiMode(api, cfg.provider, ctx.env);
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = ctx.timeoutMs || DEFAULT_TIMEOUT_MS;
  const chosenModel = typeof model === "string" && model.trim() ? model.trim() : DEFAULT_OPENAI_MODEL;

  const isResponses = apiMode === "responses";
  const endpoint = isResponses ? `${cfg.baseUrl}/responses` : `${cfg.baseUrl}/chat/completions`;
  const chatMessages = Array.isArray(messages) && messages.length > 0
    ? messages
    : [
        { role: "system", content: instructions },
        { role: "user", content: input },
      ];
  const requestBody = isResponses
    ? {
        model: chosenModel,
        store: false,
        instructions,
        input,
        text: {
          format: {
            type: "json_schema",
            name: schemaName,
            strict: true,
            schema,
          },
        },
      }
    : {
        model: chosenModel,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: chatMessages,
      };

  const started = Date.now();
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(
      `${cfg.provider} ${apiMode} request failed: ${redactKey(err instanceof Error ? err.message : String(err), cfg.apiKey).slice(0, 200)}`,
    );
  }

  const raw = await res.text();
  let parsed = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const rawDetail = parsed?.error?.message || parsed?.message || raw || `HTTP ${res.status}`;
    const safeDetail = redactKey(rawDetail, cfg.apiKey).slice(0, 200);
    const hint = isResponses && res.status === 404
      ? " (pass --api chat if this gateway only supports /chat/completions)"
      : "";
    throw new Error(`${cfg.provider} API error (${res.status}): ${safeDetail}${hint}`);
  }

  const content = isResponses
    ? extractResponsesApiOutput(parsed, cfg.apiKey)
    : parsed?.choices?.[0]?.message?.content;

  if (typeof content !== "string" || !content.trim()) {
    throw new Error(`${cfg.provider} API returned an empty completion.`);
  }

  let json;
  try {
    json = JSON.parse(content);
  } catch {
    throw new Error(`${cfg.provider} API returned non-JSON content when structured JSON was requested.`);
  }

  return {
    provider: cfg.provider,
    api: apiMode,
    model: parsed?.model || chosenModel,
    latencyMs: Date.now() - started,
    usage: parsed?.usage || null,
    data: json,
  };
}

export async function callChatCompletionsJson({ messages, model = DEFAULT_OPENAI_MODEL, gateway = "openai" }, ctx = {}) {
  return callStructuredJson(
    { messages: Array.isArray(messages) ? messages : [], model, gateway, api: "chat" },
    ctx,
  );
}

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeUrlForGrounding(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return "";
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return rawUrl.trim().replace(/\/+$/, "");
  }
}

function requireFiniteScore(value, fieldName) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Judge response is missing finite numeric field "${fieldName}".`);
  }
  return Math.round(clampNumber(value, 0, 100, 0));
}

export async function analyzeSignals(
  { query, evidence = [], asOf = null, model = DEFAULT_OPENAI_MODEL, gateway = "openai", api },
  ctx = {},
) {
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("Signal analysis query is required.");
  }
  const resolvedApi = resolveAiApiMode(api, gateway, ctx.env);
  const compactEvidence = (Array.isArray(evidence) ? evidence : [])
    .filter((item) => typeof item?.url === "string" && item.url.trim().length > 0)
    .slice(0, 12)
    .map((item, idx) => ({
      rank: idx + 1,
      title: String(item?.title || "").slice(0, 160),
      url: String(item.url).trim(),
      publishedDate: item?.publishedDate || null,
      excerpt: String(item?.excerpt || item?.summary || item?.highlights?.[0] || item?.text || "").slice(0, 420),
    }));

  if (compactEvidence.length === 0) {
    const chosenModel = typeof model === "string" && model.trim() ? model.trim() : DEFAULT_OPENAI_MODEL;
    return {
      query: query.trim(),
      asOf: asOf || null,
      provider: String(gateway || "openai").trim().toLowerCase(),
      api: resolvedApi,
      model: chosenModel,
      latencyMs: 0,
      usage: null,
      evidenceCount: 0,
      insufficientEvidence: true,
      summary: "Insufficient grounded evidence: no search results with valid URLs were returned.",
      confidence: 0,
      recommendedAction: "Broaden query terms or relax domain/date filters before retrying.",
      signals: [],
    };
  }

  const allowedUrls = new Map();
  for (const item of compactEvidence) {
    const norm = normalizeUrlForGrounding(item.url);
    if (norm) allowedUrls.set(norm, item.url);
  }

  const instructions = [
    "You are a concise B2B buying-signal analyst.",
    "Ground every finding strictly in the provided evidence URLs. Never invent companies, dates, or URLs.",
    "Return a JSON object with exact keys:",
    '- "summary": string (1-2 concise sentences)',
    '- "confidence": number between 0 and 1',
    '- "recommendedAction": string (specific next GTM action)',
    '- "signals": array of { "title": string, "category": "hiring"|"funding"|"launch"|"pricing"|"partnership"|"expansion"|"other", "urgency": "high"|"medium"|"low", "evidenceUrl": string, "reason": string }',
  ].join("\n");

  const input = JSON.stringify({
    query: query.trim(),
    asOf: asOf || null,
    evidenceCount: compactEvidence.length,
    evidence: compactEvidence,
  });

  const completion = await callStructuredJson(
    {
      instructions,
      input,
      schemaName: "heyalgo_signal_analysis",
      schema: SIGNAL_ANALYSIS_JSON_SCHEMA,
      model,
      gateway,
      api: resolvedApi,
    },
    ctx,
  );

  const payload = completion.data;
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    typeof payload.summary !== "string" ||
    typeof payload.recommendedAction !== "string" ||
    typeof payload.confidence !== "number" ||
    !Number.isFinite(payload.confidence) ||
    !Array.isArray(payload.signals)
  ) {
    throw new Error(
      `${completion.provider} signal analysis returned a malformed payload (expected summary, recommendedAction, finite confidence, and signals array).`,
    );
  }

  // Validate URL grounding across ALL returned signals (not just first 10) before trusting aggregate summary/action.
  const rawSignals = payload.signals;
  const verifiedAll = [];
  let discardedUnverifiedSignals = 0;
  for (const s of rawSignals) {
    const normUrl = normalizeUrlForGrounding(s?.evidenceUrl);
    const groundedUrl = normUrl ? allowedUrls.get(normUrl) : null;
    if (!groundedUrl) {
      discardedUnverifiedSignals++;
      continue;
    }
    verifiedAll.push({
      title: String(s?.title || "Untitled signal"),
      category: String(s?.category || "other"),
      urgency: ["high", "medium", "low"].includes(String(s?.urgency)) ? String(s.urgency) : "medium",
      evidenceUrl: groundedUrl,
      reason: String(s?.reason || ""),
    });
  }
  const signals = verifiedAll.slice(0, 10);

  if (signals.length === 0) {
    return {
      query: query.trim(),
      asOf: asOf || null,
      provider: completion.provider,
      api: completion.api,
      model: completion.model,
      latencyMs: completion.latencyMs,
      usage: completion.usage,
      evidenceCount: compactEvidence.length,
      insufficientEvidence: true,
      ...(discardedUnverifiedSignals > 0 ? { discardedUnverifiedSignals } : {}),
      summary: "Insufficient grounded evidence: no verified signals citing supplied evidence URLs were found.",
      confidence: 0,
      recommendedAction: "Inspect retrieved search evidence directly or refine query filters.",
      signals: [],
    };
  }

  const baseConfidence = clampNumber(payload.confidence, 0, 1, 0);
  if (discardedUnverifiedSignals > 0) {
    const retainedRatio = rawSignals.length > 0 ? verifiedAll.length / rawSignals.length : 1;
    const verifiedTitles = signals.map((s) => s.title).join("; ");
    const primary = signals[0];
    return {
      query: query.trim(),
      asOf: asOf || null,
      provider: completion.provider,
      api: completion.api,
      model: completion.model,
      latencyMs: completion.latencyMs,
      usage: completion.usage,
      evidenceCount: compactEvidence.length,
      discardedUnverifiedSignals,
      summary: `Verified signals (${verifiedAll.length}/${rawSignals.length} cited supplied URLs): ${verifiedTitles}.`,
      confidence: Number((baseConfidence * retainedRatio).toFixed(3)),
      recommendedAction: `Follow up on verified signal "${primary.title}" (${primary.evidenceUrl}).`,
      signals,
    };
  }

  return {
    query: query.trim(),
    asOf: asOf || null,
    provider: completion.provider,
    api: completion.api,
    model: completion.model,
    latencyMs: completion.latencyMs,
    usage: completion.usage,
    evidenceCount: compactEvidence.length,
    summary: payload.summary,
    confidence: Number(baseConfidence.toFixed(3)),
    recommendedAction: payload.recommendedAction,
    signals,
  };
}

export async function judgeEvalCase(
  { evalCase, resultCount, sampleUrls = [], sampleSnippets = [], deterministicPassed, model = DEFAULT_OPENAI_MODEL, gateway = "openai", api },
  ctx = {},
) {
  const instructions = [
    "You are an objective search evaluation judge.",
    "Grade the retrieved web search results against the eval case on a 0-100 scale.",
    "Return a JSON object with exact keys:",
    '- "relevance": integer 0-100',
    '- "freshness": integer 0-100',
    '- "actionability": integer 0-100',
    '- "overall": integer 0-100',
    '- "rationale": string (one concise sentence)',
  ].join("\n");

  const input = JSON.stringify({
    id: evalCase?.id,
    mode: evalCase?.mode,
    query: evalCase?.query || null,
    snapshotAsOf: evalCase?.snapshotAsOf || null,
    deterministicPassed: Boolean(deterministicPassed),
    resultCount,
    sampleUrls: sampleUrls.slice(0, 5),
    sampleSnippets: sampleSnippets.slice(0, 5).map((s) => String(s).slice(0, 260)),
  });

  const completion = await callStructuredJson(
    {
      instructions,
      input,
      schemaName: "heyalgo_eval_judge",
      schema: EVAL_JUDGE_JSON_SCHEMA,
      model,
      gateway,
      api,
    },
    ctx,
  );

  if (!completion.data || typeof completion.data !== "object" || Array.isArray(completion.data)) {
    throw new Error("Judge API returned a non-object JSON payload.");
  }

  return {
    provider: completion.provider,
    api: completion.api,
    model: completion.model,
    latencyMs: completion.latencyMs,
    relevance: requireFiniteScore(completion.data.relevance, "relevance"),
    freshness: requireFiniteScore(completion.data.freshness, "freshness"),
    actionability: requireFiniteScore(completion.data.actionability, "actionability"),
    overall: requireFiniteScore(completion.data.overall, "overall"),
    rationale: String(completion.data.rationale || ""),
  };
}
