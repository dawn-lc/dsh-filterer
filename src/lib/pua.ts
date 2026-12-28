/**
 * Pure PUA token tables shared by the host and the browser preview.
 *
 * The alphabet is the 64 cheapest BMP Private Use Area characters
 * (U+E000..U+E03F, two DeepSeek tokens each). IDs are random strings of that
 * alphabet with a fixed base length. When a table outgrows its base capacity,
 * later generations prefix one reserved PUA escape character (U+E06C) per
 * generation and extend the random part, keeping the whole ID set prefix-free
 * so it can be parsed without a delimiter.
 */

/** First code point of the 64-character base alphabet. */
export const PUA_ALPHABET_START = 0xE000
/** Last code point of the 64-character base alphabet. */
export const PUA_ALPHABET_END = 0xE03F
/** Number of characters in the base alphabet. */
export const PUA_ALPHABET_SIZE = PUA_ALPHABET_END - PUA_ALPHABET_START + 1
/** Reserved PUA character used to introduce longer overflow generations. */
export const PUA_ESCAPE = '\uE06C'
/** The base alphabet as single-character strings. */
export const PUA_ALPHABET: readonly string[] = Object.freeze(
  Array.from({ length: PUA_ALPHABET_SIZE }, (_, index) => String.fromCharCode(PUA_ALPHABET_START + index)),
)

/** Whether a UTF-16 code unit is one of the base alphabet characters. */
export function isAlphabetChar(char: string | undefined): boolean {
  if (char === undefined || char.length !== 1) return false
  const code = char.charCodeAt(0)
  return code >= PUA_ALPHABET_START && code <= PUA_ALPHABET_END
}

/** Whether a string contains any BMP Private Use Area character. */
export function containsPua(text: string): boolean {
  return /[\uE000-\uF8FF]/.test(text)
}

/** Spans of BMP Private Use Area characters; these are never re-redacted. */
export function puaSpans(text: string): [number, number][] {
  const spans: [number, number][] = []
  const regex = /[\uE000-\uF8FF]+/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    spans.push([match.index, match.index + match[0].length])
  }
  return spans
}

/**
 * Pick the base ID length for a new session table.
 *
 * The target is four times the configured item count (25% load factor), with
 * a minimum capacity of 64^2 whenever regex rules are enabled because a rule
 * can match many distinct values during the session.
 */
export function chooseIdLength(itemCount: number, hasRules: boolean): number {
  const count = Number.isFinite(itemCount) && itemCount > 0 ? itemCount : 0
  let target = Math.max(PUA_ALPHABET_SIZE, count * 4)
  if (hasRules) target = Math.max(target, PUA_ALPHABET_SIZE ** 2)
  let length = 1
  let capacity = PUA_ALPHABET_SIZE
  while (capacity < target && length < 12) {
    capacity *= PUA_ALPHABET_SIZE
    length += 1
  }
  return length
}

export interface PuaTokenTableOptions {
  idLength: number
  generation?: number
  entries?: Record<string, string>
  random?: () => number
}

interface TokenMatch {
  id: string
  original: string
  length: number
}

/**
 * One session's ID -> original table. IDs are prefix-free:
 *   generation 0: A^k
 *   generation g: E^g A^(k+g)
 * where A is the 64-character alphabet and E is {@link PUA_ESCAPE}.
 */
export class PuaTokenTable {
  idLength: number
  generation: number
  entries: Map<string, string>
  reverse: Map<string, string>
  private usedByGeneration: Map<number, number>
  private random: () => number

  constructor({ idLength, generation = 0, entries = {}, random = Math.random }: PuaTokenTableOptions) {
    if (!Number.isInteger(idLength) || idLength < 1 || idLength > 12) {
      throw new Error('dsh-filterer: table idLength must be an integer between 1 and 12')
    }
    if (!Number.isInteger(generation) || generation < 0) {
      throw new Error('dsh-filterer: table generation must be a non-negative integer')
    }
    this.idLength = idLength
    this.generation = generation
    this.entries = new Map()
    this.reverse = new Map()
    this.usedByGeneration = new Map()
    this.random = random
    this.loadEntries(entries)
  }

  get size(): number {
    return this.entries.size
  }

  /** Longest ID this table can currently emit. */
  get maxIdLength(): number {
    return this.idLength + 2 * this.generation
  }

  /** Whether a suffix could still grow into an ID of this table. */
  isPartialPrefix(tail: string): boolean {
    if (tail.length === 0 || tail.length >= this.maxIdLength) return false
    let escapes = 0
    while (escapes < tail.length && tail[escapes] === PUA_ESCAPE) escapes += 1
    if (escapes > this.generation) return false
    for (let index = escapes; index < tail.length; index += 1) {
      if (!isAlphabetChar(tail[index])) return false
    }
    return tail.length < this.idLength + 2 * escapes
  }

  /** Whether a string is an ID from one of this table's generations. */
  parseId(id: string): number | undefined {
    let escapes = 0
    while (escapes < id.length && id[escapes] === PUA_ESCAPE) escapes += 1
    const randomLength = this.idLength + escapes
    if (id.length !== escapes + randomLength) return undefined
    for (let index = escapes; index < id.length; index += 1) {
      if (!isAlphabetChar(id[index])) return undefined
    }
    return escapes
  }

  private capacityForGeneration(generation: number): number {
    const capacity = PUA_ALPHABET_SIZE ** (this.idLength + generation)
    return Number.isSafeInteger(capacity) ? capacity : Number.MAX_SAFE_INTEGER
  }

  private usedInGeneration(generation: number): number {
    return this.usedByGeneration.get(generation) ?? 0
  }

  private allocateId(generation: number): string {
    const prefix = PUA_ESCAPE.repeat(generation)
    const randomLength = this.idLength + generation
    let id = prefix
    for (let index = 0; index < randomLength; index += 1) {
      const choice = Math.min(PUA_ALPHABET_SIZE - 1, Math.floor(this.random() * PUA_ALPHABET_SIZE))
      id += PUA_ALPHABET[Math.max(0, choice)]!
    }
    return id
  }

  /**
   * Return the stable ID for an original value, allocating a new random ID
   * when needed. Existing known IDs are returned unchanged.
   */
  getToken(original: string, avoidText = ''): string {
    const existing = this.reverse.get(original)
    if (existing !== undefined) return existing
    for (let attempt = 0; attempt < 100000; attempt += 1) {
      let advanced = 0
      while (this.usedInGeneration(this.generation) >= this.capacityForGeneration(this.generation) && advanced < 32) {
        this.generation += 1
        advanced += 1
      }
      const id = this.allocateId(this.generation)
      if (this.entries.has(id)) continue
      if (avoidText.includes(id)) continue
      this.entries.set(id, original)
      this.reverse.set(original, id)
      this.usedByGeneration.set(this.generation, this.usedInGeneration(this.generation) + 1)
      return id
    }
    throw new Error('dsh-filterer: could not allocate a unique PUA token')
  }

  getOriginal(id: string): string | undefined {
    return this.entries.get(id)
  }

  /**
   * Match one known ID at the given offset. Returns undefined when the text at
   * that offset is not an ID of this table.
   */
  matchAt(text: string, index: number): TokenMatch | undefined {
    if (index < 0 || index >= text.length) return undefined
    let escapes = 0
    while (index + escapes < text.length && text[index + escapes] === PUA_ESCAPE) {
      escapes += 1
      if (escapes > this.generation) return undefined
    }
    const start = index + escapes
    const end = start + this.idLength + escapes
    if (end > text.length) return undefined
    for (let cursor = start; cursor < end; cursor += 1) {
      if (!isAlphabetChar(text[cursor])) return undefined
    }
    const id = text.slice(index, end)
    const original = this.entries.get(id)
    if (original === undefined) return undefined
    return { id, original, length: end - index }
  }

  /** Load entries, validating every ID against this table's generation code. */
  loadEntries(entries: Record<string, string>): void {
    this.entries.clear()
    this.reverse.clear()
    this.usedByGeneration.clear()
    let maxGeneration = this.generation
    for (const [id, original] of Object.entries(entries)) {
      const generation = typeof id === 'string' ? this.parseId(id) : undefined
      if (generation === undefined || typeof original !== 'string' || original.length === 0) {
        throw new Error('dsh-filterer: table contains an invalid entry')
      }
      this.entries.set(id, original)
      if (!this.reverse.has(original)) this.reverse.set(original, id)
      this.usedByGeneration.set(generation, this.usedInGeneration(generation) + 1)
      if (generation > maxGeneration) maxGeneration = generation
    }
    this.generation = maxGeneration
  }

  toJSON(): { idLength: number; generation: number; entries: Record<string, string> } {
    const entries = Object.fromEntries(
      [...this.entries.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
    )
    return { idLength: this.idLength, generation: this.generation, entries }
  }
}
