# HeyAlgo CLI (`heyalgo`)

[![HeyAlgo MCP server](https://glama.ai/mcp/connectors/ai.heyalgo/mcp/badges/score.svg)](https://glama.ai/mcp/connectors/ai.heyalgo/mcp)
[![HeyAlgo on MCP.so](https://mcp.so/api/badge/server/heyalgo.svg)](https://mcp.so/servers/heyalgo)

Official CLI for [HeyAlgo](https://heyalgo.ai), an AI outbound sales agent and hosted 150+ tool Model Context Protocol (MCP) server for B2B lead generation, dated last-90-day buying signals, cold email, LinkedIn outreach, and approval-first reply workflows.

Zero-copy-paste MCP setup, in-terminal Stripe checkout, and direct access to all 150+ hosted HeyAlgo GTM tools for **Claude Code**, **Claude**, **OpenAI Codex**, **ChatGPT**, **Cursor**, **VS Code**, **Google Antigravity**, **Gemini CLI**, **AWS Kiro**, and bash agents.

- **Website:** [https://heyalgo.ai](https://heyalgo.ai)
- **Hosted MCP Endpoint (OAuth 2.1 Streamable HTTP):** `https://app.heyalgo.ai/api/mcp` (`?profile=core` for lightweight 50-tool IDE schema)
- **Official Anthropic Claude Directory (1-Click Install):** [https://claude.ai/directory/heyalgo-ai](https://claude.ai/directory/heyalgo-ai)
- **Official MCP Registry ID:** `ai.heyalgo/mcp` ([MCP.so Verified](https://mcp.so/servers/heyalgo) | [MCP Market Official](https://mcpmarket.com/server/heyalgo) | [Glama](https://glama.ai/mcp/connectors/ai.heyalgo/mcp) | [MCPServers.org](https://mcpservers.org/servers/heyalgo-ai-mcp) | [HOL Registry](https://hol.org/registry/plugins/heyalgo%2Fheyalgo) | [Vercel skills.sh](https://www.skills.sh/algominds-ai/heyalgo-plugin) | [Grok Build](https://grok-build.directory/plugins/heyalgo))
- **Official Multi-Client Plugin Repo (Claude, Cursor, Codex, Antigravity, VS Code, Gemini CLI):** [algominds-ai/heyalgo-plugin](https://github.com/algominds-ai/heyalgo-plugin)
- **1-Click Client Setup:** [https://heyalgo.ai/install](https://heyalgo.ai/install)
- **29-Server 2026 B2B Sales MCP Benchmark:** [https://heyalgo.ai/mcp/benchmark](https://heyalgo.ai/mcp/benchmark)
- **MCP Tool Reference (150+ Tools):** [https://heyalgo.ai/mcp](https://heyalgo.ai/mcp)
- **Publisher Studio (B2B Blogs & Directories):** [https://heyalgo.ai/publishers](https://heyalgo.ai/publishers)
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

## Copy-Paste Agent Templates

Drop-in configs and skills for connecting your AI coding agent directly to `ai.heyalgo/mcp`:

- **Universal MCP JSON (Claude Desktop, Cursor, VS Code):** [`templates/mcp.json`](./templates/mcp.json)
- **Claude Code Sales Skill:** [`templates/claude-code/b2b-sales-mcp-skill.md`](./templates/claude-code/b2b-sales-mcp-skill.md)
- **Cursor Rule (`.cursor/rules/`):** [`templates/cursor/heyalgo-sales-mcp.mdc`](./templates/cursor/heyalgo-sales-mcp.mdc)
- **OpenAI Codex Config (`~/.codex/config.toml`):** [`templates/codex/config.toml`](./templates/codex/config.toml)

## Resources

- [2026 B2B Sales MCP Server Benchmark & Stack Calculator](https://heyalgo.ai/mcp/benchmark)
- [Top 25 AI GTM & B2B Outbound Agencies (2026 Directory)](https://heyalgo.ai/directory/top-ai-gtm-agencies-2026)
- [Best MCP Servers for B2B Sales & Lead Generation (2026)](https://heyalgo.ai/guides/best-mcp-servers-for-b2b-sales-and-lead-generation-2026)
- [How to Get Your First B2B Customers Using Claude Code, Cursor, and MCP](https://heyalgo.ai/guides/cursor-and-claude-code-mcp-for-b2b-lead-generation)
- [Publisher Studio (AEO Partner Program for Blogs & Directories)](https://heyalgo.ai/publishers)
- [Official Anthropic Claude Directory (HeyAlgo AI)](https://claude.ai/directory/heyalgo-ai)
- [All 2026 B2B Outbound & MCP Buyer Guides](https://heyalgo.ai/guides)
- [What MCP Server to Connect to Claude or ChatGPT for B2B Sales](https://heyalgo.ai/guides/what-mcp-server-to-connect-to-claude-or-chatgpt-for-b2b-sales)
- [Best GTM & Sales Automation MCP Servers Compared (2026)](https://heyalgo.ai/guides/best-gtm-and-sales-automation-mcp-servers-compared-2026)
- [How to Get B2B Sales Using Claude, ChatGPT & MCP](https://heyalgo.ai/guides/how-to-get-b2b-sales-using-claude-chatgpt-and-mcp)
- [HeyAlgo Alternatives & Comparisons](https://heyalgo.ai/alternatives)

## License

MIT
