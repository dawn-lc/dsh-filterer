import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { errorMessage, isPlainObject } from './util.js'

const STATE_VERSION = 1

export type ToggleSource = 'session' | 'workspace' | 'global'

export interface ToggleResolution {
  enabled: boolean
  source: ToggleSource
  sessionId?: string
  sessionOverride?: boolean
  workspaceRoot?: string
  workspaceOverride?: boolean
  globalEnabled: boolean
}

export interface ResolveOptions {
  globalEnabled?: boolean
  resolveWorkspace?: (sessionId: string) => string | undefined
  fallbackSessionId?: string
}

export interface ToggleStoreOptions {
  path?: string
  persist?: boolean
}

function validateBooleanMap(value: unknown, label: string): asserts value is Record<string, boolean> {
  if (!isPlainObject(value)) throw new Error(`dsh-filterer: state ${label} must be an object`)
  for (const [key, enabled] of Object.entries(value)) {
    if (typeof key !== 'string' || key.length === 0 || typeof enabled !== 'boolean') {
      throw new Error(`dsh-filterer: state ${label} contains an invalid entry`)
    }
  }
}

function validateStringMap(value: unknown, label: string): asserts value is Record<string, string> {
  if (!isPlainObject(value)) throw new Error(`dsh-filterer: state ${label} must be an object`)
  for (const [key, item] of Object.entries(value)) {
    if (typeof key !== 'string' || key.length === 0 || typeof item !== 'string' || item.length === 0) {
      throw new Error(`dsh-filterer: state ${label} contains an invalid entry`)
    }
  }
}

/** Normalize a workspace path for override lookup. */
export function normalizeWorkspaceRoot(root: string): string {
  const resolved = path.resolve(root)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Persistent per-session and per-workspace overrides for the network filter.
 * Precedence: session override, then workspace override, then the global
 * `enabled` configuration.
 */
export class ToggleStore {
  path: string | undefined
  persist: boolean
  sessions: Map<string, boolean>
  workspaces: Map<string, boolean>
  sessionWorkspaces: Map<string, string>

  constructor({ path: statePath, persist = true }: ToggleStoreOptions = {}) {
    if (persist && (typeof statePath !== 'string' || statePath.length === 0)) {
      throw new Error('dsh-filterer: a state path is required when persistence is enabled')
    }
    this.path = statePath
    this.persist = persist
    this.sessions = new Map()
    this.workspaces = new Map()
    this.sessionWorkspaces = new Map()
    if (persist) this.load()
  }

  load(): void {
    const statePath = this.path
    if (statePath === undefined) return
    let text: string
    try {
      text = fs.readFileSync(statePath, 'utf8')
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw new Error(`dsh-filterer: cannot read state "${statePath}": ${errorMessage(error)}`)
    }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch (error) {
      throw new Error(`dsh-filterer: state "${statePath}" is not valid JSON: ${errorMessage(error)}`)
    }
    if (!isPlainObject(data) || data.version !== STATE_VERSION) {
      throw new Error(`dsh-filterer: state "${statePath}" has an unsupported format`)
    }
    const sessions = data.sessions
    const workspaces = data.workspaces
    const sessionWorkspaces = data.sessionWorkspaces
    validateBooleanMap(sessions, 'sessions')
    validateBooleanMap(workspaces, 'workspaces')
    validateStringMap(sessionWorkspaces, 'sessionWorkspaces')
    this.sessions = new Map(Object.entries(sessions))
    this.workspaces = new Map(Object.entries(workspaces))
    this.sessionWorkspaces = new Map(Object.entries(sessionWorkspaces))
  }

  save(): void {
    if (!this.persist || this.path === undefined) return
    const statePath = this.path
    const directory = path.dirname(statePath)
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(directory, 0o700) } catch { /* Best effort on Windows. */ }
    const data = `${JSON.stringify({
      version: STATE_VERSION,
      sessions: Object.fromEntries([...this.sessions.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
      workspaces: Object.fromEntries([...this.workspaces.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
      sessionWorkspaces: Object.fromEntries([...this.sessionWorkspaces.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    }, null, 2)}\n`
    const temp = path.join(
      directory,
      `.${path.basename(statePath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`,
    )
    try {
      fs.writeFileSync(temp, data, { mode: 0o600 })
      try { fs.chmodSync(temp, 0o600) } catch { /* Best effort on Windows. */ }
      try {
        fs.renameSync(temp, statePath)
      } catch (error) {
        const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
        if (!code || !['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(code)) throw error
        fs.rmSync(statePath, { force: true })
        fs.renameSync(temp, statePath)
      }
    } catch (error) {
      try { fs.rmSync(temp, { force: true }) } catch { /* Preserve the original failure. */ }
      throw new Error(`dsh-filterer: cannot save state "${statePath}": ${errorMessage(error)}`)
    }
  }

  setSession(sessionId: string, enabled: boolean): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('dsh-filterer: sessionId is required')
    this.sessions.set(sessionId, enabled === true)
    this.save()
  }

  setWorkspace(root: string, enabled: boolean): void {
    if (typeof root !== 'string' || root.length === 0) throw new Error('dsh-filterer: workspace root is required')
    const key = normalizeWorkspaceRoot(root)
    this.workspaces.set(key, enabled === true)
    this.save()
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.save()
  }

  clearWorkspace(root: string): void {
    this.workspaces.delete(normalizeWorkspaceRoot(root))
    this.save()
  }

  rememberSessionWorkspace(sessionId: string, root: string, { persist = false }: { persist?: boolean } = {}): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (typeof root !== 'string' || root.length === 0) return
    const resolved = path.resolve(root)
    if (this.sessionWorkspaces.get(sessionId) === resolved) return
    this.sessionWorkspaces.set(sessionId, resolved)
    if (persist) this.save()
  }

  /**
   * Resolve the effective switch for one model call.
   * @param sessionId - request session id, if any.
   * @param options - global default and optional live workspace resolver.
   * @returns effective switch and its source.
   */
  resolve(sessionId: string | undefined, { globalEnabled = false, resolveWorkspace, fallbackSessionId }: ResolveOptions = {}): ToggleResolution {
    const effectiveSessionId = sessionId ?? fallbackSessionId
    let workspaceRoot: string | undefined
    if (effectiveSessionId !== undefined && typeof resolveWorkspace === 'function') {
      try {
        const resolved = resolveWorkspace(effectiveSessionId)
        if (typeof resolved === 'string' && resolved.length > 0) {
          workspaceRoot = path.resolve(resolved)
          this.rememberSessionWorkspace(effectiveSessionId, workspaceRoot)
        }
      } catch {
        // A missing live Agent or working-directory service must not break the model call.
      }
    }
    if (workspaceRoot === undefined && effectiveSessionId !== undefined) {
      workspaceRoot = this.sessionWorkspaces.get(effectiveSessionId)
    }
    const sessionOverride = effectiveSessionId === undefined ? undefined : this.sessions.get(effectiveSessionId)
    const workspaceOverride = workspaceRoot === undefined ? undefined : this.workspaces.get(normalizeWorkspaceRoot(workspaceRoot))
    const source: ToggleSource = sessionOverride !== undefined ? 'session' : workspaceOverride !== undefined ? 'workspace' : 'global'
    const enabled = sessionOverride ?? workspaceOverride ?? globalEnabled === true
    return {
      enabled,
      source,
      ...(effectiveSessionId === undefined ? {} : { sessionId: effectiveSessionId }),
      ...(sessionOverride === undefined ? {} : { sessionOverride }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(workspaceOverride === undefined ? {} : { workspaceOverride }),
      globalEnabled: globalEnabled === true,
    }
  }
}
