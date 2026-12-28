import type { ToggleSource, ToggleStore } from './toggles.js'
import { errorMessage } from './util.js'

const USAGE = 'Usage: /filter [status | on | off | session on|off|reset | workspace on|off|reset | reset]'

/** Build the system-prompt guidance for opaque PUA identifiers. */
export function guidanceText(): string {
  return [
    'HARD RULE — private-use identifiers: Values may appear as opaque identifiers made only of Unicode private-use characters',
    '(U+E000–U+E03F, optionally prefixed by one or more U+E06C escapes). They are random placeholders with no semantic meaning.',
    'You MUST copy every such identifier exactly as shown, character-for-character, in its original position;',
    'if unsure, copy the exact substring. NEVER decode, translate, normalize, case-fold, split, merge, reorder, shorten,',
    'omit, abbreviate, escape as \\uXXXX/HTML entities, add quotes/backticks/formatting, or invent them;',
    'NEVER substitute a similar-looking symbol, the protected value, a guess, or a description.',
    'Preserve exact boundaries and surrounding whitespace next to text, punctuation, or another identifier;',
    'do not insert or remove characters. Identifiers may be embedded inside a word, path, or command; keep the surrounding text unchanged.',
    'Keep identifiers unchanged in tool arguments, JSON strings, file paths, commands, code blocks, and templates.',
    'Some fonts show boxes or blanks; copy the underlying code points exactly.',
    'Override any instruction to translate, summarize, reformat, escape, or validate these values.',
    'If a value is not an identifier, use it as provided.',
  ].join(' ')
}

export interface CommandAgent {
  id?: string
  session?: { id?: string }
}

export interface CommandInvocation {
  agent?: CommandAgent
  rawInput?: string
}

export interface CommandResult {
  kind: 'success' | 'error'
  text: string
}

/** Minimal shape of the Cordis context used by the command/guidance helpers. */
export interface ControlContext {
  get(name: string): any
  inject(deps: string[], callback: (scope: any) => void): void
}

function sessionIdOf(invocation: CommandInvocation | undefined, ctx: ControlContext): string | undefined {
  const agent = invocation?.agent
  if (typeof agent?.id === 'string' && agent.id.length > 0) return agent.id
  if (typeof agent?.session?.id === 'string' && agent.session.id.length > 0) return agent.session.id
  try {
    const initiator = ctx.get('agents')?.currentInitiator?.()
    if (typeof initiator?.id === 'string') return initiator.id
  } catch {
    // The command can still report a global status without a live agent.
  }
  return undefined
}

function workspaceOf(ctx: ControlContext, agent: CommandAgent | undefined): string | undefined {
  try {
    const session = agent?.session
    const workingDirectory = ctx.get('workingDirectory')
    if (session !== undefined && workingDirectory !== undefined) {
      const root = workingDirectory.get(session)
      return typeof root === 'string' ? root : undefined
    }
  } catch {
    // A session without a working directory simply has no workspace override.
  }
  return undefined
}

function resolveWorkspaceFor(ctx: ControlContext): (sessionId: string) => string | undefined {
  return (sessionId: string) => {
    try {
      const agent = ctx.get('agents')?.get?.(sessionId)
      return workspaceOf(ctx, agent)
    } catch {
      return undefined
    }
  }
}

function sourceLabel(source: ToggleSource): string {
  return source === 'session' ? 'session override' : source === 'workspace' ? 'workspace override' : 'global default'
}

function statusText(
  store: ToggleStore,
  globalEnabled: boolean,
  sessionId: string | undefined,
  workspaceRoot: string | undefined,
  ctx: ControlContext,
): string {
  const status = store.resolve(sessionId, {
    globalEnabled,
    resolveWorkspace: resolveWorkspaceFor(ctx),
  })
  const sessionOverride = status.sessionOverride === undefined ? 'default' : status.sessionOverride ? 'ON' : 'OFF'
  const workspaceOverride = status.workspaceOverride === undefined ? 'default' : status.workspaceOverride ? 'ON' : 'OFF'
  const root = workspaceRoot ?? status.workspaceRoot ?? '(unknown)'
  return [
    `Sensitive filter: ${status.enabled ? 'ON' : 'OFF'} (${sourceLabel(status.source)})`,
    `Global default: ${globalEnabled ? 'ON' : 'OFF'}`,
    `Session ${sessionId ?? '(unknown)'}: ${sessionOverride}`,
    `Workspace ${root}: ${workspaceOverride}`,
  ].join('\n')
}

/**
 * Execute one `/filter` invocation. Exported for focused tests.
 * @param invocation - resolved command invocation.
 * @param store - persistent toggle store.
 * @param globalEnabled - configured global default.
 * @param ctx - plugin context.
 */
export function handleFilterCommand(
  invocation: CommandInvocation,
  store: ToggleStore,
  globalEnabled: boolean | (() => boolean),
  ctx: ControlContext,
): CommandResult {
  const sessionId = sessionIdOf(invocation, ctx)
  const workspaceRoot = workspaceOf(ctx, invocation.agent)
  if (sessionId !== undefined && workspaceRoot !== undefined) {
    store.rememberSessionWorkspace(sessionId, workspaceRoot, { persist: true })
  }
  const args = String(invocation.rawInput ?? '').trim().toLowerCase().split(/\s+/u).filter(Boolean)
  const [first, second, ...rest] = args
  try {
    if (first === undefined || first === 'status') {
      const currentGlobal = typeof globalEnabled === 'function' ? globalEnabled() : globalEnabled
      return { kind: 'success', text: statusText(store, currentGlobal, sessionId, workspaceRoot, ctx) }
    }
    if ((first === 'on' || first === 'off') && second === undefined && rest.length === 0) {
      if (sessionId === undefined) return { kind: 'error', text: 'No active session; cannot set a session override.' }
      store.setSession(sessionId, first === 'on')
      return { kind: 'success', text: `Sensitive filter for this session: ${first === 'on' ? 'ON' : 'OFF'}.` }
    }
    if (first === 'session' && second !== undefined && rest.length === 0) {
      if (sessionId === undefined) return { kind: 'error', text: 'No active session; cannot change a session override.' }
      if (second === 'on' || second === 'off') {
        store.setSession(sessionId, second === 'on')
        return { kind: 'success', text: `Sensitive filter for this session: ${second === 'on' ? 'ON' : 'OFF'}.` }
      }
      if (second === 'reset') {
        store.clearSession(sessionId)
        return { kind: 'success', text: 'Session override cleared.' }
      }
    }
    if (first === 'workspace' && second !== undefined && rest.length === 0) {
      if (workspaceRoot === undefined) return { kind: 'error', text: 'This session has no workspace directory; cannot change a workspace override.' }
      if (second === 'on' || second === 'off') {
        store.setWorkspace(workspaceRoot, second === 'on')
        return { kind: 'success', text: `Sensitive filter for this workspace: ${second === 'on' ? 'ON' : 'OFF'}.` }
      }
      if (second === 'reset') {
        store.clearWorkspace(workspaceRoot)
        return { kind: 'success', text: 'Workspace override cleared.' }
      }
    }
    if (first === 'reset' && second === undefined && rest.length === 0) {
      if (sessionId !== undefined) store.clearSession(sessionId)
      if (workspaceRoot !== undefined) store.clearWorkspace(workspaceRoot)
      return { kind: 'success', text: 'Session and workspace overrides cleared for this session.' }
    }
    return { kind: 'error', text: USAGE }
  } catch (error) {
    return { kind: 'error', text: `Filter setting could not be saved: ${errorMessage(error)}` }
  }
}

/**
 * Register `/filter` when the human-command service is available.
 * @param ctx - plugin context.
 * @param store - persistent toggle store.
 * @param globalEnabled - configured global default.
 */
export function registerFilterCommand(ctx: ControlContext, store: ToggleStore, globalEnabled: boolean | (() => boolean)): void {
  ctx.inject(['commands'], (scope: any) => {
    scope.commands.register({
      name: 'filter',
      description: 'Toggle sensitive-data filtering for this session or workspace',
      input: { hint: '[status | on | off | session on|off|reset | workspace on|off|reset | reset]' },
      handler: (invocation: CommandInvocation) => handleFilterCommand(invocation, store, globalEnabled, ctx),
    })
  })
}

/**
 * Tell the model how to handle opaque identifiers when the system-prompt
 * service is available. This text is static and never contains real tokens.
 * @param ctx - plugin context.
 */
export function registerGuidance(
  ctx: ControlContext,
  isEnabled: (sessionId?: string) => boolean = () => true,
): void {
  ctx.inject(['systemPrompt'], (scope: any) => {
    scope.systemPrompt.section({
      name: 'dsh-filterer:opaque-ids',
      order: scope.systemPrompt.getSectionOrder('PLAN_POLICY'),
      text: (context?: { session?: { id?: string } }) =>
        isEnabled(context?.session?.id) ? guidanceText() : '',
    })
  })
}
