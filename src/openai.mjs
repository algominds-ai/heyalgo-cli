import { resolveNeonAiGatewayConfig } from "./neon.mjs";
import { validateRestEndpoint } from "./upstash.mjs";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_OPENAI_MODEL = "gpt-4.1-mini";
const DEFAULT_TIMEOUT_MS = 30_000;

function redactKey(text, apiKey) {
  let out = String(text ?? "");
  if (apiKey) out = out.split(apiKey).join("[REDACTED]");
  return out.replace(/sk-[A-Za-z0-9_-]{12,}/g, "[REDACTED_OPENAI_KEY]");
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

export async function callChatCompletionsJson({ messages, model = DEFAULT_OPENAI_MODEL, gateway = "openai" }, ctx = {}) {
  const cfg = resolveAiProviderConfig(gateway, ctx.env);
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const timeoutMs = ctx.timeoutMs || DEFAULT_TIMEOUT_MS;
  const chosenModel = (typeof model === "string" && model.trim()) ? model.trim() : DEFAULT_OPENAI_MODEL;

  const started = Date.now();
  let res;
  try {
    res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: chosenModel,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(
      `${cfg.provider} chat completion request failed: ${redactKey(err instanceof Error ? err.message : String(err), cfg.apiKey)}`,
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
    const detail = parsed?.error?.message || parsed?.message || raw.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`${cfg.provider} API error (${res.status}): ${redactKey(detail, cfg.apiKey)}`);
  }

  const content = parsed?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new Error(`${cfg.provider} API returned an empty completion.`);
  }

  let json;
  try {
    json = JSON.parse(content);
  } catch {
    throw new Error(`${cfg.provider} API returned non-JSON content when json_object was requested.`);
  }

  return {
    provider: cfg.provider,
    model: parsed?.model || chosenModel,
    latencyMs: Date.now() - started,
    usage: parsed?.usage || null,
    data: json,
  };
}

function clampNumber(value, min, max, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export async function analyzeSignals(
  { query, evidence = [], asOf = null, model = DEFAULT_OPENAI_MODEL, gateway = "openai" },
  ctx = {},
) {
  if (typeof query !== "string" || !query.trim()) {
    throw new Error("Signal analysis query is required.");
  }
  const compactEvidence = (Array.isArray(evidence) ? evidence : []).slice(0, 12).map((item, idx) => ({
    rank: idx + 1,
    title: String(item?.title || "").slice(0, 160),
    url: String(item?.url || ""),
    publishedDate: item?.publishedDate || null,
    excerpt: String(item?.excerpt || item?.summary || item?.highlights?.[0] || item?.text || "").slice(0, 420),
  }));

  const systemPrompt = [
    "You are a concise B2B buying-signal analyst.",
    "Ground every finding strictly in the provided evidence URLs. Never invent companies, dates, or URLs.",
    "Return a JSON object with exact keys:",
    '- "summary": string (1-2 concise sentences)',
    '- "confidence": number between 0 and 1',
    '- "recommendedAction": string (specific next GTM action)',
    '- "signals": array of { "title": string, "category": "hiring"|"funding"|"launch"|"pricing"|"partnership"|"expansion"|"other", "urgency": "high"|"medium"|"low", "evidenceUrl": string, "reason": string }',
  ].join("\n");

  const userPrompt = JSON.stringify({
    query: query.trim(),
    asOf: asOf || null,
    evidenceCount: compactEvidence.length,
    evidence: compactEvidence,
  });

  const completion = await callChatCompletionsJson(
    {
      model,
      gateway,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    },
    ctx,
  );

  const rawSignals = Array.isArray(completion.data?.signals) ? completion.data.signals : [];
  const signals = rawSignals.slice(0, 10).map((s) => ({
    title: String(s?.title || "Untitled signal"),
    category: String(s?.category || "other"),
    urgency: ["high", "medium", "low"].includes(String(s?.urgency)) ? String(s.urgency) : "medium",
    evidenceUrl: String(s?.evidenceUrl || ""),
    reason: String(s?.reason || ""),
  }));

  return {
    query: query.trim(),
    asOf: asOf || null,
    provider: completion.provider,
    model: completion.model,
    latencyMs: completion.latencyMs,
    usage: completion.usage,
    evidenceCount: compactEvidence.length,
    summary: String(completion.data?.summary || ""),
    confidence: Number(clampNumber(completion.data?.confidence, 0, 1, 0).toFixed(3)),
    recommendedAction: String(completion.data?.recommendedAction || ""),
    signals,
  };
}

export async function judgeEvalCase(
  { evalCase, resultCount, sampleUrls = [], sampleSnippets = [], deterministicPassed, model = DEFAULT_OPENAI_MODEL, gateway = "openai" },
  ctx = {},
) {
  const systemPrompt = [
    "You are an objective search evaluation judge.",
    "Grade the retrieved web search results against the eval case on a 0-100 scale.",
    "Return a JSON object with exact keys:",
    '- "relevance": integer 0-100',
    '- "freshness": integer 0-100',
    '- "actionability": integer 0-100',
    '- "overall": integer 0-100',
    '- "rationale": string (one concise sentence)',
  ].join("\n");

  const userPrompt = JSON.stringify({
    id: evalCase?.id,
    mode: evalCase?.mode,
    query: evalCase?.query || null,
    snapshotAsOf: evalCase?.snapshotAsOf || null,
    deterministicPassed: Boolean(deterministicPassed),
    resultCount,
    sampleUrls: sampleUrls.slice(0, 5),
    sampleSnippets: sampleSnippets.slice(0, 5).map((s) => String(s).slice(0, 260)),
  });

  const completion = await callChatCompletionsJson(
    {
      model,
      gateway,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    },
    ctx,
  );

  return {
    provider: completion.provider,
    model: completion.model,
    latencyMs: completion.latencyMs,
    relevance: Math.round(clampNumber(completion.data?.relevance, 0, 100, 0)),
    freshness: Math.round(clampNumber(completion.data?.freshness, 0, 100, 0)),
    actionability: Math.round(clampNumber(completion.data?.actionability, 0, 100, 0)),
    overall: Math.round(clampNumber(completion.data?.overall, 0, 100, 0)),
    rationale: String(completion.data?.rationale || ""),
  };
}
