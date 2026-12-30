import type { SensitiveFilterEngine } from './engine.js'
import { memoSignature } from './memo.js'
import { isDiscoveryCall, refusalDetailFromChunk, refusalDetailFromError } from './refusal.js'
import { errorMessage, isPlainObject } from './util.js'
import { DEFAULT_SESSION_KEY } from './vault.js'

type MutableRecord = Record<string, unknown>

function defineValue(target: MutableRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

/**
 * Redact all string leaves of a JSON value. Object keys are protocol names and
 * are deliberately preserved.
 */
function redactJsonValue(value: unknown, engine: SensitiveFilterEngine, sessionKey: string, depth = 0): { value: unknown; changed: boolean } {
  if (depth > 64) return { value, changed: false }
  if (typeof value === 'string') {
    const result = engine.redact(value, sessionKey)
    return result.changed ? { value: result.text, changed: true } : { value, changed: false }
  }
  if (Array.isArray(value)) {
    let changed = false
    const output = value.map(item => {
      const result = redactJsonValue(item, engine, sessionKey, depth + 1)
      if (result.changed) changed = true
      return result.value
    })
    return changed ? { value: output, changed: true } : { value, changed: false }
  }
  if (!isPlainObject(value)) return { value, changed: false }
  let changed = false
  const output: MutableRecord = {}
  for (const [key, child] of Object.entries(value)) {
    const result = redactJsonValue(child, engine, sessionKey, depth + 1)
    if (result.changed) changed = true
    defineValue(output, key, result.value)
  }
  return changed ? { value: output, changed: true } : { value, changed: false }
}

/**
 * Redact a tool-call argument JSON string. Valid JSON is redacted by value so
 * escaped paths and multiline secrets are handled semantically; malformed
 * arguments fall back to plain text tokenization (tokens are JSON-safe).
 */
export function redactToolArguments(raw: unknown, engine: SensitiveFilterEngine, sessionKey = DEFAULT_SESSION_KEY): unknown {
  if (typeof raw !== 'string' || raw.length === 0) return raw
  try {
    const parsed: unknown = JSON.parse(raw)
    const result = redactJsonValue(parsed, engine, sessionKey)
    return result.changed ? JSON.stringify(result.value) : raw
  } catch {
    return engine.redact(raw, sessionKey).text
  }
}

/**
 * Restore tokens inside a JSON string fragment while escaping the restored
 * original for its string-literal position. This keeps streamed tool-call
 * arguments valid when a path contains backslashes or quotes.
 */
export function restoreJsonText(raw: string, engine: SensitiveFilterEngine, sessionKey = DEFAULT_SESSION_KEY): string {
  if (typeof raw !== 'string' || raw.length === 0 || !engine.tables.hasTokenShape(raw)) return raw
  return engine.tables.restore(raw, sessionKey, original => JSON.stringify(original).slice(1, -1))
}

function redactContentBlock(block: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!isPlainObject(block)) return block
  if (typeof block.text === 'string') {
    const result = engine.redact(block.text, sessionKey)
    return result.changed ? { ...block, text: result.text } : block
  }
  if (block.type === 'tool-call') {
    if (typeof block.arguments !== 'string') return block
    const argumentsText = redactToolArguments(block.arguments, engine, sessionKey)
    return argumentsText === block.arguments ? block : { ...block, arguments: argumentsText }
  }
  if (block.type === 'image' || block.type === 'file') {
    const attachment = block.attachment
    if (!isPlainObject(attachment) || typeof attachment.name !== 'string') return block
    const result = engine.redact(attachment.name, sessionKey)
    return result.changed ? { ...block, attachment: { ...attachment, name: result.text } } : block
  }
  return block
}

function redactMessage(message: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!isPlainObject(message)) return message
  if (typeof message.content === 'string') {
    const result = engine.redact(message.content, sessionKey)
    return result.changed ? { ...message, content: result.text } : message
  }
  if (!Array.isArray(message.content)) return message
  let changed = false
  const content = message.content.map((block: unknown) => {
    const next = redactContentBlock(block, engine, sessionKey)
    if (next !== block) changed = true
    return next
  })
  return changed ? { ...message, content } : message
}

interface CachedRedaction<T> {
  changed: boolean
  value: T | undefined
}

/**
 * Reuse the first redacted form of a structurally identified request part.
 * The memo is shared across config changes, so importing new rules only
 * affects content that has not been sent yet.
 */
function cachedRedaction<T>(
  engine: SensitiveFilterEngine,
  sessionKey: string,
  key: string,
  source: unknown,
  compute: () => CachedRedaction<T>,
): CachedRedaction<T> {
  const signature = memoSignature(source)
  if (signature === undefined) return compute()
  const cached = engine.memo.get(sessionKey, key, signature)
  if (cached.hit) return cached.value as CachedRedaction<T>
  const result = compute()
  engine.memo.set(sessionKey, key, signature, result)
  return result
}

function redactMessageStable(
  message: unknown,
  engine: SensitiveFilterEngine,
  sessionKey: string,
): unknown {
  if (!isPlainObject(message) || typeof message.id !== 'string' || message.id.length === 0) {
    return redactMessage(message, engine, sessionKey)
  }
  const id = message.id
  const result = cachedRedaction<unknown>(engine, sessionKey, `message:${id}`, [message.role, message.content], () => {
    const next = redactMessage(message, engine, sessionKey)
    if (next === message || !isPlainObject(next)) return { changed: false, value: undefined }
    return { changed: true, value: next.content }
  })
  return result.changed ? { ...message, content: result.value } : message
}

function redactSchemaNode(node: unknown, engine: SensitiveFilterEngine, sessionKey: string, depth = 0): unknown {
  if (depth > 64) return node
  if (Array.isArray(node)) {
    let changed = false
    const output = node.map((item: unknown) => {
      const next = redactSchemaNode(item, engine, sessionKey, depth + 1)
      if (next !== item) changed = true
      return next
    })
    return changed ? output : node
  }
  if (!isPlainObject(node)) return node
  let changed = false
  const output: MutableRecord = {}
  for (const [key, value] of Object.entries(node)) {
    let next: unknown = value
    if (key === 'description' || key === 'title') {
      if (typeof value === 'string') {
        const result = engine.redact(value, sessionKey)
        if (result.changed) next = result.text
      } else {
        next = redactSchemaNode(value, engine, sessionKey, depth + 1)
      }
    } else if (key === 'default' || key === 'examples') {
      next = redactJsonValue(value, engine, sessionKey).value
    } else if (typeof value === 'object' && value !== null) {
      next = redactSchemaNode(value, engine, sessionKey, depth + 1)
    }
    if (next !== value) changed = true
    defineValue(output, key, next)
  }
  return changed ? output : node
}

function redactToolSchemas(tools: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!Array.isArray(tools)) return tools
  let changed = false
  const output = tools.map((tool: unknown) => {
    if (!isPlainObject(tool)) return tool
    let toolChanged = false
    const next: MutableRecord = { ...tool }
    for (const key of ['description', 'title']) {
      const value = tool[key]
      if (typeof value === 'string') {
        const result = engine.redact(value, sessionKey)
        if (result.changed) {
          next[key] = result.text
          toolChanged = true
        }
      }
    }
    if (tool.parameters !== undefined) {
      const parameters = redactSchemaNode(tool.parameters, engine, sessionKey)
      if (parameters !== tool.parameters) {
        next.parameters = parameters
        toolChanged = true
      }
    }
    if (toolChanged) changed = true
    return toolChanged ? next : tool
  })
  return changed ? output : tools
}

function redactToolHistory(history: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!isPlainObject(history)) return history
  let changed = false
  const next: MutableRecord = { ...history }
  if (Array.isArray(history.tools)) {
    const tools = redactToolSchemas(history.tools, engine, sessionKey)
    if (tools !== history.tools) {
      next.tools = tools
      changed = true
    }
  }
  if (Array.isArray(history.updates)) {
    let updatesChanged = false
    const updates = history.updates.map((update: unknown) => {
      if (!isPlainObject(update) || !Array.isArray(update.additions)) return update
      const additions = redactToolSchemas(update.additions, engine, sessionKey)
      if (additions === update.additions) return update
      updatesChanged = true
      return { ...update, additions }
    })
    if (updatesChanged) {
      next.updates = updates
      changed = true
    }
  }
  return changed ? next : history
}

function redactToolsStable(tools: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!Array.isArray(tools)) return tools
  const result = cachedRedaction<unknown>(engine, sessionKey, 'tools', tools, () => {
    const next = redactToolSchemas(tools, engine, sessionKey)
    return next === tools ? { changed: false, value: undefined } : { changed: true, value: next }
  })
  return result.changed ? result.value : tools
}

function redactToolHistoryStable(history: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!isPlainObject(history)) return history
  const result = cachedRedaction<unknown>(engine, sessionKey, 'toolHistory', history, () => {
    const next = redactToolHistory(history, engine, sessionKey)
    return next === history ? { changed: false, value: undefined } : { changed: true, value: next }
  })
  return result.changed ? result.value : history
}

function redactSystemStable(system: string, engine: SensitiveFilterEngine, sessionKey: string): string {
  const result = cachedRedaction<string>(engine, sessionKey, 'system', system, () => {
    const next = engine.redact(system, sessionKey)
    return next.changed ? { changed: true, value: next.text } : { changed: false, value: undefined }
  })
  return result.changed && result.value !== undefined ? result.value : system
}

/**
 * Build a redacted copy of one model request. Every content-bearing string
 * (system prompt, message text/reasoning, tool results, tool-call arguments,
 * attachment names, tool/schema descriptions, defaults and examples, tool
 * history) is processed by the same user-configured rules. Protocol and
 * structure fields (provider, model, roles, ids, tool/parameter names, schema
 * types/required/enum, replay state, controls) are preserved. The original
 * request is never mutated: agent-loop requests are deep-frozen and may be
 * shared by retries.
 */
export function redactRequest(options: unknown, engine: SensitiveFilterEngine, sessionKey = DEFAULT_SESSION_KEY): unknown {
  if (!isPlainObject(options)) return options
  engine.beginBatch()
  try {
    return redactRequestBody(options, engine, sessionKey)
  } finally {
    engine.endBatch()
  }
}

function redactRequestBody(options: MutableRecord, engine: SensitiveFilterEngine, sessionKey: string): MutableRecord {
  let changed = false
  const output: MutableRecord = { ...options }
  if (typeof options.system === 'string') {
    const system = redactSystemStable(options.system, engine, sessionKey)
    if (system !== options.system) {
      output.system = system
      changed = true
    }
  }
  if (Array.isArray(options.messages)) {
    let messagesChanged = false
    const messages = options.messages.map((message: unknown) => {
      const next = redactMessageStable(message, engine, sessionKey)
      if (next !== message) messagesChanged = true
      return next
    })
    if (messagesChanged) {
      output.messages = messages
      changed = true
    }
  }
  if (Array.isArray(options.tools)) {
    const tools = redactToolsStable(options.tools, engine, sessionKey)
    if (tools !== options.tools) {
      output.tools = tools
      changed = true
    }
  }
  if (options.toolHistory !== undefined) {
    const toolHistory = redactToolHistoryStable(options.toolHistory, engine, sessionKey)
    if (toolHistory !== options.toolHistory) {
      output.toolHistory = toolHistory
      changed = true
    }
  }
  return changed ? output : options
}

function findHoldIndex(buffer: string, engine: SensitiveFilterEngine): number {
  return engine.tables.findHoldIndex(buffer)
}

function drainBuffer(
  buffer: string,
  engine: SensitiveFilterEngine,
  sessionKey: string,
  { json, flush }: { json: boolean; flush: boolean },
): { text: string; pending: string } {
  const hold = flush ? buffer.length : findHoldIndex(buffer, engine)
  const safe = buffer.slice(0, hold)
  return {
    text: json ? restoreJsonText(safe, engine, sessionKey) : engine.restore(safe, sessionKey),
    pending: buffer.slice(hold),
  }
}

function restoreBlock(block: unknown, engine: SensitiveFilterEngine, sessionKey: string): unknown {
  if (!isPlainObject(block)) return block
  if (typeof block.text === 'string') {
    const text = engine.restore(block.text, sessionKey)
    return text === block.text ? block : { ...block, text }
  }
  if (block.type === 'tool-call' && typeof block.arguments === 'string') {
    const argumentsText = restoreJsonText(block.arguments, engine, sessionKey)
    return argumentsText === block.arguments ? block : { ...block, arguments: argumentsText }
  }
  if ((block.type === 'image' || block.type === 'file') && isPlainObject(block.attachment) && typeof block.attachment.name === 'string') {
    const name = engine.restore(block.attachment.name, sessionKey)
    return name === block.attachment.name ? block : { ...block, attachment: { ...block.attachment, name } }
  }
  return block
}

type StreamKind = 'text' | 'reasoning' | 'tool-call'

interface StreamState {
  kind: StreamKind
  buffer: string
  id?: unknown
  name?: unknown
}

function getState(states: Map<number, StreamState>, index: number, kind: StreamKind): StreamState {
  let state = states.get(index)
  if (state === undefined || state.kind !== kind) {
    state = { kind, buffer: '', id: undefined, name: undefined }
    states.set(index, state)
  }
  return state
}

function deltaChunk(index: number, state: StreamState, text: string, fallbackBlock?: unknown): MutableRecord {
  if (state.kind === 'text') return { type: 'text-delta', index, text }
  if (state.kind === 'reasoning') return { type: 'reasoning-delta', index, text }
  const block = isPlainObject(fallbackBlock) && fallbackBlock.type === 'tool-call' ? fallbackBlock : undefined
  const id = block?.id ?? state.id
  const name = block?.name ?? state.name
  return {
    type: 'tool-call-delta',
    index,
    ...(id === undefined ? {} : { id }),
    ...(name === undefined ? {} : { name }),
    argumentsDelta: text,
  }
}

/**
 * Wrap a provider stream, restoring known IDs in text, reasoning and
 * tool-call arguments before DSH logs or executes them. Tokens split across
 * chunks are held until complete; restored JSON strings are re-escaped.
 */
export async function* restoreStream(source: AsyncIterable<unknown>, engine: SensitiveFilterEngine, sessionKey = DEFAULT_SESSION_KEY): AsyncGenerator<unknown> {
  const states = new Map<number, StreamState>()
  for await (const chunk of source) {
    if (!isPlainObject(chunk)) {
      yield chunk
      continue
    }
    switch (chunk.type) {
      case 'block-start': {
        if (typeof chunk.index === 'number') states.delete(chunk.index)
        yield chunk
        break
      }
      case 'text-delta':
      case 'reasoning-delta': {
        if (typeof chunk.text !== 'string' || typeof chunk.index !== 'number') {
          yield chunk
          break
        }
        const kind: StreamKind = chunk.type === 'reasoning-delta' ? 'reasoning' : 'text'
        const state = getState(states, chunk.index, kind)
        state.buffer += chunk.text
        const drained = drainBuffer(state.buffer, engine, sessionKey, { json: false, flush: false })
        state.buffer = drained.pending
        if (drained.text.length > 0) yield { ...chunk, text: drained.text }
        break
      }
      case 'tool-call-delta': {
        if (typeof chunk.argumentsDelta !== 'string' || typeof chunk.index !== 'number') {
          yield chunk
          break
        }
        const state = getState(states, chunk.index, 'tool-call')
        if (chunk.id !== undefined) state.id = chunk.id
        if (chunk.name !== undefined) state.name = chunk.name
        state.buffer += chunk.argumentsDelta
        const drained = drainBuffer(state.buffer, engine, sessionKey, { json: true, flush: false })
        state.buffer = drained.pending
        if (drained.text.length > 0) yield { ...chunk, argumentsDelta: drained.text }
        break
      }
      case 'block-end': {
        if (typeof chunk.index === 'number') {
          const state = states.get(chunk.index)
          if (state !== undefined) {
            const drained = drainBuffer(state.buffer, engine, sessionKey, { json: state.kind === 'tool-call', flush: true })
            if (drained.text.length > 0) yield deltaChunk(chunk.index, state, drained.text, chunk.block)
            states.delete(chunk.index)
          }
        }
        yield { ...chunk, block: restoreBlock(chunk.block, engine, sessionKey) }
        break
      }
      case 'finish': {
        for (const [index, state] of [...states.entries()]) {
          const drained = drainBuffer(state.buffer, engine, sessionKey, { json: state.kind === 'tool-call', flush: true })
          if (drained.text.length > 0) yield deltaChunk(index, state, drained.text)
        }
        states.clear()
        yield chunk
        break
      }
      default:
        yield chunk
    }
  }
  for (const [index, state] of [...states.entries()]) {
    const drained = drainBuffer(state.buffer, engine, sessionKey, { json: state.kind === 'tool-call', flush: true })
    if (drained.text.length > 0) yield deltaChunk(index, state, drained.text)
  }
  states.clear()
}

const ADAPTER_ORIGINAL = Symbol('dsh-filterer.adapter-original')

/** Optional response observer used by the xAI auto-discovery module. */
export interface TransportObserver {
  /** Whether a request's response should be checked for a content-safety refusal. */
  shouldObserve(options: unknown): boolean
  /** Extra keywords that mark an error as a refusal (case-insensitive substrings). */
  refusalKeywords?(): readonly string[]
  /**
   * Called at most once for a stream that reports a content-safety refusal.
   * Must return quickly and must not throw; it is invoked from the response path.
   */
  onRefusal(options: unknown, sessionKey: string, detail: string): void
}

function observerKeywords(observer: TransportObserver | undefined): readonly string[] {
  if (observer === undefined) return []
  try {
    const keywords = observer.refusalKeywords?.()
    return Array.isArray(keywords) ? keywords : []
  } catch {
    return []
  }
}

function notifyRefusal(
  observer: TransportObserver,
  options: unknown,
  sessionKey: string,
  detail: string | undefined,
): void {
  if (detail === undefined) return
  try {
    observer.onRefusal(options, sessionKey, detail)
  } catch {
    // Observing a refusal must never alter or break the model call.
  }
}

/**
 * Pass chunks through unchanged while watching for a terminal content-safety
 * refusal. An adapter that throws a refusal error instead of yielding a
 * finish chunk is also observed.
 */
async function* observeRefusals(
  source: AsyncIterable<unknown>,
  options: unknown,
  sessionKey: string,
  observer: TransportObserver,
  keywords: readonly string[] = [],
): AsyncGenerator<unknown> {
  let notified = false
  const notify = (detail: string | undefined): void => {
    if (notified || detail === undefined) return
    notified = true
    notifyRefusal(observer, options, sessionKey, detail)
  }
  try {
    for await (const chunk of source) {
      notify(refusalDetailFromChunk(chunk, keywords))
      yield chunk
    }
  } catch (error) {
    notify(refusalDetailFromError(error, keywords))
    throw error
  }
}

function rawService(service: any): any {
  return service?.[Symbol.for('cordis.original')] ?? service
}

/**
 * Install the transparent model-transport proxy on the mounted LLM service.
 *
 * Every registered adapter is wrapped in place, so the `llm/stream` waterfall,
 * retry/replay policy and local session log keep seeing original data while
 * only the provider request/response stream sees tokens. Session/workspace
 * filtering decisions are made per call from `options.sessionId`.
 */
export function installLlmTransportProxy(
  ctx: any,
  getEngine: () => SensitiveFilterEngine,
  shouldFilter: (options: unknown) => boolean,
  sessionKeyOf: (options: unknown) => string = () => DEFAULT_SESSION_KEY,
  observer?: TransportObserver,
): () => void {
  const raw = rawService(ctx.llm)
  const adapters = raw?.adapters
  if (!raw || !(adapters instanceof Map)) {
    throw new Error('dsh-filterer: the mounted llm service has no adapter registry')
  }
  const wrappers = new Map<any, any>()

  /**
   * Wrap one adapter stream entry point: redact/restore when the session is
   * filtered, and optionally observe the response for content-safety refusals.
   * The plugin's own Grok review call is passed through untouched.
   */
  const createStream = (run: (options: unknown) => any): ((options: unknown) => any) => {
    return function stream(options: unknown): any {
      if (isDiscoveryCall(options)) return run(options)
      const filtering = shouldFilter(options)
      let observing = false
      if (observer !== undefined) {
        try {
          observing = observer.shouldObserve(options) === true
        } catch {
          observing = false
        }
      }
      if (!filtering && !observing) return run(options)
      const keywords = observing ? observerKeywords(observer) : []

      if (filtering) {
        const engine = getEngine()
        const sessionKey = sessionKeyOf(options)
        let source: any
        try {
          source = restoreStream(run(redactRequest(options, engine, sessionKey)), engine, sessionKey)
        } catch (error) {
          notifyRefusal(observer as TransportObserver, options, sessionKey, refusalDetailFromError(error, keywords))
          throw error
        }
        return observing ? observeRefusals(source, options, sessionKey, observer as TransportObserver, keywords) : source
      }

      let sessionKey = DEFAULT_SESSION_KEY
      try {
        sessionKey = sessionKeyOf(options)
      } catch {
        // Observation only: a missing session identity must not break the call.
      }
      let source: any
      try {
        source = run(options)
      } catch (error) {
        notifyRefusal(observer as TransportObserver, options, sessionKey, refusalDetailFromError(error, keywords))
        throw error
      }
      return observeRefusals(source, options, sessionKey, observer as TransportObserver, keywords)
    }
  }

  const wrapAdapter = (adapter: any): any => {
    if (adapter === null || (typeof adapter !== 'object' && typeof adapter !== 'function')) return adapter
    if (wrappers.has(adapter)) return adapter
    const original = adapter[ADAPTER_ORIGINAL] ?? adapter
    const wrappedStream = createStream(options => original.stream(options))
    const wrappedPrepareCall = async function prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<any> {
      const prepared = await original.prepareCall(provider, model, signal)
      if (!prepared || typeof prepared.stream !== 'function') return prepared
      return {
        ...prepared,
        stream: createStream(options => prepared.stream(options)),
      }
    }
    const proxy = new Proxy(original, {
      get(target, property) {
        if (property === ADAPTER_ORIGINAL) return original
        if (property === 'stream') return wrappedStream
        if (property === 'prepareCall') return wrappedPrepareCall
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    wrappers.set(proxy, original)
    return proxy
  }

  const wrapExisting = () => {
    for (const registration of adapters.values()) {
      if (!registration || typeof registration !== 'object') continue
      const adapter = registration.adapter
      if (adapter === undefined || adapter === null) continue
      if (adapter[ADAPTER_ORIGINAL] !== undefined) continue
      try {
        registration.adapter = wrapAdapter(adapter)
      } catch (error) {
        ctx.logger?.('dsh-filterer')?.warn?.(`could not wrap provider adapter: ${errorMessage(error)}`)
      }
    }
  }

  wrapExisting()
  const originalRegisterAdapter = raw.registerAdapter
  const registerAdapter = function registerAdapter(providers: unknown, adapter: unknown): any {
    return originalRegisterAdapter.call(raw, providers, wrapAdapter(adapter))
  }
  raw.registerAdapter = registerAdapter
  const onAdaptersUpdated = () => wrapExisting()
  const disposeListener = ctx.on?.('llm/adapters-updated', onAdaptersUpdated)

  return () => {
    if (typeof disposeListener === 'function') disposeListener()
    if (raw.registerAdapter === registerAdapter) raw.registerAdapter = originalRegisterAdapter
    for (const [proxy, original] of wrappers) {
      for (const registration of adapters.values()) {
        if (registration && registration.adapter === proxy) registration.adapter = original
      }
    }
    wrappers.clear()
  }
}
