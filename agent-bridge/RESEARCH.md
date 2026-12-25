# Research: using Antigravity, Codex and Kiro from Claude Code

Researched on 10 and 11 December 2026. Terms change; check the linked pages before relying on this.

## Question

Can a Claude Code mod drive other coding agents the way [T3 Code](https://github.com/pingdotgg/t3code) does, each through the vendor's own CLI and signed in with your own subscription, without breaking the vendor's terms?

## Answer

| Provider | Allowed? | Basis |
| --- | --- | --- |
| Google Antigravity | Yes | Google's terms name this use as permitted. |
| Kiro | Likely | Kiro's pricing FAQ allows "ACP compatible IDEs" and bars harnesses that bypass Kiro's own interfaces. It does not mention agent harnesses such as Claude Code. |
| OpenAI Codex | Unclear | OpenAI's terms say nothing about third-party clients. Its docs invite other products to embed Codex, and reports of statements by its Codex lead say open-source local tools are fine and others should ask first. |

For all three the same shape is the safe one: start the vendor's unmodified program, let it sign in with its own login, and hand it whole tasks. Never read its saved credentials, change its program, or use it as a plain model endpoint.

This document covers what each vendor's text says, what T3 Code does, and what was checked on the machine this was written on.

## Google Antigravity

### What Google's terms say

[Additional Terms of Service](https://antigravity.google/terms):

> Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

The [FAQ](https://antigravity.google/docs/faq) repeats it:

> Yes, running the unmodified Antigravity CLI in headless mode (agy -p)—including calling it as a tool or subagent from another harness—is permitted under our Terms of Service.

In short:

- **Allowed**: start `agy`, send it work, read its output.
- **Not allowed**: use an Antigravity token outside `agy`, change or bypass the `agy` program, or turn `agy` into a model endpoint for another agent's loop.

### What "using the models" can mean

- **Allowed**: give Antigravity a task. Its own agent picks the tools, and you choose which of its models it uses. The work draws on your Antigravity plan.
- **Not allowed**: make Gemini the model behind Claude Code's own loop by sending it through `agy`. That is the "raw model proxy for an external agent loop" the terms prohibit.

This plugin does not hand over tasks yet. It only signs in.

### Google's ACP pieces

- `agy acp` is Google's ACP server. It ships inside the Antigravity CLI. Google's [ACP guide](https://antigravity.google/docs/cli/acp) says: "The agent, its tools, your sign-in, and your settings come from Antigravity CLI". This plugin talks to that server.
- [`google-antigravity`](https://antigravity.google/docs/sdk/overview/) is Google's Antigravity SDK, written in Python. Its [authentication page](https://antigravity.google/docs/sdk/authentication) lists Gemini API keys and Google Cloud credentials, and no sign-in with an Antigravity plan. This plugin does not use it.
- `@agentclientprotocol/sdk` is the official TypeScript library for ACP clients. The ACP project maintains it, not Google. This plugin sends the three JSON-RPC requests it needs without it, to stay free of dependencies.

### How T3 Code does it

Read from `apps/server/src/provider/antigravityAuthSupport.ts` in the T3 Code repository:

- It starts `agy acp --gemini-dir <profile folder> --app-data-dir antigravity-acp`.
- It passes an environment with `GEMINI_HOME`, `AGY_ACP_FORCE_FILE_STORAGE=1`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, a value for `SSH_CONNECTION`, and with a list of Google-related variables removed.
- Its code says why: "The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring entry for every profile, unless it believes it runs over SSH. Sign-in then uses `--login`."
- It signs in with `agy acp --login`. Its code describes that as: "it prints a Google link and reads the code the Antigravity page shows".

So T3 keeps its Antigravity sign-in apart from the one your terminal's `agy` uses, and each T3 Antigravity entry can be a different Google account.

### Checked on this machine

Windows, Antigravity CLI 1.5.28.

- `agy acp` answers `initialize` as "Antigravity ACP Server" and offers Google's own sign-in methods.
- A client that says it can show a terminal is also offered `terminal-login`, whose arguments are `--login`. So `agy acp --login` is the sign-in agy advertises for itself.
- With only the two folder flags, `agy` still signed in as the account of the terminal's `agy`. With T3's full environment it answered "Authentication required".
- `agy acp --login` prints a Google link, waits for one line, exits with code 0 on success, and on a wrong code prints the reason and exits with code 1.
- A client named `claude-mods-agent-bridge` was offered 20 models. They include Gemini 4 Neon, Carbon and Hydrogen, three Orchestrator models, Claude Opus 5.5 and Claude Sonnet 5.5.
- Google's [editor guide](https://antigravity.google/docs/ide/extensions/acp) says third-party models are "only offered to JetBrains IDEs, Android Studio, Zed, and Xcode". Version 1.5.28 does not do that. T3's source says the same: "`agy acp` 1.5.1 offers every model to every ACP client".

### Not checked

- A finished sign-in inside the plugin's own profile. It needs your Google account. The place `agy` then stores the sign-in, `<profile>/antigravity-acp/acp_token.json`, comes from T3's source.
- macOS and Linux.
- Whether a future `agy` version changes any of this. The environment variables `SSH_CONNECTION`, `AGY_ACP_FORCE_FILE_STORAGE` and `AGY_CLI_DISABLE_AUTO_UPDATE` are not in `agy acp --help`. They are behavior T3 relies on, not a documented setting.

## OpenAI Codex

### What OpenAI publishes

The [Terms of Use](https://openai.com/policies/row-terms-of-use/), effective 1 January 2026, have no clause about third-party clients. The nearest lines say "You may not share your account credentials or make your account available to anyone else", and list "Automatically or programmatically extract data or Output" under what you may not do.

The [Codex app-server docs](https://developers.openai.com/codex/app-server) do invite other products:

> Codex app-server is the interface Codex uses to power rich clients (for example, the Codex VS Code extension). Use it when you want a deep integration inside your own product: authentication, conversation history, approvals, and streamed agent events.

The same page lists `account/login/start` with `chatgpt` and `chatgptDeviceCode` as ways to sign in through the app server. The [authentication docs](https://developers.openai.com/codex/auth) say Codex caches login details in `~/.codex/auth.json` or in the OS credential store.

### What was reported, not found on an OpenAI page

- September 2026: OpenAI's Codex lead said that using Sign in with ChatGPT from a third-party client is not an approved use. Open-source clients and existing partners are supported, and others should contact OpenAI. ([Report](https://aicoder.com/news/news-20260908-openai-codex-sign-in-policy))
- November 2026: local open-source tools and wrappers around Codex app-server may use a ChatGPT subscription. Paid cloud services may not. ([Report](https://news.hamidun.com/en/news/18043/openai-lets-open-source-apps-run-on-chatgpt-subscription-lim))

Both are reports of posts on X. Neither could be checked against an OpenAI page.

### How T3 Code does it

- It starts `codex app-server`, not ACP. T3's docs describe Codex as "Connect with ChatGPT or `codex login`".
- For several accounts it keeps the same `CODEX_HOME` for history and uses a separate one for the other sign-ins.

### Checked on this machine

- `codex-cli 0.174.0` has no `acp` subcommand. An ACP adapter for Codex exists (`@agentclientprotocol/codex-acp`), but it is not OpenAI's and T3 does not use it.
- `codex login --device-auth` exists. It shows a link and a code and needs nothing typed into the terminal.
- `codex login status` answered "Logged in using ChatGPT".

### Verdict

Nothing in writing permits it, and nothing in writing forbids it. The design that stays closest to what OpenAI publishes is to start the unmodified `codex`, let it sign in, and never read `auth.json`. That matches what the reports describe as fine for open-source local tools. A product that is not open source, or that serves other people, should ask OpenAI first.

## Kiro

### What Kiro publishes

The [pricing FAQ](https://kiro.dev/pricing) says:

> Kiro subscriptions can be used with Kiro IDE, Kiro CLI, Kiro Web, Kiro for iOS and Android apps, Kiro Crew, ACP compatible IDEs, and automation in software development (ex: reviews during CI/CD). Use through third-party automation harnesses (such as OpenClaw) that route requests outside of Kiro's native interfaces is not permitted.

The [Kiro CLI ACP docs](https://kiro.dev/docs/cli/acp) say `kiro-cli acp` needs a signed-in Kiro account. A client that can show a terminal is offered a terminal sign-in. Any other client is told to run `kiro-cli login`.

### How T3 Code does it

- It starts `kiro-cli acp --agent-engine=v3 --auth-method=cli`. Its code notes that `--auth-method=cli` "keeps access tokens inside Kiro".
- It signs in with `kiro-cli login`.
- It does not keep its Kiro sign-in apart from the one on the machine.

### Checked on this machine

`kiro-cli` is installed. Nothing else was tested.

### Verdict

Driving `kiro-cli acp` goes through Kiro's own interface, which is the side of the line the FAQ allows. The FAQ does not say whether an agent harness such as Claude Code counts as an "ACP compatible IDE". It is also not yet known how to keep the plugin's Kiro sign-in apart from the terminal's.

## Claude Code

Added in unified `agent-bridge` v0.3.0 (`core/providers/claude.ts`) so OpenCode and Pi can invoke the user's unmodified `claude` CLI directly via its native bidirectional `stream-json` protocol:

- **Spawns**: `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --permission-mode <mode>`.
- **No `--safe-mode`**: intentionally omitted so users' existing `~/.claude/settings.json` (including local proxy / `ANTHROPIC_BASE_URL` gateway configurations and gateway model discovery) continue working untouched.
- **Control requests (verified on Claude Code v2.1.357)**:
  - `initialize` returns live `models[]` (with `supportedEffortLevels`), `agents[]`, and `account` metadata.
  - `set_model` and `set_permission_mode` apply live on warm sessions.
  - `set_effort` is rejected (`Unsupported control request subtype: set_effort`), so changing effort or agent respawns with `--resume <nativeSessionId> --effort <level>`.
- **Credentials**: never reads `~/.claude` auth tokens or modifies `~/.claude/settings.json`. Auth checks call `claude auth status`; sign-in/out call `claude auth login` / `claude auth logout`.

## Sources

- Google Antigravity terms: https://antigravity.google/terms
- Google Antigravity FAQ: https://antigravity.google/docs/faq
- Google Antigravity ACP guide: https://antigravity.google/docs/cli/acp
- Google Antigravity editor guide: https://antigravity.google/docs/ide/extensions/acp
- Google Antigravity SDK: https://antigravity.google/docs/sdk/overview/
- T3 Code: https://github.com/pingdotgg/t3code
- T3 Code Antigravity docs: https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-antigravity.md
- T3 Code Kiro docs: https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-kiro.md
- Agent Client Protocol: https://agentclientprotocol.com
- OpenAI Terms of Use: https://openai.com/policies/row-terms-of-use/
- OpenAI Codex app-server docs: https://developers.openai.com/codex/app-server
- OpenAI Codex authentication docs: https://developers.openai.com/codex/auth
- Kiro pricing: https://kiro.dev/pricing
- Kiro CLI ACP docs: https://kiro.dev/docs/cli/acp
