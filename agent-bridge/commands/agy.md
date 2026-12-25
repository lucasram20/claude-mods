---
description: Run a task or check status/models with Google Antigravity CLI (isolated ACP profile)
---
Use the unified Agent Bridge MCP tools for Google Antigravity (`agy acp`, isolated profile):
- If `$ARGUMENTS` is empty or `status`, call `agy_status` and summarize installed/signedIn status, models, and effort levels.
- If `$ARGUMENTS` is `sessions`, call `agy_sessions`.
- If `$ARGUMENTS` starts with `close`, call `agy_close` (passing a sessionId if given).
- Otherwise call `agy_run` with `prompt: $ARGUMENTS` and report the text, tool calls, and sessionId (and note any `deniedPermissionPrompts`).
