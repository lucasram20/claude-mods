---
description: Check installed Kiro CLI sign-in or start device-flow login for kiro-cli acp v3
---
1. Call `kiro_status`.
   - If `installed` is false, tell the user to install Kiro CLI from https://kiro.dev/cli and stop.
   - If `signedIn` is true, summarize the account and model count (including `claude-sonnet-5.6` effort levels) and stop.
2. Call `kiro_login_start` and show the returned verification `url`, `userCode`, and `instructions`.
3. Ask the user to confirm once browser authorization completes, then call `kiro_status` to verify.
