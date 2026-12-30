/**
 * In-memory memo of redacted request content.
 *
 * Provider prompt caches match an exact token prefix. Redaction therefore
 * keeps the first sent form of a durable message, tool schema, or one-shot
 * system text for the lifetime of the plugin process: importing new words or
 * rules only changes content that has not been sent yet. The memo is shared
 * across engine rebuilds and keyed by root session so identical input in two
 * sessions still uses each session's own table.
 */
import crypto from 'node:crypto'

/** Stable hash of a JSON-serializable value, or undefined when it is not serializable. */
export function memoSignature(value: unknown): string | undefined {
  let text: string | undefined
  try {
    text = JSON.stringify(value)
  } catch {
    return undefined
  }
  if (text === undefined) return undefined
  return crypto.createHash('sha256').update(text).digest('hex')
}

interface MemoEntry {
  signature: string
  value: unknown
}

interface SessionMemo {
  entries: Map<string, MemoEntry>
}

export interface RedactionMemoOptions {
  /** Keep complete memo tables for this many most-recent root sessions. */
  maxSessions?: number
}

export class RedactionMemo {
  private readonly maxSessions: number
  private readonly sessions = new Map<string, SessionMemo>()

  constructor({ maxSessions = 32 }: RedactionMemoOptions = {}) {
    this.maxSessions = Math.max(1, Math.floor(maxSessions))
  }

  get(sessionKey: string, key: string, signature: string): { hit: true; value: unknown } | { hit: false } {
    const session = this.sessions.get(sessionKey)
    if (session === undefined) return { hit: false }
    this.sessions.delete(sessionKey)
    this.sessions.set(sessionKey, session)
    const entry = session.entries.get(key)
    if (entry === undefined || entry.signature !== signature) return { hit: false }
    return { hit: true, value: entry.value }
  }

  set(sessionKey: string, key: string, signature: string, value: unknown): void {
    let session = this.sessions.get(sessionKey)
    if (session === undefined) {
      session = { entries: new Map() }
      this.sessions.set(sessionKey, session)
      while (this.sessions.size > this.maxSessions) {
        const oldest = this.sessions.keys().next().value as string | undefined
        if (oldest === undefined) break
        this.sessions.delete(oldest)
      }
    } else {
      this.sessions.delete(sessionKey)
      this.sessions.set(sessionKey, session)
    }
    session.entries.set(key, { signature, value })
  }

  clear(): void {
    this.sessions.clear()
  }
}
