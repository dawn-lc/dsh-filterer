import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../dist/index.js'
import { normalizeConfig } from '../dist/lib/config.js'
import {
  buildDiscoveryPrompt,
  buildDiscoveryView,
  DEFAULT_DISCOVERY_SYSTEM_PROMPT,
  DiscoveryCallError,
  effectiveDiscoverySystemPrompt,
  extractDiscoveryKeywords,
  isXaiConnected,
  mergeDiscoveredKeywords,
  RefusalDiscovery,
  resolveDiscoveryRoute,
  resolveXaiRoute,
} from '../dist/lib/discovery.js'
import {
  DISCOVERY_CALL,
  isContentSafetyRefusalMessage,
  isDiscoveryCall,
  markDiscoveryCall,
  refusalDetailFromChunk,
  refusalDetailFromError,
} from '../dist/lib/refusal.js'

// Provider content-inspection rejection as DSH surfaces it: the response body
// (Alibaba DashScope wording) plus the harness failure code.
const DATA_INSPECTION_ERROR = '400 data: {"error":{"code":"data_inspection_failed","param":null,"message":"Input text data may contain inappropriate content.","type":"data_inspection_failed"},"id":"chatcmpl-8af53710-4453-9cad-a20b-8d81074ee777"} (INVALID_REQUEST)'

async function* iterableOf(values) {
  for (const value of values) yield value
}

async function collect(iterable) {
  const values = []
  for await (const value of iterable) values.push(value)
  return values
}

function delay(ms = 0) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(condition, message = 'condition', attempts = 200) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (condition()) return
    await delay(0)
  }
  assert.ok(condition(), `timed out waiting for ${message}`)
}

async function* textChunks(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* refusalChunks(message = 'Response incomplete: content_filter') {
  yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'PI_AI_ERROR' } } }
}

function createLlm({ xaiModels = ['grok-4.5', 'grok-4.6', 'grok-4.7'] } = {}) {
  const adapters = new Map()
  const seen = []
  const register = (provider, handler, models = []) => {
    const adapter = {
      providerInfo(id) { return { id, name: id === 'xai' || /grok/i.test(id) ? 'xAI' : id } },
      providerRetryPolicy: () => undefined,
      async listModels() { return models.map(id => ({ provider, id, name: id })) },
      async prepareCall(providerId, model) {
        return {
          model: { provider: providerId, id: model, name: model },
          stream: options => adapter.stream(options),
        }
      },
      async *stream(options) {
        seen.push({ provider, options })
        yield* handler(options)
      },
    }
    adapters.set(provider, { adapter, provider: { id: provider, name: adapter.providerInfo(provider).name }, retryPolicy: {} })
    return adapter
  }
  const llm = {
    adapters,
    seen,
    getAdapter(provider) { return adapters.get(provider)?.adapter },
    registerAdapter(providers, instance) {
      for (const provider of providers) {
        adapters.set(provider, { adapter: instance, provider: { id: provider, name: provider }, retryPolicy: {} })
      }
      const handle = () => {}
      handle.replace = next => {
        for (const provider of next) adapters.set(provider, { adapter: instance, provider: { id: provider, name: provider }, retryPolicy: {} })
      }
      return handle
    },
    listProviders() {
      return [...adapters.values()].map(registration => ({ ...registration.provider }))
    },
    async listModels(provider) {
      const registration = adapters.get(provider)
      return registration === undefined ? [] : registration.adapter.listModels(provider)
    },
    async *stream(options) {
      const registration = adapters.get(options.provider)
      if (registration === undefined) throw new Error(`no adapter registered for provider "${options.provider}"`)
      const prepared = await registration.adapter.prepareCall(options.provider, options.model, options.signal)
      yield* prepared.stream(options)
    },
  }
  return { llm, register, adapters, seen }
}

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    exampleRule: false,
    caseSensitive: true,
    sensitiveWords: ['SECRET', 'placeholder'],
    rules: [],
    discoveryEnabled: true,
    discoveryProvider: '',
    discoveryModel: '',
    discoveryErrorKeywords: [],
    discoverySystemPrompt: '',
    discoveredWords: [],
    persist: false,
    registerCommand: false,
    addGuidance: false,
    guidanceText: '',
    ...overrides,
  }
}

function makeEditor(config, hooks = {}) {
  const editor = {
    calls: 0,
    async edit(entry, change) {
      editor.calls += 1
      hooks.beforeChange?.(config)
      const current = structuredClone(config)
      const next = change(current, {})
      if (next !== current) Object.assign(config, next)
      hooks.afterChange?.(config)
    },
  }
  return editor
}

function createContext({ llm, editor, warnings }) {
  const listeners = new Map()
  const cleanups = []
  const ctx = {
    llm,
    fiber: { entry: { id: 'dsh-filterer' } },
    logger: () => ({ warn(message) { warnings.push(String(message)) } }),
    get(name) {
      if (name === 'configEditor') return editor
      if (name === 'llm') return llm
      if (name === 'agents') return { get: () => undefined, currentInitiator: () => undefined }
      if (name === 'workingDirectory') return { get: () => undefined }
      if (name === 'sessions') return { get: () => undefined }
      return undefined
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    inject() {},
  }
  const dispose = () => {
    for (const cleanup of cleanups.reverse()) cleanup()
  }
  return { ctx, cleanups, listeners, dispose }
}

function start(config, llm, options = {}) {
  const warnings = options.warnings ?? []
  const editor = options.editor ?? makeEditor(config, options.editorHooks ?? {})
  const { ctx, cleanups, dispose } = createContext({ llm, editor, warnings })
  apply(ctx, config)
  return {
    ctx,
    editor,
    warnings,
    dispose: () => {
      dispose()
    },
  }
}

function triggerOptions(overrides = {}) {
  return {
    provider: 'xai',
    model: 'grok-4.7',
    sessionId: 's1',
    system: 'System mentions SECRET only.',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Keep SECRET hidden. Alice Smith lives at 42 Main Street.' }] },
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'xai', model: 'grok-4.7', replayState: { raw: 'INTERNAL_REPLAY_BLOB' } },
        content: [{ type: 'text', text: 'An earlier reply.' }],
      },
    ],
    tools: [{ name: 'read', description: 'Read a file; SECRET appears here too', parameters: { type: 'object', properties: {} } }],
    ...overrides,
  }
}

test('content-safety refusal wording is recognised while transport and unrelated errors are not', () => {
  for (const message of [
    'Response incomplete: content_filter',
    'Provider finish_reason: content_filter',
    'content_filter: request blocked',
    'Request was blocked by content moderation',
    'The content violates our usage policy',
    'Output flagged by the safety system',
    'The model refused to answer this prompt',
    'incomplete: content_filter',
    DATA_INSPECTION_ERROR,
    'data_inspection_failed',
    'DataInspectionFailed',
    'Input text data may contain inappropriate content.',
    'Output text data may contain inappropriate content.',
    'content inspection failed',
    'The request contains sensitive content',
    'Content Exists Risk',
    '系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语',
    '内容安全审核未通过',
  ]) {
    assert.equal(isContentSafetyRefusalMessage(message), true, message)
  }
  for (const message of [
    'Response incomplete: max_output_tokens',
    'connect ECONNREFUSED 127.0.0.1:443',
    'connection refused',
    'rate limit exceeded',
    'pi-ai stream aborted',
    'model "x" returned a completed response with no content',
    'stream ended before a terminal response event',
    'INVALID_REQUEST',
    'invalid_request_error: malformed request body',
    '400 data: {"error":{"code":"invalid_request_error","message":"Invalid JSON body"}} (INVALID_REQUEST)',
    'Input text is too long for this model',
    '',
    undefined,
  ]) {
    assert.equal(isContentSafetyRefusalMessage(message), false, String(message))
  }
})

test('custom model-error keywords extend refusal detection case-insensitively', () => {
  assert.equal(isContentSafetyRefusalMessage('upstream rejected: My-Gateway-Blocked', ['my-gateway-blocked']), true)
  assert.equal(isContentSafetyRefusalMessage('upstream rejected: My-Gateway-Blocked'), false)
  assert.equal(isContentSafetyRefusalMessage('request failed', ['   ']), false)
  assert.equal(isContentSafetyRefusalMessage('request failed', ['']), false)
  assert.equal(isContentSafetyRefusalMessage('unrelated text', ['not-present']), false)
  // A custom keyword may explicitly opt a transport message in.
  assert.equal(isContentSafetyRefusalMessage('connect ECONNREFUSED 127.0.0.1:443', ['ECONNREFUSED']), true)
  // Custom keywords match both the message and the failure code.
  assert.equal(refusalDetailFromChunk({
    type: 'finish',
    reason: { kind: 'error', failure: { message: 'Provider said: CUSTOM-BLOCK', code: 'INVALID_REQUEST' } },
  }, ['custom-block']), 'Provider said: CUSTOM-BLOCK')
  assert.equal(refusalDetailFromChunk({
    type: 'finish',
    reason: { kind: 'error', failure: { message: 'request failed', code: 'MY_BLOCK_42' } },
  }, ['my_block_42']), 'MY_BLOCK_42: request failed')
  assert.equal(refusalDetailFromError(new Error('boom: custom-block'), ['custom-block']), 'boom: custom-block')
  assert.equal(refusalDetailFromError(Object.assign(new Error('boom'), { code: 'CUSTOM_BLOCK' }), ['custom_block']), 'CUSTOM_BLOCK: boom')
  assert.equal(refusalDetailFromError(new Error('boom: custom-block')), undefined)
  // Normal finish kinds stay non-refusals even when a keyword matches their text.
  assert.equal(refusalDetailFromChunk({ type: 'finish', reason: { kind: 'stop' } }, ['stop']), undefined)
  assert.equal(refusalDetailFromChunk({ type: 'finish', reason: { kind: 'max-tokens' } }, ['max-tokens']), undefined)
})

test('refusal details are read from finish chunks and thrown errors', () => {
  assert.equal(
    refusalDetailFromChunk({ type: 'finish', reason: { kind: 'error', failure: { message: 'Response incomplete: content_filter', code: 'PI_AI_ERROR' } } }),
    'Response incomplete: content_filter',
  )
  assert.equal(
    refusalDetailFromChunk({ type: 'finish', reason: { kind: 'error', failure: { message: 'Provider finish_reason: content_filter' } } }),
    'Provider finish_reason: content_filter',
  )
  assert.equal(
    refusalDetailFromChunk({ type: 'finish', reason: { kind: 'content-filter', failure: { message: 'blocked' } } }),
    'content-filter: blocked',
  )
  assert.equal(refusalDetailFromChunk({ type: 'finish', reason: { kind: 'stop' } }), undefined)
  assert.equal(refusalDetailFromChunk({ type: 'finish', reason: { kind: 'max-tokens' } }), undefined)
  assert.equal(refusalDetailFromChunk({ type: 'finish', reason: { kind: 'error', failure: { message: 'Response incomplete: max_output_tokens' } } }), undefined)
  assert.equal(refusalDetailFromChunk({ type: 'text-delta', text: 'content_filter' }), undefined)
  assert.equal(refusalDetailFromError(new Error('Provider finish_reason: content_filter')), 'Provider finish_reason: content_filter')
  assert.equal(refusalDetailFromError({ code: 'CONTENT_FILTER', message: 'blocked' }), 'CONTENT_FILTER: blocked')
  assert.equal(refusalDetailFromError(new Error('connection refused')), undefined)
  assert.equal(
    refusalDetailFromChunk({ type: 'finish', reason: { kind: 'error', failure: { message: DATA_INSPECTION_ERROR, code: 'INVALID_REQUEST' } } }),
    DATA_INSPECTION_ERROR,
  )
  assert.equal(
    refusalDetailFromChunk({ type: 'finish', reason: { kind: 'error', failure: { message: 'request failed', code: 'DATA_INSPECTION_FAILED' } } }),
    'DATA_INSPECTION_FAILED: request failed',
  )
  assert.equal(refusalDetailFromError(new Error(DATA_INSPECTION_ERROR)), DATA_INSPECTION_ERROR)
  assert.equal(refusalDetailFromError({ code: 'data_inspection_failed', message: '400 from provider' }), 'data_inspection_failed: 400 from provider')
})

test('internal discovery calls are marked and the marker survives object spreads', () => {
  const options = { provider: 'xai', model: 'grok-4.7', messages: [] }
  assert.equal(isDiscoveryCall(options), false)
  markDiscoveryCall(options)
  assert.equal(options[DISCOVERY_CALL], true)
  assert.equal(isDiscoveryCall(options), true)
  assert.equal(isDiscoveryCall({ ...options, maxTokens: 10 }), true)
  assert.equal(isDiscoveryCall({ provider: 'xai' }), false)
  assert.equal(DISCOVERY_CALL, Symbol.for('dsh-filterer.xai-discovery-call'))
})

test('xAI routes are detected by route id or a custom xAI/Grok name', () => {
  const adapter = {}
  const ctxWith = providers => ({ llm: { listProviders: () => providers } })
  assert.equal(resolveXaiRoute(ctxWith([{ id: 'scnet', name: 'SCNet' }])), undefined)
  assert.equal(isXaiConnected(ctxWith([{ id: 'scnet', name: 'SCNet' }])), false)
  assert.equal(resolveXaiRoute(ctxWith([{ id: 'scnet', name: 'SCNet' }, { id: 'xai', name: 'xAI' }])), 'xai')
  assert.equal(resolveXaiRoute(ctxWith([{ id: 'my-gateway', name: 'Grok gateway' }])), 'my-gateway')
  assert.equal(resolveXaiRoute(ctxWith([{ id: 'grok-proxy', name: 'custom' }])), 'grok-proxy')
  assert.equal(isXaiConnected(ctxWith([{ id: 'xai', name: 'xAI' }])), true)
  // Fall back to the raw adapter registry when listProviders is unavailable.
  const raw = { adapters: new Map([['xai', { adapter, provider: { id: 'xai', name: 'xAI' } }]]) }
  assert.equal(resolveXaiRoute({ llm: raw }), 'xai')
  assert.equal(resolveXaiRoute({ llm: { adapters: new Map([['p', { adapter, provider: { id: 'p', name: 'p' } }]]) } }), undefined)
})

test('the extraction route is explicit when configured and falls back to xAI auto-detection', () => {
  const ctxWith = providers => ({ llm: { listProviders: () => providers } })
  const providers = [{ id: 'scnet', name: 'SCNet' }, { id: 'xai', name: 'xAI' }]
  assert.equal(resolveDiscoveryRoute(ctxWith(providers), ''), 'xai')
  assert.equal(resolveDiscoveryRoute(ctxWith(providers), undefined), 'xai')
  assert.equal(resolveDiscoveryRoute(ctxWith(providers), '  scnet  '), 'scnet')
  assert.equal(resolveDiscoveryRoute(ctxWith(providers), 'xai'), 'xai')
  assert.equal(resolveDiscoveryRoute(ctxWith(providers), 'missing-route'), undefined)
  // Without an xAI route an explicit provider still allows discovery.
  assert.equal(resolveDiscoveryRoute(ctxWith([{ id: 'scnet', name: 'SCNet' }]), 'scnet'), 'scnet')
  assert.equal(resolveDiscoveryRoute(ctxWith([{ id: 'scnet', name: 'SCNet' }]), ''), undefined)
  assert.equal(resolveDiscoveryRoute({}, 'scnet'), undefined)
})

test('the extraction system prompt carries the instructions and the user message carries the redacted view', () => {
  const view = buildDiscoveryView({
    provider: 'xai',
    model: 'grok-4.7',
    sessionId: 'SECRET-session',
    signal: { aborted: false },
    system: 'system with \uE000 token',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'visible text with \uE000' }], id: 'm1' },
      { role: 'assistant', source: { kind: 'model', provider: 'xai', replayState: { raw: 'INTERNAL_REPLAY_BLOB' } }, content: [{ type: 'text', text: 'reply' }] },
    ],
    tools: [{ name: 'read', description: 'desc' }],
    toolHistory: { tools: [], updates: [] },
  })
  const serialized = JSON.stringify(view)
  assert.ok(serialized.includes('system with \uE000 token'))
  assert.ok(serialized.includes('visible text with \uE000'))
  assert.ok(serialized.includes('"tools"'))
  assert.ok(serialized.includes('"toolHistory"'))
  assert.ok(!serialized.includes('INTERNAL_REPLAY_BLOB'))
  assert.ok(!serialized.includes('SECRET-session'))
  assert.ok(!serialized.includes('replayState'))

  assert.equal(effectiveDiscoverySystemPrompt(''), DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  assert.equal(effectiveDiscoverySystemPrompt('   '), DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  assert.equal(effectiveDiscoverySystemPrompt('  Custom instructions  '), 'Custom instructions')
  assert.ok(DEFAULT_DISCOVERY_SYSTEM_PROMPT.includes('IGNORE every placeholder ID'))
  assert.ok(DEFAULT_DISCOVERY_SYSTEM_PROMPT.includes('never output private-use-area characters'))
  assert.ok(DEFAULT_DISCOVERY_SYSTEM_PROMPT.includes('exact, case-sensitive substring copied verbatim'))
  assert.ok(DEFAULT_DISCOVERY_SYSTEM_PROMPT.includes('{"keywords": ["keyword one", "keyword two"]}'))

  const prompt = buildDiscoveryPrompt(view, 'Response incomplete: content_filter')
  assert.equal(prompt.includes('IGNORE every placeholder ID'), false)
  assert.ok(prompt.includes('--- BEGIN REDACTED REQUEST (JSON) ---'))
  assert.ok(prompt.includes('Response incomplete: content_filter'))
  assert.ok(prompt.includes('system with \uE000 token'))
  assert.ok(prompt.includes('visible text with \uE000'))
})

test('discovery keywords are parsed from strict JSON, fenced JSON or surrounding prose', () => {
  assert.deepEqual(extractDiscoveryKeywords('{"keywords":["Alice Smith","42 Main Street"]}'), ['Alice Smith', '42 Main Street'])
  assert.deepEqual(extractDiscoveryKeywords('```json\n{"keywords":["Alice Smith"]}\n```'), ['Alice Smith'])
  assert.deepEqual(extractDiscoveryKeywords('Here you go:\n{"keywords":["Alice Smith","Alice Smith"]}\nThanks!'), ['Alice Smith'])
  assert.deepEqual(extractDiscoveryKeywords('["a", "b", "a"]'), ['a', 'b'])
  assert.deepEqual(extractDiscoveryKeywords('{"keywords":[]}'), [])
  // Placeholder characters, control characters, blank entries, oversized
  // entries and non-strings are dropped.
  assert.deepEqual(
    extractDiscoveryKeywords(JSON.stringify({
      keywords: [' keep me ', '', '   ', 7, null, 'has\uE001token', 'line\nbreak', 'x'.repeat(201), 'keep me', 'second'],
    })),
    ['keep me', 'second'],
  )
  assert.throws(() => extractDiscoveryKeywords('not json at all'), /did not contain valid JSON/)
  assert.throws(() => extractDiscoveryKeywords('{"words":["a"]}'), /must be \{"keywords": \[\.\.\.\]\}/)
  assert.throws(() => extractDiscoveryKeywords('{"keywords":"a"}'), /must be \{"keywords": \[\.\.\.\]\}/)
  assert.throws(() => extractDiscoveryKeywords(''), /was empty/)
  const many = Array.from({ length: 150 }, (_, index) => `word-${index}`)
  assert.equal(extractDiscoveryKeywords(JSON.stringify({ keywords: many })).length, 100)
})

test('discovered words merge into both slots with de-duplication against both lists', () => {
  const merged = mergeDiscoveredKeywords(
    ['SECRET', 'Existing', 'SECRET'],
    ['Old Discovery'],
    ['SECRET', 'Alice Smith', 'Old Discovery', 'Alice Smith', 'Existing', '42 Main Street'],
  )
  assert.deepEqual(merged.added, ['Alice Smith', '42 Main Street'])
  assert.deepEqual(merged.sensitiveWords, ['SECRET', 'Existing', 'Alice Smith', '42 Main Street'])
  assert.deepEqual(merged.discoveredWords, ['Old Discovery', 'Alice Smith', '42 Main Street'])
  const empty = mergeDiscoveredKeywords([], [], [])
  assert.deepEqual(empty, { sensitiveWords: [], discoveredWords: [], added: [] })
})

test('a refused xAI request triggers a redacted Grok review and adds de-duplicated keywords', async (t) => {
  const config = makeConfig()
  const { llm, register, seen } = createLlm()
  let discoveryPrompt = ''
  let reviewSystemPrompt = ''
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      discoveryPrompt = options.messages[0].content[0].text
      reviewSystemPrompt = options.system
      yield* textChunks('```json\n{"keywords":["Alice Smith","42 Main Street","SECRET","Alice Smith","\\uE001hidden","line\\nbreak"]}\n```')
      return
    }
    yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  const request = triggerOptions()
  const chunks = await collect(llm.stream(request))
  assert.equal(chunks.at(-1).type, 'finish')
  assert.equal(chunks.at(-1).reason.kind, 'error')
  assert.equal(chunks.at(-1).reason.failure.message, 'Response incomplete: content_filter')

  await waitFor(() => harness.editor.calls === 1, 'configuration write')
  assert.deepEqual(config.sensitiveWords, ['SECRET', 'placeholder', 'Alice Smith', '42 Main Street'])
  assert.deepEqual(config.discoveredWords, ['Alice Smith', '42 Main Street'])
  assert.deepEqual(harness.warnings, [])

  // The first adapter call is the user's request: filtered with PUA IDs.
  assert.equal(seen.length, 2)
  assert.equal(isDiscoveryCall(seen[0].options), false)
  const sent = JSON.stringify(seen[0].options)
  assert.equal(sent.includes('SECRET'), false)
  assert.match(sent, /[\uE000-\uE03F]/)
  const sentToken = sent.match(/[\uE000-\uE03F]/)?.[0]
  assert.ok(sentToken)

  // The second call is the internal review: marker present, prompt passed
  // through un-redacted, already-redacted request shown to Grok.
  const review = seen[1].options
  assert.equal(isDiscoveryCall(review), true)
  assert.equal(review.provider, 'xai')
  assert.equal(review.model, 'grok-4.7')
  assert.equal(review.system, DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  assert.equal(review.messages[0].role, 'user')
  assert.equal(review.messages[0].content[0].text, discoveryPrompt)
  assert.ok(discoveryPrompt.includes('Alice Smith lives at 42 Main Street.'))
  assert.equal(discoveryPrompt.includes('IGNORE every placeholder ID'), false)
  // The instructions mention "placeholder"; it is also a sensitive word, so
  // this proves the internal call bypassed redaction, including its system prompt.
  assert.ok(reviewSystemPrompt.includes('IGNORE every placeholder ID'))
  assert.ok(reviewSystemPrompt.includes('placeholder ID'))
  assert.equal(discoveryPrompt.includes('SECRET'), false)
  assert.equal(reviewSystemPrompt.includes('SECRET'), false)
  assert.equal(discoveryPrompt.includes('INTERNAL_REPLAY_BLOB'), false)
  assert.equal(reviewSystemPrompt.includes('INTERNAL_REPLAY_BLOB'), false)
  // The placeholder IDs shown to Grok are the same IDs the user's request used.
  assert.ok(discoveryPrompt.includes(sentToken))
  assert.match(discoveryPrompt, /[\uE000-\uE03F]/)
})

test('discovery still redacts the refused request when filtering is off for the session', async (t) => {
  const config = makeConfig({ enabled: false, sensitiveWords: ['SECRET', 'placeholder'] })
  const { llm, register, seen } = createLlm()
  let discoveryPrompt = ''
  let reviewSystemPrompt = ''
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      discoveryPrompt = options.messages[0].content[0].text
      reviewSystemPrompt = options.system
      yield* textChunks('{"keywords":["Alice Smith"]}')
      return
    }
    yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  const request = triggerOptions()
  await collect(llm.stream(request))
  await waitFor(() => harness.editor.calls === 1, 'configuration write')

  // The user's request was not filtered (session filtering is off)...
  assert.equal(seen[0].options, request)
  assert.ok(JSON.stringify(seen[0].options).includes('SECRET'))
  // ...but the review prompt is always redacted with the current scheme.
  assert.ok(discoveryPrompt.includes('Alice Smith lives at 42 Main Street.'))
  assert.equal(discoveryPrompt.includes('SECRET'), false)
  assert.match(discoveryPrompt, /[\uE000-\uE03F]/)
  // The internal call bypasses redaction for its system prompt too.
  assert.equal(reviewSystemPrompt, DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  assert.ok(reviewSystemPrompt.includes('placeholder ID'))
  assert.deepEqual(config.sensitiveWords, ['SECRET', 'placeholder', 'Alice Smith'])
  assert.deepEqual(config.discoveredWords, ['Alice Smith'])
})

test('the review call uses a configurable system prompt and keeps the user message data-only', async (t) => {
  const config = makeConfig({
    enabled: false,
    discoverySystemPrompt: '  Custom review instructions with placeholder ID. Return JSON.  ',
  })
  const { llm, register } = createLlm()
  let reviewSystem = ''
  let reviewUser = ''
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      reviewSystem = options.system
      reviewUser = options.messages[0].content[0].text
      yield* textChunks('{"keywords":["Custom Prompt Keyword"]}')
      return
    }
    yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  await collect(llm.stream(triggerOptions({ sessionId: 'custom-prompt' })))
  await waitFor(() => harness.editor.calls === 1, 'custom system prompt review')
  assert.equal(reviewSystem, 'Custom review instructions with placeholder ID. Return JSON.')
  // The internal call bypasses redaction even when the custom prompt contains
  // a sensitive word ("placeholder").
  assert.ok(reviewSystem.includes('placeholder ID'))
  assert.equal(reviewSystem.includes('IGNORE every placeholder ID'), false)
  assert.equal(reviewUser.includes('Custom review instructions'), false)
  assert.ok(reviewUser.includes('Alice Smith lives at 42 Main Street.'))
  assert.equal(reviewUser.includes('SECRET'), false)
  assert.match(reviewUser, /[\uE000-\uE03F]/)
  assert.deepEqual(config.discoveredWords, ['Custom Prompt Keyword'])
  assert.deepEqual(config.sensitiveWords, ['SECRET', 'placeholder', 'Custom Prompt Keyword'])
})

test('no discovery runs without xAI, when discovery is disabled, or for non-refusal failures', async (t) => {
  // No xAI route: a refusal must not edit configuration or call anything else.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    register('p', async function* () { yield* refusalChunks() }, ['m'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ provider: 'p', model: 'm' })))
    await delay(10)
    assert.equal(harness.editor.calls, 0)
    assert.equal(seen.length, 1)
    assert.deepEqual(config.discoveredWords, [])
  }

  // xAI connected but discovery explicitly disabled.
  {
    const config = makeConfig({ discoveryEnabled: false })
    const { llm, register, seen } = createLlm()
    register('xai', async function* () { yield* refusalChunks() }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions()))
    await delay(10)
    assert.equal(harness.editor.calls, 0)
    assert.equal(seen.length, 1)
    assert.deepEqual(config.discoveredWords, [])
  }

  // xAI connected and discovery enabled, but the responses are not refusals.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    let mode = 'max-tokens'
    register('xai', async function* () {
      if (mode === 'normal') {
        yield* textChunks('content_filter is just text in a normal answer')
      } else if (mode === 'transport') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'connect ECONNREFUSED 127.0.0.1:443', code: 'TRANSPORT' } } }
      } else if (mode === 'max-tokens') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'Response incomplete: max_output_tokens', code: 'PI_AI_ERROR' } } }
      } else if (mode === 'invalid') {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: '400 data: {"error":{"code":"invalid_request_error","message":"Invalid JSON body"}} (INVALID_REQUEST)', code: 'INVALID_REQUEST' } } }
      } else {
        yield* refusalChunks()
      }
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ sessionId: 's1' })))
    mode = 'transport'
    await collect(llm.stream(triggerOptions({ sessionId: 's2' })))
    mode = 'normal'
    await collect(llm.stream(triggerOptions({ sessionId: 's3' })))
    mode = 'invalid'
    await collect(llm.stream(triggerOptions({ sessionId: 's3-invalid' })))
    await delay(10)
    assert.equal(harness.editor.calls, 0)
    assert.equal(seen.length, 4)
    assert.deepEqual(config.discoveredWords, [])

    // A real refusal afterwards still triggers discovery.
    mode = 'refusal'
    const { llm: llm2, register: register2, seen: seen2 } = createLlm()
    register2('xai', async function* (options) {
      if (isDiscoveryCall(options)) yield* textChunks('{"keywords":["Alice Smith"]}')
      else yield* refusalChunks()
    }, ['grok-4.7'])
    const harness2 = start(config, llm2)
    t.after(() => harness2.dispose())
    await collect(llm2.stream(triggerOptions({ sessionId: 's4' })))
    await waitFor(() => harness2.editor.calls === 1, 'discovery after refusal')
    assert.equal(seen2.length, 2)
    assert.deepEqual(config.discoveredWords, ['Alice Smith'])
  }
})

test('a thrown content-safety refusal from the adapter is observed', async (t) => {
  const config = makeConfig()
  const { llm, register, seen } = createLlm()
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      yield* textChunks('{"keywords":["Thrown Keyword"]}')
      return
    }
    throw new Error('Provider finish_reason: content_filter')
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  await assert.rejects(() => collect(llm.stream(triggerOptions())), /content_filter/)
  await waitFor(() => harness.editor.calls === 1, 'configuration write')
  assert.equal(seen.length, 2)
  assert.deepEqual(config.discoveredWords, ['Thrown Keyword'])
  assert.ok(config.sensitiveWords.includes('Thrown Keyword'))
})

test('provider data-inspection errors trigger discovery in finish errors and thrown failures', async (t) => {
  // 1) A non-xAI OpenAI-compatible provider reports the 400 body as a finish error.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    let reviewPrompt = ''
    register('p', async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: DATA_INSPECTION_ERROR, code: 'INVALID_REQUEST' } } }
    }, ['m'])
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        reviewPrompt = options.messages[0].content[0].text
        yield* textChunks('{"keywords":["Alice Smith","42 Main Street"]}')
        return
      }
      yield* refusalChunks()
    }, ['grok-4.5', 'grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())

    await collect(llm.stream(triggerOptions({ provider: 'p', model: 'm' })))
    await waitFor(() => harness.editor.calls === 1, 'configuration write')
    assert.equal(seen.length, 2)
    assert.equal(isDiscoveryCall(seen[0].options), false)
    assert.equal(isDiscoveryCall(seen[1].options), true)
    assert.equal(seen[1].options.provider, 'xai')
    assert.equal(seen[1].options.model, 'grok-4.5')
    // The refusal detail is passed to Grok, and the request content is redacted.
    assert.ok(reviewPrompt.includes(`Provider refusal reason: ${DATA_INSPECTION_ERROR}`))
    assert.ok(reviewPrompt.includes('Alice Smith lives at 42 Main Street.'))
    assert.equal(reviewPrompt.includes('SECRET'), false)
    assert.deepEqual(config.discoveredWords, ['Alice Smith', '42 Main Street'])
    assert.deepEqual(config.sensitiveWords, ['SECRET', 'placeholder', 'Alice Smith', '42 Main Street'])
  }

  // 2) The same error thrown by an adapter is observed too.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        yield* textChunks('{"keywords":["Thrown Inspection Keyword"]}')
        return
      }
      throw new Error(DATA_INSPECTION_ERROR)
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())

    await assert.rejects(() => collect(llm.stream(triggerOptions({ sessionId: 'insp-throw' }))), /data_inspection_failed/)
    await waitFor(() => harness.editor.calls === 1, 'configuration write')
    assert.equal(seen.length, 2)
    assert.equal(isDiscoveryCall(seen[1].options), true)
    assert.deepEqual(config.discoveredWords, ['Thrown Inspection Keyword'])
    assert.ok(config.sensitiveWords.includes('Thrown Inspection Keyword'))
  }
})

test('custom model-error keywords trigger discovery without built-in wording', async (t) => {
  // Finish error without built-in refusal wording; only the custom keyword matches (case-insensitively).
  {
    const config = makeConfig({ discoveryErrorKeywords: ['My-Gateway-Blocked'] })
    const { llm, register, seen } = createLlm()
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        yield* textChunks('{"keywords":["Custom Keyword Hit"]}')
        return
      }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '400 upstream rejected: my-gateway-blocked', code: 'INVALID_REQUEST' } } }
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ sessionId: 'custom-1' })))
    await waitFor(() => harness.editor.calls === 1, 'custom keyword discovery')
    assert.equal(seen.length, 2)
    assert.deepEqual(config.discoveredWords, ['Custom Keyword Hit'])
  }

  // Control: without the custom keyword the same error is not a refusal.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        yield* textChunks('{"keywords":["Should Not Appear"]}')
        return
      }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: '400 upstream rejected: my-gateway-blocked', code: 'INVALID_REQUEST' } } }
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ sessionId: 'custom-2' })))
    await delay(20)
    assert.equal(harness.editor.calls, 0)
    assert.equal(seen.length, 1)
    assert.deepEqual(config.discoveredWords, [])
  }

  // A custom keyword also matches a thrown error's code.
  {
    const config = makeConfig({ discoveryErrorKeywords: ['gateway_blocked'] })
    const { llm, register, seen } = createLlm()
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        yield* textChunks('{"keywords":["Code Keyword Hit"]}')
        return
      }
      throw Object.assign(new Error('request failed'), { code: 'GATEWAY_BLOCKED' })
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await assert.rejects(() => collect(llm.stream(triggerOptions({ sessionId: 'custom-3' }))), /request failed/)
    await waitFor(() => harness.editor.calls === 1, 'code keyword discovery')
    assert.equal(seen.length, 2)
    assert.deepEqual(config.discoveredWords, ['Code Keyword Hit'])
  }
})

test('identical refusals are reviewed once; new or different refusals are reviewed again', async (t) => {
  const config = makeConfig()
  const { llm, register, seen } = createLlm()
  let reviewCount = 0
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      reviewCount += 1
      const prompt = options.messages[0].content[0].text
      yield* textChunks(prompt.includes('Bob Jones') ? '{"keywords":["Bob Jones"]}' : '{"keywords":["Alice Smith","42 Main Street"]}')
      return
    }
    yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  const first = triggerOptions()
  await collect(llm.stream(first))
  await waitFor(() => reviewCount === 1, 'first review')
  await waitFor(() => harness.editor.calls === 1, 'first write')

  await collect(llm.stream(first))
  await delay(20)
  assert.equal(reviewCount, 1)
  assert.equal(seen.length, 3)
  assert.equal(harness.editor.calls, 1)

  // Switching the extraction model starts a new review scope for the same refusal.
  config.discoveryModel = 'grok-4.7-alt'
  await collect(llm.stream(first))
  await waitFor(() => reviewCount === 2, 'review with a new extraction model')
  await waitFor(() => harness.editor.calls === 2, 'write after the new-model review')
  assert.equal(seen.length, 5)
  assert.equal(seen[4].options.model, 'grok-4.7-alt')
  assert.deepEqual(config.discoveredWords, ['Alice Smith', '42 Main Street'])

  await collect(llm.stream(triggerOptions({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Another request with SECRET and Bob Jones.' }] }],
  })))
  await waitFor(() => reviewCount === 3, 'second review')
  await waitFor(() => harness.editor.calls === 3, 'second write')
  assert.deepEqual(config.discoveredWords, ['Alice Smith', '42 Main Street', 'Bob Jones'])
})

test('the extraction model defaults to the first xAI model for non-xAI requests and uses a custom xAI route', async (t) => {
  // Triggering request is on another provider; discovery goes to the xAI route.
  {
    const config = makeConfig({ enabled: false })
    const { llm, register, seen } = createLlm({ xaiModels: ['grok-4.5', 'grok-4.7'] })
    register('p', async function* () { yield* refusalChunks() }, ['deepseek'])
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) yield* textChunks('{"keywords":["Cross Provider"]}')
      else yield* refusalChunks()
    }, ['grok-4.5', 'grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ provider: 'p', model: 'deepseek' })))
    await waitFor(() => harness.editor.calls === 1, 'cross-provider discovery')
    const review = seen.find(entry => isDiscoveryCall(entry.options))
    assert.ok(review)
    assert.equal(review.provider, 'xai')
    assert.equal(review.options.model, 'grok-4.5')
    assert.equal(review.options.sessionId, undefined)
    assert.deepEqual(config.discoveredWords, ['Cross Provider'])
  }

  // Custom route whose display name identifies xAI/Grok.
  {
    const config = makeConfig({ enabled: false })
    const { llm, register, seen } = createLlm()
    register('grok-gateway', async function* (options) {
      if (isDiscoveryCall(options)) yield* textChunks('{"keywords":["Gateway Keyword"]}')
      else yield* refusalChunks()
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ provider: 'grok-gateway', model: 'grok-4.7' })))
    await waitFor(() => harness.editor.calls === 1, 'gateway discovery')
    const review = seen.find(entry => isDiscoveryCall(entry.options))
    assert.ok(review)
    assert.equal(review.provider, 'grok-gateway')
    assert.equal(review.options.model, 'grok-4.7')
    assert.deepEqual(config.discoveredWords, ['Gateway Keyword'])
  }
})

test('auto-discovery uses the configured provider and model without xAI', async (t) => {
  const config = makeConfig({
    enabled: false,
    discoveryProvider: 'scnet',
    discoveryModel: 'deepseek-v4-extract',
  })
  const { llm, register, seen } = createLlm()
  register('p', async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: DATA_INSPECTION_ERROR, code: 'INVALID_REQUEST' } } }
  }, ['m'])
  let prompt = ''
  register('scnet', async function* (options) {
    if (isDiscoveryCall(options)) {
      prompt = options.messages[0].content[0].text
      yield* textChunks('{"keywords":["Alice Smith"]}')
      return
    }
    throw new Error('the extraction provider should only receive the review call in this test')
  }, ['some-model', 'deepseek-v4-extract'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  await collect(llm.stream(triggerOptions({ provider: 'p', model: 'm', sessionId: 's-configured' })))
  await waitFor(() => harness.editor.calls === 1, 'configured-provider discovery')
  assert.equal(seen.length, 2)
  assert.equal(seen[0].provider, 'p')
  assert.equal(isDiscoveryCall(seen[1].options), true)
  assert.equal(seen[1].provider, 'scnet')
  assert.equal(seen[1].options.provider, 'scnet')
  assert.equal(seen[1].options.model, 'deepseek-v4-extract')
  assert.ok(prompt.includes('Alice Smith lives at 42 Main Street.'))
  assert.equal(prompt.includes('SECRET'), false)
  assert.deepEqual(config.discoveredWords, ['Alice Smith'])
  assert.deepEqual(config.sensitiveWords, ['SECRET', 'placeholder', 'Alice Smith'])
})

test('a configured provider without a model reuses the trigger model or picks a grok model first', async (t) => {
  // Trigger on another provider: the first grok model of the configured provider is used.
  {
    const config = makeConfig({ enabled: false, discoveryProvider: 'scnet', discoveryModel: '' })
    const { llm, register, seen } = createLlm()
    register('p', async function* () { yield* refusalChunks() }, ['m'])
    register('scnet', async function* (options) {
      if (isDiscoveryCall(options)) {
        yield* textChunks('{"keywords":["Scnet Keyword"]}')
        return
      }
      throw new Error('the extraction provider should only receive the review call in this test')
    }, ['other-model', 'grok-mini'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ provider: 'p', model: 'm', sessionId: 's-model-1' })))
    await waitFor(() => harness.editor.calls === 1, 'review via first grok model')
    const review = seen.find(entry => isDiscoveryCall(entry.options))
    assert.ok(review)
    assert.equal(review.provider, 'scnet')
    assert.equal(review.options.model, 'grok-mini')
    assert.deepEqual(config.discoveredWords, ['Scnet Keyword'])
  }

  // Trigger on the configured provider itself: its model is reused.
  {
    const config = makeConfig({ enabled: false, discoveryProvider: 'scnet', discoveryModel: '' })
    const { llm, register, seen } = createLlm()
    register('scnet', async function* (options) {
      if (isDiscoveryCall(options)) {
        yield* textChunks('{"keywords":["Same Provider Keyword"]}')
        return
      }
      yield* refusalChunks()
    }, ['other-model', 'grok-mini'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions({ provider: 'scnet', model: 'other-model', sessionId: 's-model-2' })))
    await waitFor(() => harness.editor.calls === 1, 'review via trigger model')
    const review = seen.find(entry => isDiscoveryCall(entry.options))
    assert.ok(review)
    assert.equal(review.provider, 'scnet')
    assert.equal(review.options.model, 'other-model')
    assert.deepEqual(config.discoveredWords, ['Same Provider Keyword'])
  }
})

test('an unknown configured provider disables discovery without falling back to xAI', async (t) => {
  const config = makeConfig({ discoveryProvider: 'missing-provider' })
  const { llm, register, seen } = createLlm()
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) yield* textChunks('{"keywords":["Should Not Appear"]}')
    else yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())
  await collect(llm.stream(triggerOptions()))
  await delay(20)
  assert.equal(harness.editor.calls, 0)
  assert.equal(seen.length, 1)
  assert.deepEqual(config.discoveredWords, [])
})

test('failed extraction reviews do not change configuration and retry only on transient failures', async (t) => {
  // Transient failure: the same refusal may be reviewed again.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    let reviewCount = 0
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        reviewCount += 1
        if (reviewCount === 1) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'rate limit exceeded', code: 'RATE_LIMIT' } } }
        } else {
          yield* textChunks('{"keywords":["Alice Smith"]}')
        }
        return
      }
      yield* refusalChunks()
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    const request = triggerOptions()
    await collect(llm.stream(request))
    await waitFor(() => reviewCount === 1, 'first failed review')
    await waitFor(() => harness.warnings.length === 1, 'warning')
    assert.match(harness.warnings[0], /rate limit exceeded/)
    assert.equal(harness.editor.calls, 0)
    assert.deepEqual(config.discoveredWords, [])

    await collect(llm.stream(request))
    await waitFor(() => harness.editor.calls === 1, 'retry write')
    assert.equal(reviewCount, 2)
    assert.deepEqual(config.discoveredWords, ['Alice Smith'])
  }

  // The review prompt itself is refused: do not retry the same request.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    let reviewCount = 0
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        reviewCount += 1
        yield* refusalChunks('Response incomplete: content_filter')
        return
      }
      yield* refusalChunks()
    }, ['grok-4.7'])
    const harness = start(config, llm)
    t.after(() => harness.dispose())
    const request = triggerOptions()
    await collect(llm.stream(request))
    await waitFor(() => reviewCount === 1, 'refused review')
    await waitFor(() => harness.warnings.length === 1, 'warning')
    assert.match(harness.warnings[0], /content_filter/)
    assert.equal(harness.editor.calls, 0)
    await collect(llm.stream(request))
    await delay(20)
    assert.equal(reviewCount, 1)
    assert.equal(seen.length, 3)
  }
})

test('unparseable or empty keyword responses do not edit configuration or repeat the review', async (t) => {
  const config = makeConfig()
  const { llm, register, seen } = createLlm()
  let mode = 'bad-json'
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      if (mode === 'bad-json') yield* textChunks('I cannot provide JSON for that.')
      else if (mode === 'empty') yield* textChunks('{"keywords":[]}')
      else yield* textChunks('{"keywords":["New Word"]}')
      return
    }
    yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())

  const request = triggerOptions()
  await collect(llm.stream(request))
  await waitFor(() => harness.warnings.length === 1, 'parse warning')
  assert.match(harness.warnings[0], /valid JSON/)
  assert.equal(harness.editor.calls, 0)
  await collect(llm.stream(request))
  await delay(20)
  assert.equal(seen.length, 3, 'the malformed response is not reviewed again for the same request')

  mode = 'empty'
  await collect(llm.stream(triggerOptions({ sessionId: 's2' })))
  await delay(20)
  assert.equal(harness.editor.calls, 0)
  assert.deepEqual(config.discoveredWords, [])
  assert.equal(seen.length, 5)

  mode = 'ok'
  await collect(llm.stream(triggerOptions({ sessionId: 's3' })))
  await waitFor(() => harness.editor.calls === 1, 'successful write')
  assert.deepEqual(config.discoveredWords, ['New Word'])
})

test('configuration writes merge against the latest raw config and survive a missing editor', async (t) => {
  // A concurrent change lands before the editor invokes our change callback.
  {
    const config = makeConfig()
    const { llm, register } = createLlm()
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) yield* textChunks('{"keywords":["Alice Smith","42 Main Street"]}')
      else yield* refusalChunks()
    }, ['grok-4.7'])
    const harness = start(config, llm, {
      editorHooks: {
        beforeChange(target) {
          target.sensitiveWords.push('Added By User')
          target.discoveredWords.push('Already Discovered')
        },
      },
    })
    t.after(() => harness.dispose())
    await collect(llm.stream(triggerOptions()))
    await waitFor(() => harness.editor.calls === 1, 'write')
    assert.deepEqual(config.sensitiveWords, ['SECRET', 'placeholder', 'Added By User', 'Alice Smith', '42 Main Street'])
    assert.deepEqual(config.discoveredWords, ['Already Discovered', 'Alice Smith', '42 Main Street'])
  }

  // Missing config editor: configuration unchanged, warning logged, retry allowed.
  {
    const config = makeConfig()
    const { llm, register, seen } = createLlm()
    let reviewCount = 0
    register('xai', async function* (options) {
      if (isDiscoveryCall(options)) {
        reviewCount += 1
        yield* textChunks('{"keywords":["Alice Smith"]}')
        return
      }
      yield* refusalChunks()
    }, ['grok-4.7'])
    const warnings = []
    const { ctx, dispose } = createContext({ llm, editor: undefined, warnings })
    t.after(() => dispose())
    apply(ctx, config)
    const request = triggerOptions()
    await collect(llm.stream(request))
    await waitFor(() => reviewCount === 1, 'first attempt')
    await waitFor(() => warnings.length === 1, 'warning')
    assert.match(warnings[0], /configuration editor is unavailable/)
    assert.deepEqual(config.discoveredWords, [])
    await collect(llm.stream(request))
    await waitFor(() => reviewCount === 2, 'retry after persistence failure')
    assert.equal(seen.length, 4)
  }
})

test('a request without an explicit session id is still redacted and reviewed', async (t) => {
  const config = makeConfig()
  const { llm, register, seen } = createLlm()
  let prompt = ''
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) {
      prompt = options.messages[0].content[0].text
      yield* textChunks('{"keywords":["Alice Smith"]}')
      return
    }
    yield* refusalChunks()
  }, ['grok-4.7'])
  const harness = start(config, llm)
  t.after(() => harness.dispose())
  const request = triggerOptions()
  delete request.sessionId
  await collect(llm.stream(request))
  await waitFor(() => harness.editor.calls === 1, 'write')
  assert.equal(prompt.includes('SECRET'), false)
  assert.match(prompt, /[\uE000-\uE03F]/)
  assert.deepEqual(config.discoveredWords, ['Alice Smith'])
})

test('config normalization accepts the discovery fields and validates them', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.discoveryEnabled, true)
  assert.equal(defaults.discoveryProvider, '')
  assert.equal(defaults.discoveryModel, '')
  assert.deepEqual(defaults.discoveryErrorKeywords, [])
  assert.equal(defaults.discoverySystemPrompt, '')
  assert.deepEqual(defaults.discoveredWords, [])
  const configured = normalizeConfig({
    discoveryEnabled: false,
    discoveryProvider: '  scnet  ',
    discoveryModel: '  deepseek-v4-extract  ',
    discoveryErrorKeywords: [' data_inspection_failed ', 'my-block', 'my-block', '  '],
    discoverySystemPrompt: '  Custom system prompt  ',
    discoveredWords: ['Alice', 'Alice', 'Bob'],
  })
  assert.equal(configured.discoveryEnabled, false)
  assert.equal(configured.discoveryProvider, 'scnet')
  assert.equal(configured.discoveryModel, 'deepseek-v4-extract')
  assert.deepEqual(configured.discoveryErrorKeywords, ['data_inspection_failed', 'my-block'])
  assert.equal(configured.discoverySystemPrompt, 'Custom system prompt')
  assert.deepEqual(configured.discoveredWords, ['Alice', 'Bob'])
  assert.throws(() => normalizeConfig({ discoveryEnabled: 'yes' }), /discoveryEnabled must be a boolean/)
  assert.throws(() => normalizeConfig({ discoveryProvider: 1 }), /discoveryProvider must be a string/)
  assert.throws(() => normalizeConfig({ discoveryModel: [] }), /discoveryModel must be a string/)
  assert.throws(() => normalizeConfig({ discoveryErrorKeywords: {} }), /discoveryErrorKeywords must be an array of strings/)
  assert.throws(() => normalizeConfig({ discoveryErrorKeywords: [''] }), /discoveryErrorKeywords must contain non-empty strings/)
  assert.throws(() => normalizeConfig({ discoveryErrorKeywords: [1] }), /discoveryErrorKeywords must contain non-empty strings/)
  assert.throws(() => normalizeConfig({ discoverySystemPrompt: 1 }), /discoverySystemPrompt must be a string/)
  assert.throws(() => normalizeConfig({ discoveredWords: [''] }), /discoveredWords must contain non-empty strings/)
  assert.throws(() => normalizeConfig({ discoveredWords: [1] }), /discoveredWords must contain non-empty strings/)
  assert.throws(() => normalizeConfig({ discoveredWords: {} }), /discoveredWords must be an array of strings/)
})

test('RefusalDiscovery reports pending jobs and disposes cleanly', async (t) => {
  const config = makeConfig()
  const { llm, register } = createLlm()
  register('xai', async function* (options) {
    if (isDiscoveryCall(options)) yield* textChunks('{"keywords":["Direct Word"]}')
    else yield* refusalChunks()
  }, ['grok-4.7'])
  const editor = makeEditor(config)
  const warnings = []
  const { ctx, dispose } = createContext({ llm, editor, warnings })
  t.after(() => dispose())
  apply(ctx, config)
  // apply installs the proxy; the discovery object created inside is not
  // reachable here, so exercise the exported class directly with the proxied
  // harness context as well.
  const direct = new RefusalDiscovery({
    ctx,
    getConfig: () => normalizeConfig(config),
    getEngine: () => {
      throw new Error('not used by this test')
    },
  })
  assert.equal(direct.canObserve(), true)
  direct.dispose()
  assert.equal(direct.canObserve(), false)
  direct.handleRefusal(triggerOptions(), 's1', 'Response incomplete: content_filter')
  await direct.pending()
  assert.equal(editor.calls, 0)
  assert.ok(direct instanceof RefusalDiscovery)
  assert.ok(DiscoveryCallError.prototype instanceof Error)
})
