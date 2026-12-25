# claude-mods

Personal mods for Claude Code. Each mod lives in its own folder and is self-contained.

| Folder | What it is | Ships as |
| --- | --- | --- |
| `statusline/` | Status line (TypeScript, dependency-free installer) | npm package `claude-mods-statusline`, released automatically |
| `better-diff/` | Claude Code plugin (a `ui.render` hooks module) | Not published; installed from a clone |
| `agent-bridge/` | Unified bridge for Google Antigravity (`agy acp`, isolated profile), Kiro (`kiro-cli acp` v3), and Claude Code (`claude` `stream-json`) across OpenCode, Pi, and Claude Code MCP (`claude/`) | Not published; installed via `agent-bridge/cli/` or from a clone |

A change belongs to one mod. Don't let `statusline/`, `better-diff/` and `agent-bridge/` import from each other.

## Commits and releases (read this first)

Every push to `main` that touches `statusline/` runs semantic-release, which reads **every commit since the last tag**, including ones about other mods. Only `feat`, `fix`, `perf`, `revert` and breaking changes release (see `statusline/.releaserc.json`).

- Use [Conventional Commits](https://www.conventionalcommits.org): `type(scope): subject`.
- **`better-diff` and `agent-bridge` commits must never be `feat`, `fix` or `perf`.** Use `chore(<mod>):` or `docs(<mod>):`, otherwise the next statusline release picks them up as a statusline patch.
- Statusline changes that should ship use `feat(statusline):` or `fix(statusline):`. Anything that shouldn't release uses `docs`, `ci`, `chore`, `test`, `refactor` or `style`.
- Never put `!` or a `BREAKING CHANGE:` footer in a commit unless a minor statusline release is intended.
- Don't edit `version` in `statusline/package.json`; the version lives in the git tag.
- Only commit or push when asked. Push straight to `main`; there is no branch protection.
- End commit messages with the `Co-Authored-By:` line the session gives you.

## CI and workflows

- `.github/workflows/ci-statusline.yml`: statusline tests (3 OS x Node 22 and 24). Called by `publish.yml`.
- `.github/workflows/publish.yml`: the release. **Keep this file name and its `release` job**; npm trusted publishing is tied to the name. Keep the `test` job id so check names stay `Release / test / ...`.
- `.github/workflows/ci-better-diff.yml`: validates and tests the plugin with Claude Code itself.
- `.github/workflows/ci-agent-bridge.yml`: runs on GitHub-hosted runners (`ubuntu-latest`, `windows-latest`, `macos-latest`, plus `workflow_dispatch`), typechecking and testing `core/`, `opencode/`, `pi/`, and `claude/` against offline fake fixtures, then validating `opencode/package.json`, `pi/package.json`, and the Claude Code plugin.
- Each workflow only runs for its own folder (`paths:` filters). A new mod gets its own `ci-<mod>.yml`; don't fold it into another mod's workflow.
- After a push that changes workflows, check the runs with `gh run list` and confirm no new tag appeared.

## Code rules

- Smallest change that works. Reuse what's in the folder, then the standard library, then an installed dependency. Don't add a dependency for a few lines, and don't add abstractions, options or files for later.
- TypeScript, strict. No semicolons, single quotes, 2-space indent, `const` over `let`, small functions, named exports.
- Comments say **why**, not what. Mark a deliberate shortcut with a `ponytail:` comment naming its limit and the upgrade path.
- Non-trivial logic leaves one runnable check behind. Don't add test frameworks.
- Never commit secrets: `.env` files are ignored.
- User-facing text is plain and short. Update the mod's guide (or README) and the root README table when behavior or install steps change.

### statusline/

- Node 22+, `node:test`, ES modules compiled with `tsc`; imports use the `.ts` extension.
- `src/runtime/` is copied to the user's machine and runs on every status update: **Node built-ins only, no dependencies**, no work that waits on the network. Cache on disk, refresh in the background.
- **The package has no dependencies, on purpose** (Socket's supply chain score drops on any dependency with an alert, and `npx` installs faster without them). The installer prompts with `node:readline`. Don't add a runtime dependency; if a few lines of Node can't do it, ask first.
- `statusline/README.md` is what npm shows: keep it to a short description, the repo link and the license. Usage docs go in `statusline/GUIDE.md`, development and release notes in `statusline/DEVELOPMENT.md`.
- Anything in `src/installer/` that edits `settings.json` must back it up first, leave other keys alone, and only remove what it installed (identified by `MARKER`).
- Check with `npm run check`, then `npm run build`, from `statusline/`.

### better-diff/

- A hooks module: `hooks/register.tsx` is built from `$.ui.resolve(e)` elements, with no DOM and no Node. Its API types come from Claude Code's `plugin-authoring` skill; read those instead of guessing.
- It must never break the default diff. Return `next(e)` for anything it doesn't draw (errors, staged edits, empty patches, terminals under `SPLIT_MIN_COLUMNS`), and keep the `.catch` that falls back to it.
- Text the engine draws can't hold control characters other than tab and newline, or the whole tree is refused. Run file content and paths through `clean()` (CRLF files carry `\r`).
- Check with `claude plugin validate ./better-diff` and `claude plugin test ./better-diff`. Tests exercise the tree, not the paint, so look at a real Edit after any layout change, then run `/reload-plugins`.
- When writing test or source files that contain backslashes or control characters, use the Write/Edit tools, not shell heredocs; the shell eats them.

### agent-bridge/

- Dedicated subfolders keep each layer separate: `core/` (shared dependency-free ACP JSON-RPC client, 4-mode permission policy, warm session pool, and `providers/antigravity.ts`, `providers/kiro.ts`, `providers/claude.ts`), `opencode/` (OpenCode v2 dual server + TUI plugin with `package.json` exporting `.` and `./tui`, first-class `agy-acp` / `kiro-acp` / `claude-acp` providers, RPC, and native TUI dialogs), `pi/` (installable Pi v1.8 package with `pi/package.json`, first-class `agy-acp` / `kiro-acp` / `claude-acp` providers, `streamSimple`, and native TUI dialogs), and `claude/` + `hooks/` (unified Claude Code MCP plugin backed by `core/bridge.ts` + zero-token `hooks/register.ts` mod commands, replacing legacy `server/` and `commands/*.md`).
- Starts the vendors' unmodified CLIs (`agy acp` in an isolated `~/.agent-bridge/antigravity` profile, `kiro-cli acp --agent-engine=v3 --auth-method=cli` using the installed `kiro-cli` login, and `claude -p --input-format stream-json --output-format stream-json` without `--safe-mode` so local proxy/settings stay active). Never reads saved credentials, modifies CLIs, poses as an editor, or proxies raw model loops. `RESEARCH.md` records what each vendor's terms allow.
- Antigravity isolation/ACP follows T3 Code's `antigravityAuthSupport.ts` and `AntigravityAcpSupport.ts`; Kiro ACP v3 follows T3 Code's `packages/provider-kiro/`. Check there first when either CLI changes behavior.
- TypeScript, run directly by Node 22.18+, so the code must stay erasable (`erasableSyntaxOnly` is on). No runtime dependencies (`@opencode/plugin` and Pi are host-provided).
- Tests run completely offline against `test/fixtures/fake-agy.mjs`, `test/fixtures/fake-kiro.mjs`, and `test/fixtures/fake-claude.mjs` and need no live accounts.
- Check with `npm run check` from `agent-bridge/` (or trigger `.github/workflows/ci-agent-bridge.yml` on GitHub-hosted runners), then `claude plugin validate ./agent-bridge` from the root. `claude plugin test` does not apply, because the plugin has no hooks module.
