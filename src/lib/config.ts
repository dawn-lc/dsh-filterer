import os from 'node:os'
import path from 'node:path'

import { isPlainObject } from './util.js'

const PLUGIN_NAME = 'dsh-filterer'

/** Normalized user rule consumed by the engine. */
export interface NormalizedRule {
  /** Stable rule identifier; shown in the rule editor and in previews. */
  id?: string
  /** Per-rule switch. Absent means enabled (older saved rules). */
  enabled: boolean
  name: string
  pattern: string
  flags: string
  group: number
  priority: number
  exclude: string[]
}

/** Validated plugin configuration consumed by the engine and entry point. */
export interface Config {
  enabled: boolean
  exampleRule: boolean
  caseSensitive: boolean
  sensitiveWords: string[]
  rules: NormalizedRule[]
  /** Ask an extraction model for missing sensitive words when a model request is refused by a content-safety filter. */
  discoveryEnabled: boolean
  /** Provider route used for the keyword-extraction call; empty auto-detects an xAI/Grok route. */
  discoveryProvider: string
  /** Model id used for the keyword-extraction call; empty auto-selects from the provider. */
  discoveryModel: string
  /** Extra keywords that mark a model error as a content-safety refusal and trigger discovery. */
  discoveryErrorKeywords: string[]
  /** Optional custom system prompt for the keyword-extraction call; empty uses the built-in review prompt. */
  discoverySystemPrompt: string
  /** Words added automatically by the discovery flow, kept separately for later human review. */
  discoveredWords: string[]
  persist: boolean
  vaultPath: string | undefined
  statePath: string | undefined
  registerCommand: boolean
  addGuidance: boolean
  /** Optional custom replacement for the built-in system-prompt guidance. */
  guidanceText: string
}

/** All user-facing configuration fields, in schema/form order. */
export const CONFIG_KEYS = [
  'enabled',
  'exampleRule',
  'caseSensitive',
  'sensitiveWords',
  'rules',
  'discoveryEnabled',
  'discoveryProvider',
  'discoveryModel',
  'discoveryErrorKeywords',
  'discoverySystemPrompt',
  'discoveredWords',
  'persist',
  'vaultPath',
  'statePath',
  'registerCommand',
  'addGuidance',
  'guidanceText',
] as const

export type ConfigKey = typeof CONFIG_KEYS[number]

function fail(message: string): never {
  throw new Error(`${PLUGIN_NAME}: ${message}`)
}

function readBoolean(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  if (raw[key] === undefined) return fallback
  if (typeof raw[key] !== 'boolean') fail(`${key} must be a boolean`)
  return raw[key] as boolean
}

function normalizeWords(value: unknown, field = 'sensitiveWords'): string[] {
  if (value === undefined) return []
  const words = typeof value === 'string' ? [value] : value
  if (!Array.isArray(words)) fail(`${field} must be an array of strings`)
  const seen = new Set<string>()
  for (const word of words) {
    if (typeof word !== 'string' || word.length === 0) {
      fail(`${field} must contain non-empty strings`)
    }
    seen.add(word)
  }
  return [...seen]
}

function normalizeExclude(value: unknown, index: number): string[] {
  if (value === undefined) return []
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list)) fail(`rules[${index}].exclude must be a string or an array of non-empty strings`)
  for (const item of list) {
    if (typeof item !== 'string' || item.length === 0) {
      fail(`rules[${index}].exclude must be a string or an array of non-empty strings`)
    }
  }
  return [...(list as string[])]
}

function normalizeRule(rule: unknown, index: number): NormalizedRule {
  if (!isPlainObject(rule)) fail(`rules[${index}] must be an object`)
  if (typeof rule.pattern !== 'string' || rule.pattern.length === 0) {
    fail(`rules[${index}].pattern must be a non-empty string`)
  }
  const id = rule.id === undefined ? `rule-${index + 1}` : rule.id
  if (typeof id !== 'string' || id.length === 0) fail(`rules[${index}].id must be a non-empty string`)
  if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
    fail(`rules[${index}].enabled must be a boolean`)
  }
  const name = rule.name === undefined ? `custom-${index + 1}` : rule.name
  if (typeof name !== 'string' || name.length === 0) fail(`rules[${index}].name must be a non-empty string`)
  const flags = rule.flags === undefined ? '' : rule.flags
  if (typeof flags !== 'string') fail(`rules[${index}].flags must be a string`)
  const group = rule.group === undefined ? 0 : rule.group
  if (typeof group !== 'number' || !Number.isInteger(group) || group < 0) {
    fail(`rules[${index}].group must be a non-negative integer`)
  }
  const priority = rule.priority === undefined ? 80 : rule.priority
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    fail(`rules[${index}].priority must be a finite number`)
  }
  return {
    id,
    enabled: rule.enabled !== false,
    name,
    pattern: rule.pattern,
    flags,
    group,
    priority,
    exclude: normalizeExclude(rule.exclude, index),
  }
}

function normalizeRules(value: unknown): NormalizedRule[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) fail('rules must be an array')
  const rules = value.map((rule, index) => normalizeRule(rule, index))
  const seen = new Set<string>()
  for (const rule of rules) {
    if (seen.has(rule.id!)) fail(`rules must have unique ids (duplicate: ${rule.id})`)
    seen.add(rule.id!)
  }
  return rules
}

function normalizeVaultPath(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') fail('vaultPath must be a string')
  return value
}

function normalizeStatePath(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') fail('statePath must be a string')
  return value
}

/** Validate optional custom system-prompt guidance text. */
function normalizeGuidanceText(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') fail('guidanceText must be a string')
  return value.trim()
}

/** Validate an optional discovery route or model override; empty means auto. */
function normalizeDiscoveryText(value: unknown, field: 'discoveryProvider' | 'discoveryModel'): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') fail(`${field} must be a string`)
  return value.trim()
}

/** Validate user-supplied model-error keywords; trim and de-duplicate them. */
function normalizeDiscoveryErrorKeywords(value: unknown): string[] {
  if (value === undefined) return []
  const words = typeof value === 'string' ? [value] : value
  if (!Array.isArray(words)) fail('discoveryErrorKeywords must be an array of strings')
  const seen = new Set<string>()
  for (const word of words) {
    if (typeof word !== 'string' || word.length === 0) {
      fail('discoveryErrorKeywords must contain non-empty strings')
    }
    const keyword = word.trim()
    if (keyword.length > 0) seen.add(keyword)
  }
  return [...seen]
}

/** Validate an optional custom system prompt for the keyword-extraction call. */
function normalizeDiscoverySystemPrompt(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value !== 'string') fail('discoverySystemPrompt must be a string')
  return value.trim()
}

/**
 * Validate the user-facing plugin configuration and fill in defaults.
 * @param raw - configuration from the Loader row, or undefined.
 * @returns normalized configuration consumed by the engine and plugin entry.
 */
export function normalizeConfig(raw?: unknown): Config {
  const input: Record<string, unknown> = raw === undefined
    ? {}
    : isPlainObject(raw) ? raw : fail('config must be an object')
  return {
    // The transport proxy is profile-wide. Default to off so installing or
    // loading it in a shared profile cannot affect other agents until a
    // session/workspace explicitly opts in (or the config enables it globally).
    enabled: readBoolean(input, 'enabled', false),
    // No built-in detection policy is active by default. `exampleRule: true`
    // enables the single synthetic placeholder rule shipped as a template.
    exampleRule: readBoolean(input, 'exampleRule', false),
    caseSensitive: readBoolean(input, 'caseSensitive', true),
    sensitiveWords: normalizeWords(input.sensitiveWords),
    rules: normalizeRules(input.rules),
    // Discovery is an opt-out feature: once an eligible extraction model is
    // available (auto-detected xAI/Grok by default, or the configured
    // provider), refusals are reviewed automatically. It only ever sends the
    // already-redacted request view to that model.
    discoveryEnabled: readBoolean(input, 'discoveryEnabled', true),
    discoveryProvider: normalizeDiscoveryText(input.discoveryProvider, 'discoveryProvider'),
    discoveryModel: normalizeDiscoveryText(input.discoveryModel, 'discoveryModel'),
    discoveryErrorKeywords: normalizeDiscoveryErrorKeywords(input.discoveryErrorKeywords),
    discoverySystemPrompt: normalizeDiscoverySystemPrompt(input.discoverySystemPrompt),
    discoveredWords: normalizeWords(input.discoveredWords, 'discoveredWords'),
    persist: readBoolean(input, 'persist', true),
    vaultPath: normalizeVaultPath(input.vaultPath),
    statePath: normalizeStatePath(input.statePath),
    registerCommand: readBoolean(input, 'registerCommand', true),
    addGuidance: readBoolean(input, 'addGuidance', true),
    guidanceText: normalizeGuidanceText(input.guidanceText),
  }
}

function unwrapConfigValue(value: unknown): unknown {
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    try {
      return (value as { get: () => unknown }).get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * Read the current configuration, including live references supplied by the
 * Loader for volatile fields. A plain object (tests, startup defaults) is also
 * accepted.
 */
export function readConfig(raw?: unknown): Config {
  if (!isPlainObject(raw)) return normalizeConfig(raw)
  const source: Record<string, unknown> = {}
  for (const key of CONFIG_KEYS) source[key] = unwrapConfigValue(raw[key])
  return normalizeConfig(source)
}

/**
 * Default vault location: inside the active profile when DSH exposes one,
 * otherwise inside DSH_HOME. The vault is deliberately outside the workspace.
 * @returns absolute default vault file path.
 */
function defaultDataDir(): string {
  const base = process.env.DSH_PROFILE_DIR
    || process.env.DSH_HOME
    || path.join(os.homedir(), '.dsh')
  return path.join(base, 'dsh-filterer')
}

function defaultVaultPath(): string {
  return path.join(defaultDataDir(), 'vault.json')
}

function defaultStatePath(): string {
  return path.join(defaultDataDir(), 'state.json')
}

/**
 * Resolve the configured vault path, or the profile-scoped default.
 * @param config - normalized config.
 * @returns absolute vault file path.
 */
export function resolveVaultPath(config: Config): string {
  return config.vaultPath === undefined ? defaultVaultPath() : path.resolve(config.vaultPath)
}

export function resolveStatePath(config: Config): string {
  return config.statePath === undefined ? defaultStatePath() : path.resolve(config.statePath)
}
