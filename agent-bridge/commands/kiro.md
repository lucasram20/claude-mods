---
description: Run a task or check status/models with Kiro CLI (ACP v3)
---
Use the unified Agent Bridge MCP tools for Kiro (`kiro-cli acp --agent-engine=v3 --auth-method=cli`):
- If `$ARGUMENTS` is empty or `status`, call `kiro_status` and summarize installed/signedIn status, agents, models, and effort levels.
- If `$ARGUMENTS` is `sessions`, call `kiro_sessions`.
- If `$ARGUMENTS` starts with `close`, call `kiro_close` (passing a sessionId if given).
- Otherwise call `kiro_run` with `prompt: $ARGUMENTS` and report the text, tool calls, and sessionId (and note any `deniedPermissionPrompts`).
