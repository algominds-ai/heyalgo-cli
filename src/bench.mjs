import { exaDecide, exaSearch, extractExcerpt, resolveExaBaseUrl, validateIsoDate } from "./exa.mjs";

const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const VALID_CASE_MODES = new Set(["search", "snapshot", "decide"]);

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

function redactSecret(text, secret) {
  if (!secret || !text) return String(text ?? "");
  return String(text).split(secret).join("[REDACTED]");
}

function validateBaseUrl(rawUrl, envName) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${envName} "${rawUrl}". Expected an https:// URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid ${envName}: credentials in URL are not allowed.`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error(`Invalid ${envName}: only https:// endpoints are allowed (got "${parsed.protocol}").`);
  }
  return parsed.toString().replace(/\/+$/, "");
}

function resolveProviderBaseUrl(providerId, env = process.env) {
  const spec = BENCH_PROVIDERS[providerId];
  if (!spec) throw new Error(`Unsupported benchmark provider "${providerId}".`);
  if (providerId === "exa") {
    return validateBaseUrl(resolveExaBaseUrl(env), spec.baseUrlEnvVar);
  }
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
    const target = String(expectedDomain).toLowerCase().replace(/^www\./, "");
    return host === target || host.endsWith(`.${target}`);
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

export function resolveSelectedBenchProviders(requestedList, env = process.env) {
  if (requestedList && requestedList.length > 0) {
    const seen = new Set();
    const out = [];
    for (const raw of requestedList) {
      const id = String(raw).trim().toLowerCase();
      if (!Object.hasOwn(BENCH_PROVIDERS, id)) {
        throw new Error(
          `Unknown benchmark provider "${raw}". Supported providers: ${BENCH_PROVIDER_ORDER.join(", ")}.`,
        );
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const spec = BENCH_PROVIDERS[id];
      if (!env?.[spec.envVar]?.trim()) {
        throw new Error(
          `Provider "${id}" requested, but ${spec.envVar} is not set. Export ${spec.envVar}=... or omit "${id}" from --providers.`,
        );
      }
      out.push(id);
    }
    return out;
  }
  const auto = BENCH_PROVIDER_ORDER.filter((id) => Boolean(env?.[BENCH_PROVIDERS[id].envVar]?.trim()));
  if (auto.length === 0) {
    throw new Error(
      `No search provider API keys detected. Set EXA_API_KEY (or any of ${BENCH_PROVIDER_ORDER.map((id) => BENCH_PROVIDERS[id].envVar).join(", ")}), or run \`npx heyalgo bench --list\` to inspect providers and benchmark cases.`,
    );
  }
  return auto;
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
  const seenIds = new Set();
  for (let i = 0; i < suite.cases.length; i++) {
    const c = suite.cases[i];
    const label = `cases[${i}]`;
    if (!isPlainObject(c)) {
      throw new Error(`${label} must be an object.`);
    }
    const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : `case-${i + 1}`;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate benchmark case id "${id}".`);
    }
    seenIds.add(id);
    const mode = c.mode || "search";
    if (!VALID_CASE_MODES.has(mode)) {
      throw new Error(`${label} (${id}) has unsupported mode "${mode}". Use search, snapshot, or decide.`);
    }
    if (typeof c.query !== "string" || !c.query.trim()) {
      throw new Error(`${label} (${id}) requires a non-empty string "query".`);
    }
    if (c.numResults !== undefined && (!Number.isInteger(c.numResults) || c.numResults < 1 || c.numResults > 20)) {
      throw new Error(`${label} (${id}) numResults must be an integer between 1 and 20.`);
    }
    if (c.minResults !== undefined && (!Number.isInteger(c.minResults) || c.minResults < 0 || c.minResults > 20)) {
      throw new Error(`${label} (${id}) minResults must be an integer between 0 and 20.`);
    }
    if (c.snapshotAsOf !== undefined) {
      validateIsoDate(c.snapshotAsOf, `${label} snapshotAsOf`, { allowFuture: false, todayUtc: ctx.todayUtc });
    }
    if (c.snapshotDaysAgo !== undefined) {
      resolveDaysAgoUtc(c.snapshotDaysAgo, ctx.todayUtc);
    }
    if (mode === "snapshot" && c.snapshotAsOf === undefined && c.snapshotDaysAgo === undefined) {
      throw new Error(`${label} (${id}) with mode "snapshot" requires snapshotAsOf or snapshotDaysAgo.`);
    }
    for (const arrKey of ["expectedDomains", "expectedAnyDomain", "expectedKeywords"]) {
      if (c[arrKey] !== undefined) {
        if (!Array.isArray(c[arrKey]) || c[arrKey].some((v) => typeof v !== "string" || !v.trim())) {
          throw new Error(`${label} (${id}) "${arrKey}" must be an array of non-empty strings.`);
        }
      }
    }
  }
}

async function fetchJsonStrict(url, init, apiKey, providerLabel, fetchImpl, timeoutMs) {
  let res;
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${providerLabel} request failed: ${redactSecret(msg, apiKey)}`);
  }
  const raw = await readBoundedText(res);
  let body = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }
  if (!res.ok) {
    const detail = body?.error || body?.message || body?.detail || raw.slice(0, 220);
    throw new Error(
      `${providerLabel} API HTTP ${res.status}${detail ? `: ${redactSecret(typeof detail === "string" ? detail : JSON.stringify(detail), apiKey)}` : ""}`,
    );
  }
  if (!body || typeof body !== "object") {
    throw new Error(`${providerLabel} returned non-JSON response.`);
  }
  return body;
}

function normalizeItems(items) {
  return items
    .filter((item) => item && typeof item.url === "string" && item.url.trim())
    .map((item) => ({
      url: item.url.trim(),
      title: typeof item.title === "string" ? item.title.trim() : "",
      excerpt: typeof item.excerpt === "string" ? item.excerpt.replace(/\s+/g, " ").trim() : "",
      publishedDate: typeof item.publishedDate === "string" && item.publishedDate.trim() ? item.publishedDate.trim() : null,
    }));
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
  const mode = testCase.mode || "search";
  const numResults = testCase.numResults ?? 5;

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
          numResults: testCase.numResults ?? 6,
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
          excerpt: extractExcerpt(r, 2000),
          publishedDate: r.publishedDate ?? null,
        })),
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
        excerpt: extractExcerpt(r, 2000),
        publishedDate: r.publishedDate ?? null,
      })),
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
      apiKey,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    const rawItems = Array.isArray(data.results) ? data.results : [];
    return {
      supported: true,
      results: normalizeItems(
        rawItems.map((r) => ({
          url: r?.url,
          title: r?.title,
          excerpt: r?.content || r?.raw_content || "",
          publishedDate: r?.published_date ?? null,
        })),
      ),
      answers: null,
      costDollars: null,
    };
  }

  if (providerId === "brave") {
    const qs = new URLSearchParams({
      q: testCase.query,
      count: String(numResults),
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
      apiKey,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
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
      apiKey,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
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
      apiKey,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    const rawItems = Array.isArray(data.data)
      ? data.data
      : Array.isArray(data?.data?.web)
        ? data.data.web
        : [];
    return {
      supported: true,
      results: normalizeItems(
        rawItems.map((r) => ({
          url: r?.url || r?.metadata?.sourceURL,
          title: r?.title || r?.metadata?.title || "",
          excerpt: r?.markdown || r?.description || r?.metadata?.description || "",
          publishedDate: r?.metadata?.publishedTime ?? null,
        })),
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
      apiKey,
      spec.label,
      fetchImpl,
      timeoutMs,
    );
    const rawItems = Array.isArray(data.results) ? data.results : [];
    return {
      supported: true,
      results: normalizeItems(
        rawItems.map((r) => ({
          url: r?.url,
          title: r?.title,
          excerpt: r?.snippet || "",
          publishedDate: r?.date ?? r?.last_updated ?? null,
        })),
      ),
      answers: null,
      costDollars: null,
    };
  }

  throw new Error(`Unsupported benchmark provider "${providerId}".`);
}

function evaluateCaseAssertions(testCase, results, answers) {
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
        failures.push(`Expected domain "${domain}" not found in top ${results.length} results.`);
      }
    }
    domainMatched = allHit;
  }

  if (Array.isArray(testCase.expectedAnyDomain) && testCase.expectedAnyDomain.length > 0) {
    const hit = testCase.expectedAnyDomain.some((domain) => results.some((r) => matchesDomain(r.url, domain)));
    if (!hit) {
      failures.push(
        `None of expected domains [${testCase.expectedAnyDomain.join(", ")}] found in top ${results.length} results.`,
      );
    }
    domainMatched = domainMatched === null ? hit : domainMatched && hit;
  }

  let keywordMatched = null;
  if (Array.isArray(testCase.expectedKeywords) && testCase.expectedKeywords.length > 0) {
    const corpus = results
      .map((r) => `${r.title} ${r.url} ${r.excerpt}`)
      .join("\n")
      .toLowerCase();
    let allKw = true;
    for (const kw of testCase.expectedKeywords) {
      if (!corpus.includes(String(kw).toLowerCase())) {
        allKw = false;
        failures.push(`Expected keyword "${kw}" not found in returned titles/snippets.`);
      }
    }
    keywordMatched = allKw;
  }

  if (testCase.expectedDecisions && isPlainObject(testCase.expectedDecisions)) {
    const ansObj = isPlainObject(answers) ? answers : {};
    for (const [qKey, rule] of Object.entries(testCase.expectedDecisions)) {
      const ans = Object.hasOwn(ansObj, qKey) ? ansObj[qKey] : undefined;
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

  return { failures, domainMatched, keywordMatched };
}

export async function runSearchBenchmark(suite, opts = {}, ctx = {}) {
  validateBenchSuite(suite, ctx);
  const env = ctx.env ?? process.env;
  const now = ctx.now ?? (() => Date.now());
  const selectedIds = resolveSelectedBenchProviders(opts.providers, env);

  const providerSummaries = [];

  for (const providerId of selectedIds) {
    const spec = BENCH_PROVIDERS[providerId];
    const caseResults = [];

    for (let i = 0; i < suite.cases.length; i++) {
      const testCase = suite.cases[i];
      const id = testCase.id || `case-${i + 1}`;
      const mode = testCase.mode || "search";
      const started = now();

      let outcome = null;
      let errorMsg = null;
      try {
        outcome = await runProviderQuery(providerId, testCase, ctx);
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }
      const latencyMs = Math.max(0, now() - started);

      if (outcome && outcome.supported === false) {
        caseResults.push({
          id,
          category: testCase.category || mode,
          mode,
          status: "unsupported",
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

      const results = outcome?.results ?? [];
      const evalMetrics = errorMsg
        ? { failures: [errorMsg], domainMatched: false, keywordMatched: false }
        : evaluateCaseAssertions(testCase, results, outcome?.answers);
      const failures = evalMetrics.failures;
      const passed = failures.length === 0;
      const totalExcerptChars = results.reduce((sum, r) => sum + (r.excerpt?.length || 0), 0);
      const avgExcerptChars = results.length ? Math.round(totalExcerptChars / results.length) : 0;

      const entry = {
        id,
        category: testCase.category || mode,
        mode,
        status: passed ? "pass" : "fail",
        passed,
        latencyMs,
        resultCount: results.length,
        avgExcerptChars,
        domainMatched: evalMetrics.domainMatched,
        keywordMatched: evalMetrics.keywordMatched,
        costDollars: outcome?.costDollars ?? null,
        sampleUrls: results.slice(0, 3).map((r) => r.url),
        failures,
      };

      if (typeof ctx.judgeCase === "function" && !errorMsg) {
        try {
          entry.judge = await ctx.judgeCase({
            evalCase: testCase,
            resultCount: results.length,
            sampleUrls: results.slice(0, 5).map((r) => r.url),
            sampleSnippets: results.slice(0, 5).map((r) => r.excerpt.slice(0, 240)).filter(Boolean),
            deterministicPassed: passed,
          });
        } catch (judgeErr) {
          entry.judge = {
            error: judgeErr instanceof Error ? judgeErr.message : String(judgeErr),
          };
        }
      }

      caseResults.push(entry);
    }

    const evaluated = caseResults.filter((c) => c.status !== "unsupported");
    const coreCases = caseResults.filter((c) => c.mode === "search" && c.status !== "unsupported");
    const capabilityCases = caseResults.filter((c) => c.mode !== "search");
    const corePassed = coreCases.filter((c) => c.passed).length;
    const totalPassed = evaluated.filter((c) => c.passed).length;
    const totalFailed = evaluated.filter((c) => !c.passed).length;
    const latencies = evaluated.map((c) => c.latencyMs).filter((n) => typeof n === "number").sort((a, b) => a - b);
    const avgLatencyMs = latencies.length
      ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
      : 0;
    const domainChecks = evaluated.filter((c) => c.domainMatched !== null);
    const domainHitRate = domainChecks.length
      ? Number((domainChecks.filter((c) => c.domainMatched).length / domainChecks.length).toFixed(4))
      : null;
    const excerptSamples = evaluated.filter((c) => c.resultCount > 0).map((c) => c.avgExcerptChars);
    const avgExcerptChars = excerptSamples.length
      ? Math.round(excerptSamples.reduce((a, b) => a + b, 0) / excerptSamples.length)
      : 0;
    const judgeScores = evaluated
      .map((c) => c.judge?.overall)
      .filter((n) => typeof n === "number" && Number.isFinite(n));
    const avgJudgeScore = judgeScores.length
      ? Number((judgeScores.reduce((a, b) => a + b, 0) / judgeScores.length).toFixed(1))
      : null;
    const knownCosts = evaluated.map((c) => c.costDollars).filter((n) => typeof n === "number");
    const totalCostDollars =
      knownCosts.length > 0 && knownCosts.length === evaluated.length
        ? Number(knownCosts.reduce((a, b) => a + b, 0).toFixed(6))
        : null;

    providerSummaries.push({
      provider: providerId,
      label: spec.label,
      capabilities: spec.capabilities,
      evaluatedCases: evaluated.length,
      passed: totalPassed,
      failed: totalFailed,
      unsupported: caseResults.filter((c) => c.status === "unsupported").length,
      coreTotal: coreCases.length,
      corePassed,
      corePassRate: coreCases.length ? Number((corePassed / coreCases.length).toFixed(4)) : 1,
      capabilityPassed: capabilityCases.filter((c) => c.passed).length,
      capabilityTotal: capabilityCases.length,
      domainHitRate,
      avgExcerptChars,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      avgLatencyMs,
      avgJudgeScore,
      totalCostDollars,
      cases: caseResults,
    });
  }

  const totalFailedAcrossProviders = providerSummaries.reduce((sum, p) => sum + p.failed, 0);

  return {
    suite: suite.name || "AI Agent Search API Benchmark",
    description: suite.description || "",
    totalCases: suite.cases.length,
    coreCaseCount: suite.cases.filter((c) => (c.mode || "search") === "search").length,
    capabilityCaseCount: suite.cases.filter((c) => (c.mode || "search") !== "search").length,
    providers: providerSummaries,
    allPassed: totalFailedAcrossProviders === 0,
  };
}
