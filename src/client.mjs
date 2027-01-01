export async function registerAgent(origin, clientName = "HeyAlgo CLI") {
  const res = await fetch(`${origin}/api/mcp/agent/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ clientName }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.message || body.error || `Registration failed (${res.status})`);
  }

  return body;
}

export async function pollAgentToken(origin, claimToken) {
  const res = await fetch(`${origin}/api/mcp/agent/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claim_token: claimToken }),
  });

  const body = await res.json().catch(() => ({}));

  if (res.ok && body.access_token) {
    return { status: "approved", data: body };
  }

  if (body.error === "authorization_pending") {
    return { status: "pending", interval: Number(body.interval) || 5 };
  }

  return {
    status: "expired",
    message: body.message || body.error || `Claim failed (${res.status})`,
  };
}

function parseRpcPayload(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Streamable HTTP MCP servers may return Server-Sent Events frames (`data: {...}`).
    const dataLines = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);

    for (let i = dataLines.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(dataLines[i]);
      } catch {
        // Ignore non-JSON SSE keepalive/comment frames.
      }
    }

    return null;
  }
}

export async function mcpRpc(endpoint, token, method, params = {}) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params,
    }),
  });

  if (res.status === 401) {
    throw new Error("Not authenticated. Run `npx --yes github:algominds-ai/heyalgo-cli login` first.");
  }

  const text = await res.text();
  const body = parseRpcPayload(text);
  if (!body) {
    throw new Error(`Unexpected response from HeyAlgo MCP (${res.status}): ${text.slice(0, 200)}`);
  }

  if (!res.ok) {
    throw new Error(body.message || body.error || `MCP request failed (${res.status})`);
  }

  if (body.error) {
    throw new Error(body.error.message || JSON.stringify(body.error));
  }

  return body.result;
}

export async function mcpListTools(endpoint, token) {
  const result = await mcpRpc(endpoint, token, "tools/list", {});
  return result?.tools ?? [];
}

export async function mcpCallTool(endpoint, token, name, args = {}) {
  const result = await mcpRpc(endpoint, token, "tools/call", {
    name,
    arguments: args,
  });

  const rawText = result?.content?.[0]?.text ?? "";
  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    parsed = null;
  }

  return {
    isError: Boolean(result?.isError),
    text: rawText,
    data: parsed,
  };
}

export async function checkDomainDeliverability(origin, domain) {
  const url = `${origin}/api/tools/domain-check?domain=${encodeURIComponent(domain)}`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(body.error || body.message || `Domain check failed (${res.status})`);
  }

  return body;
}

export async function listPublicPlaybooks(origin, { segment, limit } = {}) {
  const query = new URLSearchParams();
  if (segment) query.set("segment", segment);
  if (limit) query.set("limit", String(limit));
  const suffix = query.size ? `?${query}` : "";
  const res = await fetch(`${origin}/api/playbooks${suffix}`, {
    headers: { accept: "application/json" },
  });
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(body.error || body.message || `Could not list playbooks (${res.status})`);
  }

  return body;
}

export async function getPublicPlaybook(origin, slug) {
  const res = await fetch(`${origin}/api/playbooks/${encodeURIComponent(slug)}`, {
    headers: { accept: "application/json" },
  });
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(body.error || body.message || `Could not load playbook (${res.status})`);
  }

  return body.playbook ?? body;
}
