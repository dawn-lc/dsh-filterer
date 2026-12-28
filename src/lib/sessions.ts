/**
 * Resolve the root session of a session tree. Subagents and forks carry a
 * `parentSession` in their SessionHeader; sharing one token table across the
 * whole tree keeps IDs consistent and prevents cross-table collisions.
 */

interface SessionHeaderLike {
  parentSession?: unknown
}

interface SessionLike {
  header?: SessionHeaderLike
}

interface SessionContextLike {
  get(name: string): any
}

function parentSessionIdOf(ctx: SessionContextLike, sessionId: string): string | undefined {
  try {
    const fromStore = ctx.get('sessions')?.get?.(sessionId) as SessionLike | undefined
    const fromAgent = ctx.get('agents')?.get?.(sessionId)?.session as SessionLike | undefined
    const parent = (fromStore ?? fromAgent)?.header?.parentSession
    return typeof parent === 'string' && parent.length > 0 ? parent : undefined
  } catch {
    // Missing live session services must not break model calls.
    return undefined
  }
}

/**
 * Walk `SessionHeader.parentSession` to the root session. Falls back to the
 * newest reachable session when a parent is not live, and stops on cycles.
 */
export function resolveRootSessionId(ctx: SessionContextLike, sessionId: string): string {
  let current = sessionId
  const seen = new Set<string>()
  while (current.length > 0 && !seen.has(current)) {
    seen.add(current)
    const parent = parentSessionIdOf(ctx, current)
    if (parent === undefined) return current
    current = parent
  }
  return current
}
