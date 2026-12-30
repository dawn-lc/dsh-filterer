import { Config as ConfigSchema } from './lib/config-schema.js'
import { readConfig, resolveStatePath, resolveVaultPath } from './lib/config.js'
import type { Config } from './lib/config.js'
import { registerFilterCommand, registerGuidance } from './lib/control.js'
import { RefusalDiscovery } from './lib/discovery.js'
import { SensitiveFilterEngine } from './lib/engine.js'
import { RedactionMemo } from './lib/memo.js'
import { installLlmTransportProxy } from './lib/network.js'
import type { TransportObserver } from './lib/network.js'
import { resolveRootSessionId } from './lib/sessions.js'
import { ToggleStore } from './lib/toggles.js'
import { DEFAULT_SESSION_KEY, TableStore } from './lib/vault.js'

export const name = 'dsh-filterer'
export const inject = ['llm']
export { ConfigSchema as Config }

/**
 * Install the filter.
 *
 * The plugin is a transparent proxy at the LLM transport boundary: every
 * content-bearing string in a provider request (system prompt, messages,
 * tool results, tool-call arguments, attachment names, tool/schema
 * descriptions and tool history) is passed through the user-configured rules;
 * protocol and structure fields are preserved. Matches become random PUA-only
 * IDs from the current session's table. Every streamed response is restored
 * before DSH logs it or dispatches a tool call. Local session data and tools
 * continue to use original values. No sensitive-value detection or path
 * heuristic is built in. A `/filter` command can override the switch per
 * session or per workspace.
 */
export function apply(ctx: any, rawConfig?: unknown): void {
  let currentConfig: Config = readConfig(rawConfig)
  const tables = new TableStore({
    path: resolveVaultPath(currentConfig),
    persist: currentConfig.persist,
  })
  const memo = new RedactionMemo()
  let engine = new SensitiveFilterEngine({ config: currentConfig, tables, memo })
  const store = new ToggleStore({ path: resolveStatePath(currentConfig), persist: currentConfig.persist })

  // Volatile fields arrive as stable references whose .get() returns the
  // current value. Re-read them before each model call and rebuild only the
  // rule engine when the effective configuration changed.
  const refreshConfig = (): Config => {
    const next = readConfig(rawConfig)
    if (JSON.stringify(next) !== JSON.stringify(currentConfig)) {
      currentConfig = next
      engine = new SensitiveFilterEngine({ config: currentConfig, tables, memo })
    }
    return currentConfig
  }

  const resolveWorkspace = (sessionId: string): string | undefined => {
    try {
      const agent = ctx.get('agents')?.get?.(sessionId)
      const session = agent?.session
      const workingDirectory = ctx.get('workingDirectory')
      const root = session !== undefined && workingDirectory !== undefined ? workingDirectory.get(session) : undefined
      return typeof root === 'string' ? root : undefined
    } catch {
      return undefined
    }
  }
  const sessionIdOf = (options: any): string | undefined => {
    if (typeof options?.sessionId === 'string' && options.sessionId.length > 0) return options.sessionId
    try {
      const initiator = ctx.get('agents')?.currentInitiator?.()
      if (typeof initiator?.id === 'string' && initiator.id.length > 0) return initiator.id
    } catch {
      // Calls outside a turn have no initiator; the global default still applies.
    }
    return undefined
  }
  const sessionKeyOf = (options: any): string => {
    const sessionId = sessionIdOf(options)
    return sessionId === undefined ? DEFAULT_SESSION_KEY : resolveRootSessionId(ctx, sessionId)
  }
  const shouldFilter = (options: any): boolean => {
    const config = refreshConfig()
    const explicit = typeof options?.sessionId === 'string' && options.sessionId.length > 0 ? options.sessionId : undefined
    const fallbackSessionId = explicit === undefined ? sessionIdOf(options) : undefined
    return store.resolve(explicit, {
      globalEnabled: config.enabled,
      resolveWorkspace,
      fallbackSessionId,
    }).enabled
  }
  const guidanceEnabledFor = (sessionId?: string): boolean => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false
    const config = refreshConfig()
    return store.resolve(sessionId, {
      globalEnabled: config.enabled,
      resolveWorkspace,
    }).enabled
  }

  // Refusal review: when an eligible extraction model is available (xAI/Grok
  // by default, or the configured provider/model) and a model request is
  // refused by a content-safety filter, send the already-redacted request to
  // that model and add the keywords it returns to the sensitive-word list.
  // Discovery is independent of the per-session filter switch; it has its own
  // opt-out, and custom error keywords extend the refusal detection.
  const discovery = new RefusalDiscovery({
    ctx,
    getConfig: () => refreshConfig(),
    getEngine: () => {
      refreshConfig()
      return engine
    },
    onSaved: () => { refreshConfig() },
  })
  const observer: TransportObserver = {
    shouldObserve: () => discovery.canObserve(),
    refusalKeywords: () => discovery.refusalKeywords(),
    onRefusal: (options, sessionKey, detail) => { discovery.handleRefusal(options, sessionKey, detail) },
  }
  ctx.effect(() => installLlmTransportProxy(ctx, () => engine, shouldFilter, sessionKeyOf, observer), 'dsh-filterer: model transport proxy')
  ctx.effect(() => () => { discovery.dispose() }, 'dsh-filterer: sensitive-word discovery')
  if (currentConfig.registerCommand) registerFilterCommand(ctx, store, () => refreshConfig().enabled)
  if (currentConfig.addGuidance) registerGuidance(ctx, guidanceEnabledFor, () => refreshConfig().guidanceText)
}
