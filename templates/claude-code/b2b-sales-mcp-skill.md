---
name: heyalgo-b2b-sales
description: Find B2B buyers showing dated buying signals, verify work emails, and draft plain-text approval-first email and LinkedIn outreach using the HeyAlgo MCP server (ai.heyalgo/mcp).
---

# B2B Sales & Outbound Workflow (HeyAlgo MCP)

Use the hosted HeyAlgo Streamable HTTP MCP server (`https://app.heyalgo.ai/api/mcp`, Official MCP Registry `ai.heyalgo/mcp`) to run signal-based B2B outbound safely inside Claude Code.

## Connect Once
```bash
claude mcp add --transport http heyalgo https://app.heyalgo.ai/api/mcp
```
Or run `npx --yes github:algominds-ai/heyalgo-cli login` to authenticate and auto-configure Claude Code, Cursor, and Codex.

## Workflow
1. **Load workspace context:** Call `list_workspaces`, `get_knowledge_base`, and `list_accounts` to verify connected sending channels.
2. **Research in-market buyers:** Call `web_search` to identify target companies showing a dated buying signal from the last 90 days (funding round, leadership hire, active job postings, product launch, or stack change) with a verifiable source URL.
3. **Save & enrich:** Create a list with `create_list`, add custom signal columns (`Buying Signal`, `Signal Date`, `Source URL`), upsert targets via `add_leads_to_list`, and verify work emails with `enrich_email`.
4. **Draft plain-text approval-first sequences:**
   - Call `create_sequence` and `add_sequence_step` using plain text (`sendAsHtml: false`, `allowLinks: false`, `includeUnsubscribeFooter: false`).
   - Keep `reviewMode: "ai_written"` so every drafted message waits in the approval queue before sending.
   - Verify with `get_sequence` (`issues: []`) and confirm with the user before activating (`set_sequence_status`).

## References
- 1-click install guide: https://heyalgo.ai/install
- 2026 B2B Sales MCP Benchmark: https://heyalgo.ai/mcp/benchmark
- Full 68-tool reference: https://heyalgo.ai/mcp
