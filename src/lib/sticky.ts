/**
 * Literal matcher for values that were already protected in a session.
 *
 * Session tables are allowed to grow while a request is redacted, so a simple
 * regular-expression alternation would have to be recompiled too often. This
 * Aho-Corasick matcher finds every known original value in one pass over the
 * UTF-16 code units of a string and reports all overlapping occurrences.
 */

export interface StickyMatch {
  start: number
  end: number
  value: string
}

interface StickyNode {
  next: Map<number, StickyNode>
  fail: StickyNode | undefined
  /** Lengths of patterns ending at this state, including failure-state suffixes. */
  outputs: number[]
}

export class StickyMatcher {
  private readonly root: StickyNode = { next: new Map(), fail: undefined, outputs: [] }
  private patternCount = 0

  constructor(patterns: Iterable<string>) {
    const seen = new Set<string>()
    for (const pattern of patterns) {
      if (pattern.length === 0 || seen.has(pattern)) continue
      seen.add(pattern)
      this.patternCount += 1
      let node = this.root
      for (let index = 0; index < pattern.length; index += 1) {
        const code = pattern.charCodeAt(index)
        let child = node.next.get(code)
        if (child === undefined) {
          child = { next: new Map(), fail: undefined, outputs: [] }
          node.next.set(code, child)
        }
        node = child
      }
      node.outputs.push(pattern.length)
    }
    this.buildFailures()
  }

  get size(): number {
    return this.patternCount
  }

  private buildFailures(): void {
    const queue: StickyNode[] = []
    for (const child of this.root.next.values()) {
      child.fail = this.root
      queue.push(child)
    }
    for (let head = 0; head < queue.length; head += 1) {
      const node = queue[head]!
      for (const [code, child] of node.next) {
        let fallback = node.fail ?? this.root
        while (fallback !== this.root && !fallback.next.has(code)) {
          fallback = fallback.fail ?? this.root
        }
        const target = fallback.next.get(code)
        child.fail = target !== undefined && target !== child ? target : this.root
        if (child.fail.outputs.length > 0) child.outputs.push(...child.fail.outputs)
        queue.push(child)
      }
    }
  }

  /** Return every occurrence of every pattern, including overlapping ones. */
  find(text: string): StickyMatch[] {
    if (this.patternCount === 0 || text.length === 0) return []
    const matches: StickyMatch[] = []
    let node = this.root
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index)
      while (node !== this.root && !node.next.has(code)) {
        node = node.fail ?? this.root
      }
      node = node.next.get(code) ?? this.root
      for (const length of node.outputs) {
        const start = index - length + 1
        matches.push({ start, end: index + 1, value: text.slice(start, index + 1) })
      }
    }
    return matches
  }
}
