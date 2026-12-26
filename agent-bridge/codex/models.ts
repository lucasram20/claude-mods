import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { ModelOption } from '../core/types.ts'
import {
  CODEX_SHIM_LOCAL_API_KEY,
  DEFAULT_CODEX_BRIDGE_HOST,
  DEFAULT_CODEX_BRIDGE_PORT,
} from './server.ts'

export const CODEX_SHIM_MANAGED_TAG = 'agent-bridge'
export const CODEX_TOML_MANAGED_BEGIN = '# >>> agent-bridge managed >>>'
export const CODEX_TOML_MANAGED_END = '# <<< agent-bridge managed <<<'

export interface CodexShimModelEntry {
  slug: string
  model: string
  display_name: string
  provider: 'openai-responses'
  base_url: string
  api_key: string
  index: number
  max_context_limit: number
  max_output_tokens?: number
  no_image_support?: boolean
  managed_by: typeof CODEX_SHIM_MANAGED_TAG
}

/** Curated fallback models when a user installs before signing in to `agy` or `kiro-cli`. */
const FALLBACK_AGY_MODELS: readonly ModelOption[] = [
  { id: 'gemini-4-neon', name: 'Gemini Neon', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
  { id: 'gemini-4-carbon', name: 'Gemini Carbon', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
  { id: 'gemini-helium', name: 'Gemini Helium', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
  { id: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', contextWindow: 1_000_000, maxOutputTokens: 64_000, input: ['text', 'image'] },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', contextWindow: 1_000_000, maxOutputTokens: 64_000, input: ['text', 'image'] },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', contextWindow: 1_048_576, maxOutputTokens: 65_536, input: ['text', 'image'] },
]

const AGY_DISPLAY_RANK: readonly string[] = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-helium',
  'gemini-4-hydrogen',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
]

function sortAgyModelsForCodex(models: readonly ModelOption[]): ModelOption[] {
  const rankOf = (id: string): number => {
    const idx = AGY_DISPLAY_RANK.indexOf(id.toLowerCase())
    return idx >= 0 ? idx : 500
  }
  return [...models].sort((a, b) => rankOf(a.id) - rankOf(b.id))
}

const FALLBACK_KIRO_MODELS: readonly ModelOption[] = [
  { id: 'claude-sonnet-5.6', name: 'Claude Sonnet 5.6', contextWindow: 1_000_000, maxOutputTokens: 32_000, input: ['text', 'image'] },
  { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', contextWindow: 1_000_000, maxOutputTokens: 32_000, input: ['text', 'image'] },
  { id: 'auto', name: 'Auto', contextWindow: 1_000_000, maxOutputTokens: 32_000, input: ['text'] },
]

/**
 * Priority rank for Kiro models in Codex's picker so flagship models appear first
 * (ahead of `auto`, `amazon-ergo`, and older tiers).
 */
const KIRO_DISPLAY_RANK: readonly string[] = [
  'claude-sonnet-5.6',
  'claude-opus-5.5',
  'claude-sonnet-5.5',
  'claude-haiku-5.5',
  'gpt-5.6-luna',
  'gpt-5.6-terra',
  'gpt-5.6-sol',
  'grok-4.7',
  'kimi-k3',
  'claude-opus-5',
  'claude-sonnet-5',
  'claude-opus-4.8',
  'claude-opus-4.7',
  'claude-opus-4.6',
  'claude-sonnet-4.6',
]

function prettyModelLabel(model: ModelOption): string {
  const raw = (model.name || model.id).trim()
  // Keep already human-formatted names (e.g. "Gemini Helium", "Claude Sonnet 5.6").
  if (raw !== model.id.trim() && /[A-Z ]/.test(raw)) return raw
  return raw
    .split('-')
    .map((part) => {
      const lower = part.toLowerCase()
      if (lower === 'gpt') return 'GPT'
      if (lower === 'glm') return 'GLM'
      if (/^\d/.test(part)) return part
      return part.charAt(0).toUpperCase() + part.slice(1)
    })
    .join(' ')
}

function sortKiroModelsForCodex(models: readonly ModelOption[]): ModelOption[] {
  const rankOf = (id: string): number => {
    const lower = id.toLowerCase()
    const explicit = KIRO_DISPLAY_RANK.indexOf(lower)
    if (explicit >= 0) return explicit
    if (lower === 'auto') return 900
    if (lower === 'amazon-ergo') return 901
    return 500
  }
  return [...models].sort((a, b) => rankOf(a.id) - rankOf(b.id))
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function ensureBackup(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  const backupPath = `${filePath}.bak-pre-agent-bridge`
  if (!existsSync(backupPath)) {
    copyFileSync(filePath, backupPath)
  }
  return backupPath
}

/**
 * Builds `codex-shim` `models.json` entries for Antigravity (`agy-acp/*`) and Kiro (`kiro-acp/*`),
 * pointing to Agent Bridge's local loopback ACP server (`http://127.0.0.1:18765/v1`).
 */
export function buildCodexShimModelEntries(input: {
  antigravityModels?: readonly ModelOption[]
  kiroModels?: readonly ModelOption[]
  baseUrl?: string
  apiKey?: string
}): CodexShimModelEntry[] {
  const baseUrl = (input.baseUrl ?? `http://${DEFAULT_CODEX_BRIDGE_HOST}:${DEFAULT_CODEX_BRIDGE_PORT}/v1`).replace(/\/+$/, '')
  const apiKey = input.apiKey ?? CODEX_SHIM_LOCAL_API_KEY
  const agy = sortAgyModelsForCodex(
    input.antigravityModels && input.antigravityModels.length > 0 ? input.antigravityModels : FALLBACK_AGY_MODELS,
  )
  const kiro = sortKiroModelsForCodex(
    input.kiroModels && input.kiroModels.length > 0 ? input.kiroModels : FALLBACK_KIRO_MODELS,
  )

  const entries: CodexShimModelEntry[] = []
  const seen = new Set<string>()
  // `codex-shim` computes `priority = max(1, 1000 - index)` and Codex sorts `priority` ascending.
  // Assigning descending indices from 900 yields priority 100, 101, 102... so Agent Bridge's
  // Antigravity & Kiro ACP models appear right at the top of Codex's `/model` list in exact order.
  let nextIndex = 900

  const pushEntry = (prefix: 'agy-acp' | 'kiro-acp', providerLabel: string, model: ModelOption) => {
    const slug = `${prefix}-${slugify(model.id)}`
    if (!model.id.trim() || seen.has(slug)) return
    seen.add(slug)
    const hasVision = Boolean(model.input?.includes('image'))
    entries.push({
      slug,
      model: `${prefix}/${model.id}`,
      display_name: `${providerLabel} — ${prettyModelLabel(model)}`,
      provider: 'openai-responses',
      base_url: baseUrl,
      api_key: apiKey,
      index: nextIndex--,
      max_context_limit: model.contextWindow ?? 200_000,
      ...(model.maxOutputTokens ? { max_output_tokens: model.maxOutputTokens } : {}),
      no_image_support: !hasVision,
      managed_by: CODEX_SHIM_MANAGED_TAG,
    })
  }

  for (const model of agy) pushEntry('agy-acp', 'Antigravity ACP', model)
  for (const model of kiro) pushEntry('kiro-acp', 'Kiro ACP', model)
  return entries
}

function isManagedShimEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const rec = entry as Record<string, unknown>
  if (rec.managed_by === CODEX_SHIM_MANAGED_TAG) return true
  const model = typeof rec.model === 'string' ? rec.model : ''
  const slug = typeof rec.slug === 'string' ? rec.slug : ''
  return (
    model.startsWith('agy-acp/') ||
    model.startsWith('kiro-acp/') ||
    slug.startsWith('agy-acp-') ||
    slug.startsWith('kiro-acp-')
  )
}

/** Identifies legacy OmniRoute Kiro proxy entries (`omni-kiro-*` / `kr/*` on `127.0.0.1:20128`). */
export function isLegacyOmniKiroEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const rec = entry as Record<string, unknown>
  if (isManagedShimEntry(rec)) return false
  const slug = typeof rec.slug === 'string' ? rec.slug.toLowerCase() : ''
  const model = typeof rec.model === 'string' ? rec.model.toLowerCase() : ''
  const baseUrl = String(rec.base_url ?? rec.baseUrl ?? '').toLowerCase()
  if (slug.startsWith('omni-kiro-')) return true
  return model.startsWith('kr/') && /127\.0\.0\.1:20128|localhost:20128/.test(baseUrl)
}

/**
 * Merges Agent Bridge's Antigravity & Kiro ACP entries into `~/.codex-shim/models.json`,
 * preserving every existing user, `larp`, or BYOK model untouched.
 * When `replaceLegacyOmniKiro` is true, also removes stale OmniRoute Kiro proxy entries (`omni-kiro-*`).
 */
export function mergeCodexShimModels(
  modelsJsonPath: string,
  entries: readonly CodexShimModelEntry[],
  options: { replaceLegacyOmniKiro?: boolean } = {},
): {
  modelsJsonPath: string
  addedCount: number
  preservedCount: number
  removedLegacyCount: number
  backupPath?: string
} {
  const backupPath = ensureBackup(modelsJsonPath)
  let root: Record<string, unknown> = { models: [] }
  let listKey: 'models' | 'customModels' = 'models'
  let existingRows: unknown[] = []

  if (existsSync(modelsJsonPath)) {
    const raw = readFileSync(modelsJsonPath, 'utf8').replace(/^\uFEFF/, '').trim()
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        existingRows = parsed
      } else if (parsed && typeof parsed === 'object') {
        root = { ...(parsed as Record<string, unknown>) }
        if (Array.isArray(root.models)) {
          existingRows = root.models
        } else if (Array.isArray(root.customModels)) {
          listKey = 'customModels'
          existingRows = root.customModels
        }
      }
    }
  }

  let removedLegacyCount = 0
  const preserved = existingRows.filter((row) => {
    if (isManagedShimEntry(row)) return false
    if (options.replaceLegacyOmniKiro && isLegacyOmniKiroEntry(row)) {
      removedLegacyCount += 1
      return false
    }
    return true
  })
  root[listKey] = [...preserved, ...entries]
  mkdirSync(dirname(modelsJsonPath), { recursive: true })
  writeFileSync(modelsJsonPath, `${JSON.stringify(root, null, 2)}\n`, 'utf8')
  return {
    modelsJsonPath,
    addedCount: entries.length,
    preservedCount: preserved.length,
    removedLegacyCount,
    ...(backupPath ? { backupPath } : {}),
  }
}

export function removeCodexShimModels(modelsJsonPath: string): { modelsJsonPath: string; removedCount: number } {
  if (!existsSync(modelsJsonPath)) return { modelsJsonPath, removedCount: 0 }
  const raw = readFileSync(modelsJsonPath, 'utf8').replace(/^\uFEFF/, '').trim()
  if (!raw) return { modelsJsonPath, removedCount: 0 }
  const parsed: unknown = JSON.parse(raw)
  if (Array.isArray(parsed)) {
    const kept = parsed.filter((row) => !isManagedShimEntry(row))
    const removedCount = parsed.length - kept.length
    if (removedCount > 0) writeFileSync(modelsJsonPath, `${JSON.stringify(kept, null, 2)}\n`, 'utf8')
    return { modelsJsonPath, removedCount }
  }
  if (parsed && typeof parsed === 'object') {
    const root = { ...(parsed as Record<string, unknown>) }
    const listKey = Array.isArray(root.models)
      ? 'models'
      : Array.isArray(root.customModels)
        ? 'customModels'
        : 'models'
    const existing = Array.isArray(root[listKey]) ? (root[listKey] as unknown[]) : []
    const kept = existing.filter((row) => !isManagedShimEntry(row))
    const removedCount = existing.length - kept.length
    if (removedCount > 0) {
      root[listKey] = kept
      writeFileSync(modelsJsonPath, `${JSON.stringify(root, null, 2)}\n`, 'utf8')
    }
    return { modelsJsonPath, removedCount }
  }
  return { modelsJsonPath, removedCount: 0 }
}

export function hasManagedCodexShimModels(modelsJsonPath: string): boolean {
  if (!existsSync(modelsJsonPath)) return false
  try {
    const raw = readFileSync(modelsJsonPath, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!raw) return false
    const parsed: unknown = JSON.parse(raw)
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object'
        ? Array.isArray((parsed as { models?: unknown }).models)
          ? (parsed as { models: unknown[] }).models
          : Array.isArray((parsed as { customModels?: unknown }).customModels)
            ? (parsed as { customModels: unknown[] }).customModels
            : []
        : []
    return rows.some((row) => isManagedShimEntry(row))
  } catch {
    return false
  }
}

function tomlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Surgically adds or updates ONLY the `# >>> agent-bridge managed >>>` MCP server block
 * in `~/.codex/config.toml` without touching `model`, `model_provider`, `model_catalog_json`,
 * `[model_providers.codex_shim]`, `[model_providers.larp]`, or any other user section.
 */
export function patchCodexMcpConfig(
  codexConfigPath: string,
  mcpEntryScriptPath: string,
  nodeBinary = 'node',
): { configPath: string; backupPath?: string } {
  const backupPath = ensureBackup(codexConfigPath)
  const existing = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : ''
  const normalizedScript = resolve(mcpEntryScriptPath).replace(/\\/g, '/')
  const block = [
    CODEX_TOML_MANAGED_BEGIN,
    '[mcp_servers.agent-bridge]',
    `command = ${tomlString(nodeBinary)}`,
    `args = [${tomlString(normalizedScript)}, "--ensure-codex-bridge"]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 1800',
    CODEX_TOML_MANAGED_END,
  ].join('\n')

  const cleaned = stripManagedCodexBlock(existing).trimEnd()
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`
  mkdirSync(dirname(codexConfigPath), { recursive: true })
  writeFileSync(codexConfigPath, next, 'utf8')
  return { configPath: codexConfigPath, ...(backupPath ? { backupPath } : {}) }
}

export function stripManagedCodexBlock(text: string): string {
  const pattern = new RegExp(
    `\\r?\\n?${CODEX_TOML_MANAGED_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${CODEX_TOML_MANAGED_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n?`,
    'g',
  )
  return text.replace(pattern, '\n')
}

export function unpatchCodexMcpConfig(codexConfigPath: string): { configPath: string; removed: boolean } {
  if (!existsSync(codexConfigPath)) return { configPath: codexConfigPath, removed: false }
  const existing = readFileSync(codexConfigPath, 'utf8')
  if (!existing.includes(CODEX_TOML_MANAGED_BEGIN)) {
    return { configPath: codexConfigPath, removed: false }
  }
  const next = `${stripManagedCodexBlock(existing).trimEnd()}\n`
  writeFileSync(codexConfigPath, next, 'utf8')
  return { configPath: codexConfigPath, removed: true }
}

export function hasManagedCodexMcpConfig(codexConfigPath: string): boolean {
  if (!existsSync(codexConfigPath)) return false
  try {
    return readFileSync(codexConfigPath, 'utf8').includes(CODEX_TOML_MANAGED_BEGIN)
  } catch {
    return false
  }
}
