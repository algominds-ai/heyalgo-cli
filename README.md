# HeyAlgo CLI (`heyalgo`)

Zero-copy-paste MCP setup, in-terminal Stripe checkout, and direct access to all 68+ hosted HeyAlgo GTM tools for **Claude Code**, **OpenAI Codex**, **Cursor**, and bash agents.

## Quick Start

```bash
npx heyalgo login
```

1. Opens `app.heyalgo.ai/mcp/claim` in your browser.
2. Sign in (Google or email) and enter the 6-digit code shown in your terminal.
3. Automatically saves your personal `hey_mcp_...` key (`0600`) and configures **Claude Code** and **Cursor** MCP.

## Commands

| Command | Description |
|---|---|
| `npx heyalgo login` | Human-in-the-loop claim ceremony + auto-configure MCP |
| `npx heyalgo status [--json]` | Inspect workspace credits, plan, and `canLaunch` status |
| `npx heyalgo upgrade [--tier team-20000]` | Open Stripe Checkout and poll until sending unlocks |
| `npx heyalgo tools [--json]` | List all hosted HeyAlgo MCP tools |
| `npx heyalgo call <tool> [json]` | Invoke any MCP tool directly (exits `2` on `billing_required`) |
| `npx heyalgo logout` | Clear stored local credentials |

## License

MIT
