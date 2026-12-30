import { createRequire } from 'node:module'
import path from 'node:path'

import { readConfig } from './config.js'

/**
 * The Host's native configuration contract. Schemastery is resolved from the
 * running DSH installation (a linked profile plugin cannot import it by bare
 * name). Loader serializes this schema into the settings mirror so the Plugins
 * page and the Web client's configForms service can project the same form.
 */
interface SchemasteryField {
  default(value: unknown): this
  description(text: string): this
  required(): this
  volatile(): this
}

interface SchemasteryFactory {
  boolean(): SchemasteryField
  string(): SchemasteryField
  any(): SchemasteryField
  array(inner: unknown): SchemasteryField
  object(shape: Record<string, unknown>): SchemasteryField
}

interface StandardSchemaIssue {
  readonly message: string
}

interface StandardSchemaResult {
  readonly value?: unknown
  readonly issues?: readonly StandardSchemaIssue[]
}

interface StandardSchemaLike {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    validate: (value: unknown) => StandardSchemaResult
  }
}

function installationCandidates(): string[] {
  const candidates: string[] = []
  const push = (value: string | undefined): void => {
    if (typeof value === 'string' && value !== '' && !candidates.includes(value)) candidates.push(value)
  }
  push(process.env.DSH_INSTALL_DIR)
  const nodeExecutable = process.env.DSH_NODE_EXECUTABLE
  if (typeof nodeExecutable === 'string' && nodeExecutable !== '') {
    push(path.join(path.dirname(nodeExecutable), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  const execPath = typeof process.execPath === 'string' ? process.execPath : undefined
  if (execPath !== undefined) {
    push(path.join(path.dirname(execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    push(path.join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return candidates
}

function loadSchemastery(): unknown {
  const require = createRequire(import.meta.url)
  try {
    return require('@deepseek-ai/schemastery')
  } catch {
    // Normal profile-linked case: resolve from the running DSH installation.
  }
  for (const installDir of installationCandidates()) {
    let packageJsonPath: string
    try {
      packageJsonPath = require.resolve('@deepseek-ai/schemastery/package.json', { paths: [installDir] })
    } catch {
      continue
    }
    try {
      const packageDir = packageJsonPath.slice(0, packageJsonPath.lastIndexOf('package.json'))
      const entry = require.resolve('@deepseek-ai/schemastery', { paths: [packageDir] })
      return require(entry)
    } catch {
      // Try the next installation candidate.
    }
  }
  return undefined
}

function createConfigSchema(z: SchemasteryFactory): unknown {
  const live = (field: SchemasteryField, description: string): SchemasteryField =>
    field.volatile().description(description)
  return z.object({
    enabled: live(
      z.boolean().default(false),
      'Global default switch. Off by default; use /filter in a session or workspace to opt in.',
    ),
    exampleRule: live(
      z.boolean().default(false),
      'Enable the single synthetic placeholder rule (EXAMPLE_SECRET_ followed by alphanumerics).',
    ),
    caseSensitive: live(
      z.boolean().default(true),
      'Match literal sensitive words case-sensitively. On by default.',
    ),
    sensitiveWords: live(
      z.array(z.string()).default([]),
      'Literal sensitive words. Applied to every content field.',
    ),
    rules: live(
      z.array(z.any()).default([]),
      'Custom regex rules: objects with id, enabled, pattern and optional name, flags, group, priority, exclude.',
    ),
    discoveryEnabled: live(
      z.boolean().default(true),
      'When an extraction model is available and a model request triggers a content-safety refusal, send the redacted request to that model and add the keywords it returns to sensitiveWords. Disable to turn discovery off.',
    ),
    discoveryProvider: live(
      z.string().default(''),
      'Provider route used for the keyword-extraction model call (for example xai or a custom provider route). Leave empty to auto-detect an xAI/Grok route.',
    ),
    discoveryModel: live(
      z.string().default(''),
      'Model used for the keyword-extraction call. Leave empty to auto-select: the refused request model when the same provider handled it, otherwise a grok model or the first available model of the provider.',
    ),
    discoveryErrorKeywords: live(
      z.array(z.string()).default([]),
      'Extra keywords that mark a model error as a content-safety refusal and trigger discovery. Matched as case-insensitive substrings against the error message and code, in addition to the built-in refusal patterns.',
    ),
    discoverySystemPrompt: live(
      z.string().default(''),
      'Optional custom system prompt for the keyword-extraction call. Empty uses the built-in review instructions. Custom text replaces the built-in system prompt verbatim; keep the placeholder-ID and JSON output rules if you customize it.',
    ),
    discoveredWords: live(
      z.array(z.string()).default([]),
      'Sensitive words discovered by the keyword-extraction review flow, recorded separately for later human review.',
    ),
    persist: z.boolean().default(true)
      .description('Persist token mappings and session/workspace overrides. Changing this restarts the plugin.'),
    vaultPath: z.string().default('')
      .description('Vault file path. Empty uses the profile data directory. Changing this restarts the plugin.'),
    statePath: z.string().default('')
      .description('Toggle state file path. Empty uses the profile data directory. Changing this restarts the plugin.'),
    registerCommand: z.boolean().default(true)
      .description('Register the /filter command. Changing this restarts the plugin.'),
    addGuidance: z.boolean().default(true)
      .description('Add the opaque-ID guidance section to the system prompt. Changing this restarts the plugin.'),
    guidanceText: live(
      z.string().default(''),
      'Optional custom replacement for the built-in system-prompt guidance text. Empty uses the built-in text.',
    ),
  }).default({})
}

const fallbackConfig: StandardSchemaLike = {
  '~standard': {
    version: 1,
    vendor: 'dsh-filterer',
    validate(value: unknown): StandardSchemaResult {
      try {
        return { value: readConfig(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}

const loaded: unknown = loadSchemastery()
const z: unknown = typeof loaded === 'function' ? loaded : undefined

/** Native Schemastery Config when the installation exposes it; Standard Schema otherwise. */
export const Config: unknown = typeof z === 'function'
  ? createConfigSchema(z as unknown as SchemasteryFactory)
  : fallbackConfig
