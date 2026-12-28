import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { PUA_ALPHABET_SIZE, PuaTokenTable, containsPua } from './pua.js'
import { errorMessage, isPlainObject } from './util.js'

export { PuaTokenTable } from './pua.js'
export const DEFAULT_SESSION_KEY = '__default__'
const STORE_VERSION = 2

export interface TableStoreOptions {
  /** Store file path; required when persistence is enabled. */
  path?: string
  /** Whether to load and save tables. Defaults to true. */
  persist?: boolean
  /** Random source in [0, 1); tests inject a deterministic sequence. */
  random?: () => number
}

/**
 * Per-session PUA token tables with optional atomic on-disk persistence.
 * Each session gets its own ID -> original table; restore looks in the
 * current session first and then in every other table so forked or shared
 * history still resolves.
 */
export class TableStore {
  path: string | undefined
  persist: boolean
  tables: Map<string, PuaTokenTable>
  dirty: boolean
  random: () => number

  constructor({ path: storePath, persist = true, random }: TableStoreOptions = {}) {
    if (persist && (typeof storePath !== 'string' || storePath.length === 0)) {
      throw new Error('dsh-filterer: a vault path is required when persistence is enabled')
    }
    this.path = storePath
    this.persist = persist
    this.tables = new Map()
    this.dirty = false
    this.random = random ?? (() => crypto.randomInt(PUA_ALPHABET_SIZE) / PUA_ALPHABET_SIZE)
    if (persist) this.load()
  }

  /** Return the table for a session, creating it with the given base length. */
  tableFor(sessionKey: string, idLength: number): PuaTokenTable {
    let table = this.tables.get(sessionKey)
    if (table === undefined) {
      table = new PuaTokenTable({ idLength, random: this.random })
      this.tables.set(sessionKey, table)
      this.dirty = true
    }
    return table
  }

  get(sessionKey: string): PuaTokenTable | undefined {
    return this.tables.get(sessionKey)
  }

  get size(): number {
    let total = 0
    for (const table of this.tables.values()) total += table.size
    return total
  }

  get maxIdLength(): number {
    let longest = 0
    for (const table of this.tables.values()) longest = Math.max(longest, table.maxIdLength)
    return longest
  }

  /** Whether a string may contain a token (fast path before restoring). */
  hasTokenShape(text: string): boolean {
    return containsPua(text)
  }

  /**
   * Restore known IDs in one pass: the current session's table first, then
   * every other table. Unknown PUA characters are preserved.
   */
  restore(text: string, sessionKey: string, transform: (original: string) => string = original => original): string {
    if (typeof text !== 'string' || text.length === 0 || !containsPua(text)) return text
    const current = this.tables.get(sessionKey)
    const ordered: PuaTokenTable[] = []
    if (current !== undefined) ordered.push(current)
    for (const table of this.tables.values()) {
      if (table !== current) ordered.push(table)
    }
    if (ordered.length === 0) return text
    let output = ''
    let index = 0
    while (index < text.length) {
      const code = text.charCodeAt(index)
      if (code < 0xE000 || code > 0xF8FF) {
        output += text[index]!
        index += 1
        continue
      }
      let matched: { original: string; length: number } | undefined
      for (const table of ordered) {
        const match = table.matchAt(text, index)
        if (match !== undefined) {
          matched = match
          break
        }
      }
      if (matched === undefined) {
        output += text[index]!
        index += 1
      } else {
        output += transform(matched.original)
        index += matched.length
      }
    }
    return output
  }

  /**
   * Index from which a trailing buffer could still grow into a known ID.
   * Returns buffer.length when nothing needs to be held.
   */
  findHoldIndex(buffer: string): number {
    if (this.tables.size === 0 || buffer.length === 0) return buffer.length
    let runStart = buffer.length
    while (runStart > 0) {
      const code = buffer.charCodeAt(runStart - 1)
      if (code >= 0xE000 && code <= 0xF8FF) runStart -= 1
      else break
    }
    if (runStart === buffer.length) return buffer.length
    const tables = [...this.tables.values()]
    let index = runStart
    while (index < buffer.length) {
      let matched: { length: number } | undefined
      for (const table of tables) {
        const match = table.matchAt(buffer, index)
        if (match !== undefined) {
          matched = match
          break
        }
      }
      if (matched !== undefined) {
        index += matched.length
        continue
      }
      const tail = buffer.slice(index)
      for (const table of tables) {
        if (table.isPartialPrefix(tail)) return index
      }
      index += 1
    }
    return buffer.length
  }

  load(): void {
    const storePath = this.path
    if (storePath === undefined) return
    let text: string
    try {
      text = fs.readFileSync(storePath, 'utf8')
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error(`dsh-filterer: cannot read vault "${storePath}": ${errorMessage(error)}`)
    }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch (error) {
      throw new Error(`dsh-filterer: vault "${storePath}" is not valid JSON: ${errorMessage(error)}`)
    }
    if (!isPlainObject(data) || data.version !== STORE_VERSION || !isPlainObject(data.tables)) {
      throw new Error(`dsh-filterer: vault "${storePath}" has an unsupported format`)
    }
    for (const [sessionKey, value] of Object.entries(data.tables)) {
      if (!isPlainObject(value) || !isPlainObject(value.entries)) {
        throw new Error(`dsh-filterer: vault "${storePath}" contains an invalid table`)
      }
      const idLength = value.idLength
      const generation = value.generation
      if (typeof idLength !== 'number' || typeof generation !== 'number') {
        throw new Error(`dsh-filterer: vault "${storePath}" contains an invalid table`)
      }
      try {
        const table = new PuaTokenTable({
          idLength,
          generation,
          entries: value.entries as Record<string, string>,
          random: this.random,
        })
        this.tables.set(sessionKey, table)
      } catch (error) {
        throw new Error(`dsh-filterer: vault "${storePath}" contains an invalid entry: ${errorMessage(error)}`)
      }
    }
    this.dirty = false
  }

  flush(): void {
    if (!this.persist || !this.dirty) return
    this.save()
    this.dirty = false
  }

  save(): void {
    if (!this.persist || this.path === undefined) return
    const storePath = this.path
    const directory = path.dirname(storePath)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(directory, 0o700) } catch { /* Windows ACLs do not use POSIX mode bits. */ }
    const tables = Object.fromEntries(
      [...this.tables.entries()]
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([sessionKey, table]) => [sessionKey, table.toJSON()]),
    )
    const data = `${JSON.stringify({ version: STORE_VERSION, tables }, null, 2)}\n`
    const temp = path.join(
      directory,
      `.${path.basename(storePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`,
    )
    try {
      fs.writeFileSync(temp, data, { mode: 0o600 })
      try { fs.chmodSync(temp, 0o600) } catch { /* Best effort on Windows. */ }
      try {
        fs.renameSync(temp, storePath)
      } catch (error) {
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
        if (!code || !['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(code)) throw error
        fs.rmSync(storePath, { force: true })
        fs.renameSync(temp, storePath)
      }
    } catch (error) {
      try { fs.rmSync(temp, { force: true }) } catch { /* Preserve the original failure. */ }
      throw new Error(`dsh-filterer: cannot save vault "${storePath}": ${errorMessage(error)}`)
    }
  }
}
