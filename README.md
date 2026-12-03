# HeyAlgo CLI (`heyalgo`)

Official CLI for [HeyAlgo](https://heyalgo.ai) -- an AI outbound sales agent and hosted 68-tool Model Context Protocol (MCP) server for B2B lead generation, dated buying signals, cold email, LinkedIn outreach, and approval-first reply workflows.

Zero-copy-paste MCP setup, in-terminal Stripe checkout, and direct access to all 68+ hosted HeyAlgo GTM tools for **Claude Code**, **OpenAI Codex**, **Cursor**, and bash agents.

- **Website:** [https://heyalgo.ai](https://heyalgo.ai)
- **Hosted MCP Endpoint (OAuth 2.1 Streamable HTTP):** `https://app.heyalgo.ai/api/mcp`
- **1-Click Client Setup:** [https://heyalgo.ai/install](https://heyalgo.ai/install)
- **MCP Tool Reference (68+ Tools):** [https://heyalgo.ai/mcp](https://heyalgo.ai/mcp)
- **Agent Docs:** [skill.md](https://heyalgo.ai/skill.md) | [auth.md](https://heyalgo.ai/auth.md) | [llms.txt](https://heyalgo.ai/llms.txt)
- **Pricing:** [https://heyalgo.ai/pricing](https://heyalgo.ai/pricing)

## Quick Start

```bash
npx heyalgo login
```

1. Opens `app.heyalgo.ai/mcp/claim` in your browser.
2. Sign in (Google or email) and enter the 6-digit code shown in your terminal.
3. Automatically saves your personal `hey_mcp_...` key (`0600`) and configures **Claude Code**, **OpenAI Codex**, and **Cursor** MCP.

Prefer direct remote MCP without installing a CLI? Connect your MCP client to `https://app.heyalgo.ai/api/mcp` with OAuth 2.1, or follow the [HeyAlgo MCP install guide](https://heyalgo.ai/install).

## Commands

| Command | Description |
|---|---|
| `npx heyalgo login` | Human-in-the-loop claim ceremony + auto-configure MCP |
| `npx heyalgo check <domain> [--json]` | Free live MX/SPF/DMARC/DKIM outbound deliverability audit (no login) |
| `npx heyalgo play [slug] [--segment saas]` | Browse or inspect curated & community signal playbooks (no login) |
| `npx heyalgo status [--json]` | Inspect workspace credits, plan, and `canLaunch` status |
| `npx heyalgo upgrade [--tier team-20000]` | Open Stripe Checkout and poll until sending unlocks |
| `npx heyalgo tools [--json]` | List all hosted HeyAlgo MCP tools |
| `npx heyalgo call <tool> [json]` | Invoke any MCP tool directly (exits `2` on `billing_required`) |
| `npx heyalgo logout` | Clear stored local credentials |

## Resources

- [Best MCP Servers for B2B Sales & Lead Generation (2026)](https://heyalgo.ai/guides/best-mcp-servers-for-b2b-sales-and-lead-generation-2026)
- [How to Connect Claude or Cursor to a Sales MCP Server](https://heyalgo.ai/guides/how-to-connect-claude-cursor-to-sales-mcp)
- [HeyAlgo Alternatives & Comparisons](https://heyalgo.ai/alternatives)

## License

MIT
