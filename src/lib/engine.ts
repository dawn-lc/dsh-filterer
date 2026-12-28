import type { Config } from './config.js'
import { chooseIdLength, puaSpans } from './pua.js'
import { errorMessage } from './util.js'
import { DEFAULT_SESSION_KEY, TableStore, type PuaTokenTable } from './vault.js'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function overlaps(start: number, end: number, spans: readonly (readonly [number, number])[]): boolean {
  for (const [otherStart, otherEnd] of spans) {
    if (start < otherEnd && end > otherStart) return true
  }
  return false
}

function compileFlags(rawFlags: string, { forceGlobal = true }: { forceGlobal?: boolean } = {}): string {
  if (typeof rawFlags !== 'string') throw new Error('flags must be a string')
  const flags = new Set(rawFlags.split('').filter(flag => flag !== 'g' && flag !== 'y' && flag !== 'd'))
  if (forceGlobal) {
    flags.add('g')
    flags.add('d')
  }
  return [...flags].sort().join('')
}

function compileExclude(ruleName: string, entries: readonly (string | RegExp)[], flags: string): RegExp[] {
  return entries.map((entry, index) => {
    if (entry instanceof RegExp) {
      return new RegExp(entry.source, entry.flags.replace(/[gy]/g, ''))
    }
    try {
      return new RegExp(entry, compileFlags(flags, { forceGlobal: false }).replace(/[dy]/g, ''))
    } catch (error) {
      throw new Error(`dsh-filterer: invalid exclude regex at ${ruleName}.exclude[${index}]: ${errorMessage(error)}`)
    }
  })
}

/** Rule shape accepted by the engine before compilation. */
export interface RuleDefinition {
  id?: string
  enabled?: boolean
  name?: string
  pattern: string
  flags?: string
  group?: number
  priority?: number
  exclude?: readonly (string | RegExp)[]
}

interface CompiledRule {
  regex: RegExp
  group: number
  priority: number
  excludes: RegExp[]
}

function compileRule(definition: RuleDefinition, fallbackPriority: number): CompiledRule {
  const name = definition.name ?? 'unnamed-rule'
  if (definition.enabled === false) throw new Error(`dsh-filterer: ${name} is disabled and must not be compiled`)
  const group = definition.group ?? 0
  const priority = definition.priority ?? fallbackPriority
  if (typeof definition.pattern !== 'string' || definition.pattern.length === 0) {
    throw new Error(`dsh-filterer: ${name} must have a non-empty pattern`)
  }
  if (!Number.isInteger(group) || group < 0) {
    throw new Error(`dsh-filterer: ${name}.group must be a non-negative integer`)
  }
  if (typeof priority !== 'number' || !Number.isFinite(priority)) {
    throw new Error(`dsh-filterer: ${name}.priority must be a finite number`)
  }
  let regex: RegExp
  try {
    regex = new RegExp(definition.pattern, compileFlags(definition.flags ?? ''))
  } catch (error) {
    throw new Error(`dsh-filterer: invalid regex for ${name}: ${errorMessage(error)}`)
  }
  const excludes = compileExclude(name, definition.exclude ?? [], definition.flags ?? '')
  return { regex, group, priority, excludes }
}

/**
 * The plugin deliberately ships no built-in detection policy. Rules belong to
 * the user: configure `sensitiveWords` or `rules` with exactly what should be
 * protected. This single example is opt-in (`exampleRule: true`) and matches
 * only an obvious synthetic placeholder, so enabling it cannot affect real
 * secrets, identifiers, emails, paths or prose.
 */
export const EXAMPLE_RULES: readonly RuleDefinition[] = Object.freeze([
  {
    id: 'example-placeholder',
    name: 'example-placeholder',
    pattern: String.raw`\bEXAMPLE_SECRET_[A-Za-z0-9]+\b`,
    flags: 'g',
    priority: 10,
  },
])

export interface EngineOptions {
  config: Config
  tables: TableStore
}

export interface RedactResult {
  text: string
  changed: boolean
}

/** A rule as shown in the editor: the opt-in example plus user rules. */
export interface EditorRule {
  id: string
  enabled: boolean
  name: string
  pattern: string
  flags: string
  group: number
  priority: number
  exclude: string[]
  builtin: boolean
}

/**
 * Build the rule list shown in the editor. The single synthetic example comes
 * first, reflecting `exampleRule`, followed by every custom rule in order.
 */
export function editorRules(config: Config): EditorRule[] {
  return [
    ...EXAMPLE_RULES.map(rule => ({
      id: rule.id ?? rule.name ?? 'example-placeholder',
      enabled: config.exampleRule,
      name: rule.name ?? 'example-placeholder',
      pattern: rule.pattern,
      flags: rule.flags ?? '',
      group: rule.group ?? 0,
      priority: rule.priority ?? 10,
      exclude: (rule.exclude ?? []).map(entry => typeof entry === 'string' ? entry : entry.source),
      builtin: true,
    })),
    ...config.rules.map(rule => ({
      id: rule.id ?? rule.name,
      enabled: rule.enabled,
      name: rule.name,
      pattern: rule.pattern,
      flags: rule.flags,
      group: rule.group,
      priority: rule.priority,
      exclude: [...rule.exclude],
      builtin: false,
    })),
  ]
}

interface Candidate {
  start: number
  end: number
  value: string
  priority: number
}

/**
 * Rule-based tokenizer and restorer. Every content string passed by the caller
 * is scanned with the user-configured rules (no built-in detection, no
 * path-specific heuristics). Matches are replaced with random PUA-only IDs
 * from the current session's table; multi-line matches are split into
 * per-line IDs so line counts stay intact.
 */
export class SensitiveFilterEngine {
  tables: TableStore
  rules: CompiledRule[]
  idLength: number
  batchDepth = 0

  constructor({ config, tables }: EngineOptions) {
    this.tables = tables
    const enabledRules = config.rules.filter(rule => rule.enabled).length + (config.exampleRule ? 1 : 0)
    this.idLength = chooseIdLength(config.sensitiveWords.length + enabledRules, enabledRules > 0)
    const rules: CompiledRule[] = []
    if (config.caseSensitive === false) {
      for (const [index, word] of config.sensitiveWords.entries()) {
        rules.push(compileRule({
          name: `literal-${index + 1}`,
          pattern: escapeRegExp(word),
          flags: 'i',
          priority: 70,
        }, 70))
      }
    } else {
      for (const [index, word] of config.sensitiveWords.entries()) {
        rules.push(compileRule({
          name: `literal-${index + 1}`,
          pattern: escapeRegExp(word),
          priority: 70,
        }, 70))
      }
    }
    for (const rule of config.rules) {
      if (!rule.enabled) continue
      rules.push(compileRule(rule as RuleDefinition, 80))
    }
    if (config.exampleRule) {
      for (const rule of EXAMPLE_RULES) rules.push(compileRule(rule, 10))
    }
    this.rules = rules
  }

  get hasRules(): boolean {
    return this.rules.length > 0
  }

  /** Defer table persistence until the matching {@link endBatch}. */
  beginBatch(): void {
    this.batchDepth += 1
  }

  /** Flush once when the outermost batch completes. */
  endBatch(): void {
    this.batchDepth = Math.max(0, this.batchDepth - 1)
    if (this.batchDepth === 0) this.tables.flush()
  }

  /**
   * Replace every rule match with a random PUA ID from the session's table.
   * Existing PUA sequences are protected and left untouched.
   */
  redact(text: string, sessionKey = DEFAULT_SESSION_KEY): RedactResult {
    if (typeof text !== 'string' || text.length === 0 || !this.hasRules) {
      return { text, changed: false }
    }
    const existing = puaSpans(text)
    const candidates: Candidate[] = []
    for (const rule of this.rules) {
      rule.regex.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = rule.regex.exec(text)) !== null) {
        if (match[0].length === 0) {
          if (rule.regex.lastIndex === match.index) rule.regex.lastIndex += 1
          if (rule.regex.lastIndex > text.length) break
          continue
        }
        const value = match[rule.group]
        const indices = match.indices?.[rule.group]
        if (typeof value !== 'string' || value.length === 0 || indices === undefined) continue
        const [start, end] = indices
        if (end <= start || overlaps(start, end, existing)) continue
        if (rule.excludes.some(regex => regex.test(value))) continue
        candidates.push({ start, end, value, priority: rule.priority })
      }
    }
    if (candidates.length === 0) return { text, changed: false }
    const table = this.tables.tableFor(sessionKey, this.idLength)
    candidates.sort((left, right) =>
      right.priority - left.priority
      || left.start - right.start
      || (right.end - right.start) - (left.end - left.start))
    const selected: Candidate[] = []
    for (const candidate of candidates) {
      if (overlaps(candidate.start, candidate.end, selected.map(item => [item.start, item.end] as [number, number]))) continue
      selected.push(candidate)
    }
    selected.sort((left, right) => left.start - right.start)
    const pieces: string[] = []
    let cursor = 0
    let changed = false
    for (const candidate of selected) {
      pieces.push(text.slice(cursor, candidate.start))
      const replacement = this.tokenizeValue(candidate.value, text, table)
      pieces.push(replacement)
      cursor = candidate.end
      if (replacement !== candidate.value) changed = true
    }
    pieces.push(text.slice(cursor))
    if (!changed) return { text, changed: false }
    const redacted = pieces.join('')
    if (this.batchDepth === 0) this.tables.flush()
    return { text: redacted, changed: true }
  }

  tokenizeValue(value: string, avoidText: string, table: PuaTokenTable): string {
    if (!value.includes('\n') && !value.includes('\r')) {
      return table.getToken(value, avoidText)
    }
    const parts = value.split(/(\r\n|\n|\r)/)
    let output = ''
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index] ?? ''
      if (index % 2 === 1) {
        output += part
      } else if (part.length > 0) {
        output += table.getToken(part, avoidText)
      }
    }
    return output
  }

  /**
   * Replace known PUA IDs with their original values. The current session's
   * table is consulted first, then every other table; unknown PUA characters
   * are preserved.
   */
  restore(text: string, sessionKey = DEFAULT_SESSION_KEY): string {
    return this.tables.restore(text, sessionKey)
  }
}
