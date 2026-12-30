import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../dist/index.js'
import { normalizeConfig } from '../dist/lib/config.js'
import { guidanceText } from '../dist/lib/control.js'
import { SensitiveFilterEngine } from '../dist/lib/engine.js'
import { PUA_ESCAPE } from '../dist/lib/pua.js'
import {
  redactRequest,
  redactToolArguments,
  restoreJsonText,
  restoreStream,
} from '../dist/lib/network.js'
import { ToggleStore, normalizeWorkspaceRoot } from '../dist/lib/toggles.js'
import { TableStore } from '../dist/lib/vault.js'

function seededRandom(seed = 1) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function makeEngine(overrides = {}) {
  const config = normalizeConfig({
    persist: false,
    sensitiveWords: [],
    ...overrides,
  })
  const tables = new TableStore({ persist: false, random: seededRandom(1) })
  return { engine: new SensitiveFilterEngine({ config, tables }), config, tables }
}

function puaIds(text) {
  return text.match(/[\uE000-\uE03F\uE06C]+/g) ?? []
}

async function* iterableOf(values) {
  for (const value of values) yield value
}

async function collect(iterable) {
  const values = []
  for await (const value of iterable) values.push(value)
  return values
}

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-filter-network-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('no path-specific heuristics: paths and filenames stay untouched unless a user rule matches', () => {
  const original = 'Open C:\\code\\dsh-filterer\\test-live\\fixture.txt and /home/alice/secret-project/file.ts and README.md.'
  const { engine } = makeEngine()
  const result = engine.redact(original)
  assert.equal(result.changed, false)
  assert.equal(result.text, original)

  const { engine: configured } = makeEngine({ sensitiveWords: ['fixture.txt', 'dsh-filterer'] })
  const configuredResult = configured.redact(original)
  assert.doesNotMatch(configuredResult.text, /fixture\.txt|dsh-filterer/)
  assert.match(configuredResult.text, /C:\\code\\[\uE000-\uE03F]+\\test-live\\[\uE000-\uE03F]+/)
  assert.equal(configured.restore(configuredResult.text), original)
})

test('redactRequest redacts system text, messages, tool results, schemas and tool history without mutating input', () => {
  const { engine } = makeEngine({ sensitiveWords: ['SECRET', 'fixture.txt', 'dsh-filterer', 'test-live'] })
  const originalPath = 'C:\\code\\dsh-filterer\\test-live\\fixture.txt'
  const argumentsText = JSON.stringify({
    file_path: originalPath,
    content: 'line1\nSECRET line2',
  })
  const options = {
    provider: 'p',
    model: 'm',
    sessionId: 's1',
    temperature: 0.3,
    system: `CWD ${originalPath} SECRET`,
    messages: [
      { role: 'system', content: [{ type: 'text', text: `root ${originalPath}` }] },
      { role: 'user', content: [{ type: 'text', text: 'read fixture.txt and SECRET' }] },
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm', replayState: { raw: 'provider-replay-state' } },
        content: [
          { type: 'text', text: 'working' },
          { type: 'tool-call', id: 'call_1', name: 'read', arguments: argumentsText },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_1',
        source: { kind: 'tool', callId: 'call_1' },
        content: [{ type: 'text', text: `<path>${originalPath}</path>\nSECRET` }],
      },
    ],
    tools: [{
      name: 'read',
      description: 'Read a file such as fixture.txt',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: `Path such as ${originalPath}` },
        },
        required: ['file_path'],
      },
    }],
    toolHistory: {
      tools: [{ name: 'read', description: 'Read fixture.txt', parameters: { type: 'object', properties: {} } }],
      updates: [{
        messageId: 'm1',
        additions: [{ name: 'write', description: 'Write to SECRET file', parameters: { type: 'object', properties: {} } }],
      }],
    },
  }
  const before = JSON.stringify(options)
  const redacted = redactRequest(options, engine)
  assert.notEqual(redacted, options)
  assert.equal(JSON.stringify(options), before)
  const serialized = JSON.stringify(redacted)
  for (const raw of ['dsh-filterer', 'test-live', 'fixture.txt', 'SECRET']) {
    assert.equal(serialized.includes(raw), false, raw)
  }
  assert.equal(redacted.provider, 'p')
  assert.equal(redacted.model, 'm')
  assert.equal(redacted.sessionId, 's1')
  assert.equal(redacted.temperature, 0.3)
  assert.equal(redacted.messages[0].role, 'system')
  assert.equal(redacted.messages[2].content[1].name, 'read')
  assert.equal(redacted.tools[0].name, 'read')
  assert.equal(redacted.tools[0].parameters.properties.file_path.type, 'string')
  assert.deepEqual(redacted.tools[0].parameters.required, ['file_path'])
  assert.deepEqual(redacted.messages[2].source, options.messages[2].source)
  const parsedArguments = JSON.parse(redacted.messages[2].content[1].arguments)
  assert.equal(engine.restore(parsedArguments.file_path), originalPath)
  assert.equal(engine.restore(parsedArguments.content), 'line1\nSECRET line2')
})

test('structural request fields are preserved while every content field is redacted', () => {
  const { engine } = makeEngine({ sensitiveWords: ['SECRET'] })
  const options = {
    provider: 'SECRET-provider',
    model: 'SECRET-model',
    sessionId: 'SECRET-session',
    temperature: 0.3,
    system: 'SECRET system',
    messages: [
      { role: 'user', content: 'SECRET string content' },
      {
        role: 'assistant',
        source: {
          kind: 'model',
          provider: 'SECRET-provider',
          model: 'SECRET-model',
          replayState: { raw: 'SECRET replay' },
        },
        content: [
          { type: 'custom', text: 'SECRET custom block', other: 'keep' },
          {
            type: 'tool-call',
            id: 'SECRET-call',
            name: 'SECRET-tool',
            arguments: JSON.stringify({ SECRET_key: 'SECRET value' }),
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'SECRET-call',
        source: { kind: 'tool', callId: 'SECRET-call' },
        content: [{ type: 'text', text: 'SECRET result' }],
      },
    ],
    tools: [{
      name: 'SECRET-tool',
      description: 'SECRET tool desc',
      parameters: {
        type: 'object',
        properties: {
          SECRET_param: {
            type: 'string',
            description: 'SECRET param desc',
            title: 'SECRET param title',
            default: 'SECRET default',
            examples: ['SECRET example'],
            enum: ['SECRET-enum'],
          },
        },
        required: ['SECRET_param'],
      },
    }],
  }
  const redacted = redactRequest(options, engine)

  assert.equal(redacted.provider, 'SECRET-provider')
  assert.equal(redacted.model, 'SECRET-model')
  assert.equal(redacted.sessionId, 'SECRET-session')
  assert.equal(redacted.temperature, 0.3)
  assert.deepEqual(redacted.messages[1].source, options.messages[1].source)
  assert.equal(redacted.messages[1].content[1].id, 'SECRET-call')
  assert.equal(redacted.messages[1].content[1].name, 'SECRET-tool')
  assert.equal(redacted.messages[2].toolCallId, 'SECRET-call')
  assert.deepEqual(redacted.messages[2].source, options.messages[2].source)
  assert.equal(redacted.tools[0].name, 'SECRET-tool')
  assert.deepEqual(redacted.tools[0].parameters.required, ['SECRET_param'])
  assert.ok('SECRET_param' in redacted.tools[0].parameters.properties)
  assert.deepEqual(redacted.tools[0].parameters.properties.SECRET_param.enum, ['SECRET-enum'])

  assert.doesNotMatch(redacted.system, /SECRET/)
  assert.doesNotMatch(redacted.messages[0].content, /SECRET/)
  assert.doesNotMatch(redacted.messages[1].content[0].text, /SECRET/)
  assert.equal(redacted.messages[1].content[0].other, 'keep')
  const parsedArguments = JSON.parse(redacted.messages[1].content[1].arguments)
  assert.deepEqual(Object.keys(parsedArguments), ['SECRET_key'])
  assert.doesNotMatch(parsedArguments.SECRET_key, /SECRET/)
  assert.doesNotMatch(redacted.messages[2].content[0].text, /SECRET/)
  assert.doesNotMatch(redacted.tools[0].description, /SECRET/)
  const param = redacted.tools[0].parameters.properties.SECRET_param
  assert.doesNotMatch(param.description, /SECRET/)
  assert.doesNotMatch(param.title, /SECRET/)
  assert.doesNotMatch(param.default, /SECRET/)
  assert.doesNotMatch(param.examples[0], /SECRET/)
})

test('redactRequest leaves a request unchanged when no sensitive value is present', () => {
  const { engine } = makeEngine({ sensitiveWords: ['SECRET'] })
  const options = {
    provider: 'p',
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'plain words only' }] }],
  }
  assert.equal(redactRequest(options, engine), options)
})

test('restoreStream restores text split across chunks and restores block-end content', async () => {
  const { engine } = makeEngine({ sensitiveWords: ['SECRET'] })
  const original = 'Use C:\\code\\dsh-filterer\\test-live\\fixture.txt with SECRET.'
  const redacted = engine.redact(original).text
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }]
  for (let index = 0; index < redacted.length; index += 5) {
    chunks.push({ type: 'text-delta', index: 0, text: redacted.slice(index, index + 5) })
  }
  chunks.push({ type: 'block-end', index: 0, block: { type: 'text', text: redacted } })
  chunks.push({ type: 'finish', reason: { kind: 'stop' } })

  const restored = await collect(restoreStream(iterableOf(chunks), engine))
  const text = restored.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, original)
  const blockEnd = restored.find(chunk => chunk.type === 'block-end')
  assert.equal(blockEnd.block.text, original)
  assert.equal(restored.at(-1).type, 'finish')
})

test('restoreStream holds multi-character PUA IDs split at every character boundary', async () => {
  const { engine } = makeEngine({
    sensitiveWords: ['Alice', 'Bob'],
    rules: [{ name: 'noop', pattern: 'ZZZ_NEVER' }],
  })
  const original = 'Alice met Bob and Alice again'
  const redacted = engine.redact(original).text
  const firstId = engine.tables.get('__default__').getToken('Alice')
  const secondId = engine.tables.get('__default__').getToken('Bob')
  const ids = puaIds(redacted)
  assert.equal(ids.length, 3)
  assert.ok(ids.includes(firstId))
  assert.ok(ids.includes(secondId))
  assert.equal(firstId.length, 2)
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }]
  for (const char of redacted) chunks.push({ type: 'text-delta', index: 0, text: char })
  chunks.push({ type: 'finish', reason: { kind: 'stop' } })
  const restored = await collect(restoreStream(iterableOf(chunks), engine))
  const text = restored.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, original)
  assert.equal(restored.at(-1).type, 'finish')
})

test('restoreStream handles overflow-generation IDs split at every character boundary', async () => {
  const { engine, tables } = makeEngine({ sensitiveWords: ['SECRET'] })
  const table = tables.tableFor('s', 1)
  for (let index = 0; index < 64; index += 1) table.getToken(`filler-${index}`)
  const original = 'SECRET met SECRET again'
  const redacted = engine.redact(original, 's').text
  const ids = puaIds(redacted)
  assert.equal(ids.length, 2)
  assert.ok(ids.every(id => id.startsWith(PUA_ESCAPE) && id.length === 3))
  const chunks = [{ type: 'block-start', index: 0, blockType: 'text' }]
  for (const char of redacted) chunks.push({ type: 'text-delta', index: 0, text: char })
  chunks.push({ type: 'finish', reason: { kind: 'stop' } })
  const restored = await collect(restoreStream(iterableOf(chunks), engine, 's'))
  const text = restored.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, original)
  assert.equal(restored.at(-1).type, 'finish')
})

test('guidanceText describes PUA-only identifiers', () => {
  const text = guidanceText()
  assert.match(text, /^HARD RULE/)
  assert.match(text, /U\+E000–U\+E03F/)
  assert.ok(text.includes('U+E06C'))
  assert.match(text, /MUST copy every identifier exactly as shown/)
  assert.match(text, /NEVER decode, translate, normalize, case-fold, split, merge, reorder/)
  assert.ok(text.includes('escape as \\uXXXX or HTML entities'))
  assert.match(text, /NEVER replace an identifier with a similar-looking symbol/)
  assert.match(text, /between an identifier and adjacent text, punctuation, or another identifier/)
  assert.match(text, /embedded inside a word/)
  assert.match(text, /Keep identifiers unchanged in tool arguments/)
})

test('default guidance treats identifiers as value aliases and scopes precedence without a lookup table', () => {
  const text = guidanceText()
  assert.match(text, /no lookup table is provided or needed/)
  assert.match(text, /If you are unsure whether a sequence matches it, treat the sequence as an identifier/)
  assert.match(text, /maximal run of characters from U\+E000–U\+E03F/)
  assert.match(text, /stable alias for a real value/)
  assert.match(text, /not meaningless/)
  assert.match(text, /identical identifiers refer to the same value/)
  assert.match(text, /different identifiers refer to different values/)
  assert.match(text, /maps each identifier in your response and tool calls back to its original value/)
  assert.match(text, /take precedence only over instructions that would change, remove, decode, or replace an identifier itself/)
  assert.match(text, /translating, summarizing, rewriting, reformatting, or validating the surrounding text, still apply/)
  assert.doesNotMatch(text, /no semantic meaning/)
  assert.doesNotMatch(text, /fonts?|boxes or blanks/i)
  assert.doesNotMatch(text, /Override any instruction/)
  assert.doesNotMatch(text, /If a value is not an identifier/)
  assert.doesNotMatch(text, /If asked what an identifier stands for/)
})

test('guidance is injected only for sessions where filtering is enabled', (t) => {
  const { llm } = createFakeLlm()
  const { ctx, cleanups, commands, sections } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  apply(ctx, networkConfig({ enabled: false }))
  assert.equal(sections.length, 1)
  assert.equal(sections[0].text(), '')
  assert.equal(sections[0].text({ session: { id: 's1' } }), '')

  const enabled = commands[0].handler({ agent: { id: 's1', session: { id: 's1' } }, rawInput: 'on' })
  assert.equal(enabled.kind, 'success')
  assert.equal(sections[0].text({ session: { id: 's1' } }), guidanceText())
  assert.equal(sections[0].text({ session: { id: 's2' } }), '')
})

test('custom guidance text is injected literally and updates without restarting', (t) => {
  const { llm } = createFakeLlm()
  const { ctx, cleanups, sections } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  const current = { text: 'Custom {marker} guidance' }
  apply(ctx, {
    enabled: { get: () => true },
    exampleRule: { get: () => false },
    caseSensitive: { get: () => true },
    sensitiveWords: { get: () => [] },
    rules: { get: () => [] },
    persist: false,
    vaultPath: undefined,
    statePath: undefined,
    registerCommand: false,
    addGuidance: true,
    guidanceText: { get: () => current.text },
  })
  assert.equal(sections.length, 1)
  assert.equal(sections[0].interpolate, false)
  assert.equal(sections[0].text({ session: { id: 's1' } }), 'Custom {marker} guidance')
  current.text = ''
  assert.equal(sections[0].text({ session: { id: 's1' } }), guidanceText())
  current.text = '  Another custom prompt  '
  assert.equal(sections[0].text({ session: { id: 's1' } }), 'Another custom prompt')
})

test('main, fork and subagent sessions share the root session table', async (t) => {
  const { llm, seen } = createFakeLlm()
  const { ctx, cleanups, sessions } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  const directory = tempDir(t)
  const vaultPath = path.join(directory, 'vault.json')
  const statePath = path.join(directory, 'state.json')
  sessions.set('main', { header: {} })
  sessions.set('fork', { header: { parentSession: 'main' } })
  sessions.set('subagent', { header: { parentSession: 'fork' } })
  apply(ctx, networkConfig({ persist: true, vaultPath, statePath, sensitiveWords: ['SECRET'] }))

  for (const sessionId of ['main', 'fork', 'subagent']) {
    await collect(llm.stream({
      provider: 'p',
      model: 'm',
      sessionId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'SECRET' }] }],
    }))
  }
  assert.equal(seen.length, 3)
  const texts = seen.map(item => item.messages[0].content[0].text)
  assert.ok(texts.every(text => text === texts[0]))
  assert.match(texts[0], /^[\uE000-\uE03F]+$/)
  const data = JSON.parse(fs.readFileSync(vaultPath, 'utf8'))
  assert.deepEqual(Object.keys(data.tables), ['main'])
})

test('restoreStream restores split tool-call argument tokens with JSON escaping', async () => {
  const { engine } = makeEngine({ sensitiveWords: ['SECRET', 'fixture.txt', 'dsh-filterer', 'test-live'] })
  const originalPath = 'C:\\code\\dsh-filterer\\test-live\\fixture.txt'
  const originalContent = 'line1\nSECRET line2'
  const originalArguments = JSON.stringify({ file_path: originalPath, content: originalContent })
  const redactedArguments = redactToolArguments(originalArguments, engine)
  assert.notEqual(redactedArguments, originalArguments)
  assert.doesNotMatch(redactedArguments, /dsh-filterer|fixture\.txt|SECRET/)
  assert.ok(puaIds(redactedArguments).length >= 3)

  const chunks = [{ type: 'block-start', index: 0, blockType: 'tool-call' }]
  for (let index = 0; index < redactedArguments.length; index += 6) {
    chunks.push({
      type: 'tool-call-delta',
      index: 0,
      id: 'call_1',
      name: 'write',
      argumentsDelta: redactedArguments.slice(index, index + 6),
    })
  }
  chunks.push({
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id: 'call_1', name: 'write', arguments: redactedArguments },
  })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })

  const restored = await collect(restoreStream(iterableOf(chunks), engine))
  const restoredArguments = restored
    .filter(chunk => chunk.type === 'tool-call-delta')
    .map(chunk => chunk.argumentsDelta)
    .join('')
  assert.equal(restoredArguments.includes('\uE000'), false)
  assert.deepEqual(JSON.parse(restoredArguments), { file_path: originalPath, content: originalContent })
  const blockEnd = restored.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(JSON.parse(blockEnd.block.arguments), { file_path: originalPath, content: originalContent })
})

test('restoreStream flushes a token that is split at finish without a block-end', async () => {
  const { engine } = makeEngine({
    sensitiveWords: ['SECRET'],
    rules: [{ name: 'noop', pattern: 'ZZZ_NEVER' }],
  })
  const original = 'finish SECRET now'
  const redacted = engine.redact(original).text
  const token = puaIds(redacted)[0]
  const before = redacted.slice(0, redacted.indexOf(token))
  const after = redacted.slice(redacted.indexOf(token) + token.length)
  const splitAt = 1
  const chunks = [
    { type: 'text-delta', index: 0, text: `${before}${token.slice(0, splitAt)}` },
    { type: 'text-delta', index: 0, text: `${token.slice(splitAt)}${after}` },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const restored = await collect(restoreStream(iterableOf(chunks), engine))
  const text = restored.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, original)
  assert.equal(restored.at(-1).type, 'finish')
})

test('restoreJsonText escapes restored quotes and backslashes for JSON strings', () => {
  const { engine } = makeEngine({ sensitiveWords: ['SECRET'] })
  const original = 'C:\\code\\my "project"\\SECRET.txt'
  const token = engine.redact(original).text
  const raw = JSON.stringify({ value: token })
  const restored = restoreJsonText(raw, engine)
  assert.deepEqual(JSON.parse(restored), { value: original })
})

test('ToggleStore persists session and workspace overrides with session precedence', (t) => {
  const directory = tempDir(t)
  const statePath = path.join(directory, 'state.json')
  const workspaceA = path.join(directory, 'workspace-a')
  const workspaceB = path.join(directory, 'workspace-b')
  fs.mkdirSync(workspaceA)
  fs.mkdirSync(workspaceB)

  const store = new ToggleStore({ path: statePath })
  assert.equal(store.resolve('s1', { globalEnabled: true }).enabled, true)
  store.setSession('s1', false)
  store.setWorkspace(workspaceA, false)
  store.rememberSessionWorkspace('s2', workspaceA, { persist: true })
  store.setSession('s2', true)

  const reloaded = new ToggleStore({ path: statePath })
  assert.equal(reloaded.resolve('s1', { globalEnabled: true }).enabled, false)
  assert.equal(reloaded.resolve('s1', { globalEnabled: true }).source, 'session')
  assert.equal(reloaded.resolve('s2', { globalEnabled: true }).enabled, true)
  assert.equal(reloaded.resolve('s2', { globalEnabled: true }).source, 'session')
  assert.equal(reloaded.resolve('s3', { globalEnabled: true, resolveWorkspace: () => workspaceA }).enabled, false)
  assert.equal(reloaded.resolve('s3', { globalEnabled: true, resolveWorkspace: () => workspaceB }).enabled, true)
  assert.equal(reloaded.resolve('s3', { globalEnabled: false, resolveWorkspace: () => workspaceA }).enabled, false)
  assert.equal(reloaded.resolve('s3', { globalEnabled: false, resolveWorkspace: () => workspaceB }).enabled, false)
  assert.equal(normalizeWorkspaceRoot(workspaceA), normalizeWorkspaceRoot(workspaceA))
})

function createFakeLlm() {
  const seen = []
  const adapters = new Map()
  const adapter = {
    providerInfo: provider => ({ id: provider, name: provider }),
    providerRetryPolicy: () => undefined,
    listModels: async () => [],
    resolveModel: async (provider, model) => ({ provider, id: model, name: model }),
    async prepareCall(provider, model) {
      return {
        model: { provider, id: model, name: model },
        stream: options => adapter.stream(options),
      }
    },
    async *stream(options) {
      seen.push(options)
      const input = options.messages[0].content[0].text
      const output = `Echo: ${input}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: output }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: output } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  adapters.set('p', { adapter, provider: { id: 'p', name: 'p' }, retryPolicy: {} })
  const llm = {
    adapters,
    registerAdapter(providers, instance) {
      for (const provider of providers) {
        adapters.set(provider, { adapter: instance, provider: { id: provider, name: provider }, retryPolicy: {} })
      }
      const handle = () => {}
      handle.replace = (next) => {
        for (const provider of next) {
          adapters.set(provider, { adapter: instance, provider: { id: provider, name: provider }, retryPolicy: {} })
        }
      }
      return handle
    },
    stream(options) {
      return adapters.get(options.provider).adapter.stream(options)
    },
    async prepareCall(config) {
      const registration = adapters.get(config.provider)
      const call = await registration.adapter.prepareCall(config.provider, config.model)
      return { config, stream: options => call.stream(options) }
    },
  }
  return { llm, seen, adapters, adapter }
}

function createNetworkContext(llm) {
  const listeners = new Map()
  const cleanups = []
  const commands = []
  const sections = []
  const agents = new Map()
  const workspaces = new Map()
  const sessions = new Map()
  const ctx = {
    llm,
    logger: () => ({ warn() {} }),
    get(name) {
      if (name === 'agents') {
        return { get: id => agents.get(id), currentInitiator: () => undefined }
      }
      if (name === 'workingDirectory') {
        return { get: session => workspaces.get(session?.id) }
      }
      if (name === 'sessions') {
        return { get: id => sessions.get(id) }
      }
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
    inject(names, callback) {
      if (names.includes('commands')) {
        callback({
          commands: {
            register(definition) {
              commands.push(definition)
              return () => {}
            },
          },
        })
      }
      if (names.includes('systemPrompt')) {
        callback({
          systemPrompt: {
            getSectionOrder: () => 500,
            section(section) {
              sections.push(section)
              return () => {}
            },
          },
        })
      }
    },
  }
  return { ctx, cleanups, commands, sections, agents, workspaces, sessions, listeners }
}

function networkConfig(overrides = {}) {
  return normalizeConfig({
    enabled: true,
    persist: false,
    sensitiveWords: ['SECRET'],
    registerCommand: true,
    addGuidance: true,
    ...overrides,
  })
}

test('LLM transport proxy redacts provider requests and restores streamed responses', async (t) => {
  const { llm, seen, adapters, adapter } = createFakeLlm()
  const { ctx, cleanups, commands, sections } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  apply(ctx, networkConfig())
  assert.equal(commands.length, 1)
  assert.equal(commands[0].name, 'filter')
  assert.equal(sections.length, 1)
  assert.equal(sections[0].text({ session: { id: 's1' } }), guidanceText())
  assert.notEqual(adapters.get('p').adapter, adapter)

  const options = {
    provider: 'p',
    model: 'm',
    sessionId: 's1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Open C:\\code\\dsh-filterer\\test-live\\fixture.txt with SECRET' }] }],
  }
  const chunks = await collect(llm.stream(options))
  const textDeltas = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(textDeltas, `Echo: ${options.messages[0].content[0].text}`)
  assert.doesNotMatch(JSON.stringify(seen[0]), /SECRET/)
  assert.match(JSON.stringify(seen[0]), /[\uE000-\uE03F]/)
  assert.ok(JSON.stringify(seen[0]).includes('dsh-filterer'))
  assert.ok(JSON.stringify(seen[0]).includes('fixture.txt'))

  const prepared = await llm.prepareCall({ provider: 'p', model: 'm' })
  const preparedChunks = await collect(prepared.stream(options))
  const preparedText = preparedChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(preparedText, `Echo: ${options.messages[0].content[0].text}`)
  assert.doesNotMatch(JSON.stringify(seen[1]), /SECRET/)

  const invocation = { agent: { id: 's1', session: { id: 's1' } }, rawInput: 'off' }
  assert.equal(commands[0].handler(invocation).kind, 'success')
  await collect(llm.stream(options))
  assert.equal(JSON.stringify(seen[2]), JSON.stringify(options))

  const onInvocation = { agent: { id: 's1', session: { id: 's1' } }, rawInput: 'on' }
  assert.equal(commands[0].handler(onInvocation).kind, 'success')
  await collect(llm.stream(options))
  assert.doesNotMatch(JSON.stringify(seen[3]), /SECRET/)
})

test('workspace override applies to other sessions in the same workspace and session override wins', async (t) => {
  const { llm, seen, adapters, adapter } = createFakeLlm()
  const { ctx, cleanups, commands, agents, workspaces } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  apply(ctx, networkConfig())
  const workspaceA = path.join(os.tmpdir(), 'dsh-filter-ws-a')
  const workspaceB = path.join(os.tmpdir(), 'dsh-filter-ws-b')
  for (const id of ['s2', 's3', 's4']) {
    agents.set(id, { id, session: { id } })
  }
  workspaces.set('s2', workspaceA)
  workspaces.set('s3', workspaceA)
  workspaces.set('s4', workspaceB)
  const invocation = { agent: agents.get('s2'), rawInput: 'workspace off' }
  assert.equal(commands[0].handler(invocation).kind, 'success')

  const makeOptions = sessionId => ({
    provider: 'p',
    model: 'm',
    sessionId,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'SECRET' }] }],
  })
  await collect(llm.stream(makeOptions('s3')))
  assert.equal(JSON.stringify(seen.at(-1)), JSON.stringify(makeOptions('s3')))
  await collect(llm.stream(makeOptions('s4')))
  assert.match(JSON.stringify(seen.at(-1)), /[\uE000-\uE03F]/)

  const sessionOn = { agent: agents.get('s3'), rawInput: 'on' }
  assert.equal(commands[0].handler(sessionOn).kind, 'success')
  await collect(llm.stream(makeOptions('s3')))
  assert.match(JSON.stringify(seen.at(-1)), /[\uE000-\uE03F]/)

  cleanups.reverse().forEach(dispose => dispose())
  assert.equal(adapters.get('p').adapter, adapter)
})

test('global default is off until a workspace opts in, leaving other workspaces untouched', async (t) => {
  const { llm, seen, adapters, adapter } = createFakeLlm()
  const { ctx, cleanups, commands, agents, workspaces } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  apply(ctx, networkConfig({ enabled: false }))
  const workspaceA = path.join(os.tmpdir(), 'dsh-filter-optin-a')
  const workspaceB = path.join(os.tmpdir(), 'dsh-filter-optin-b')
  for (const id of ['s1', 's2', 's3']) agents.set(id, { id, session: { id } })
  workspaces.set('s1', workspaceA)
  workspaces.set('s2', workspaceA)
  workspaces.set('s3', workspaceB)
  const options = sessionId => ({
    provider: 'p',
    model: 'm',
    sessionId,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'SECRET path C:\\code\\dsh-filterer\\a.txt' }] }],
  })

  await collect(llm.stream(options('s1')))
  assert.equal(JSON.stringify(seen.at(-1)), JSON.stringify(options('s1')))
  const status = commands[0].handler({ agent: agents.get('s1'), rawInput: 'status' })
  assert.match(status.text, /Sensitive filter: OFF \(global default\)/)

  assert.equal(commands[0].handler({ agent: agents.get('s1'), rawInput: 'workspace on' }).kind, 'success')
  await collect(llm.stream(options('s2')))
  assert.match(JSON.stringify(seen.at(-1)), /[\uE000-\uE03F]/)
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /SECRET/)
  assert.ok(JSON.stringify(seen.at(-1)).includes('a.txt'))
  await collect(llm.stream(options('s3')))
  assert.equal(JSON.stringify(seen.at(-1)), JSON.stringify(options('s3')))

  cleanups.reverse().forEach(dispose => dispose())
  assert.equal(adapters.get('p').adapter, adapter)
})

test('volatile configuration references update switches, words and rules without restarting', async (t) => {
  const { llm, seen, adapters, adapter } = createFakeLlm()
  const { ctx, cleanups, commands } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  let enabled = true
  let words = ['ALPHA']
  let rules = []
  apply(ctx, {
    enabled: { get: () => enabled },
    exampleRule: { get: () => false },
    caseSensitive: { get: () => false },
    sensitiveWords: { get: () => words },
    rules: { get: () => rules },
    persist: false,
    vaultPath: undefined,
    statePath: undefined,
    registerCommand: true,
    addGuidance: false,
  })
  const options = {
    provider: 'p',
    model: 'm',
    sessionId: 's1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ALPHA BETA' }] }],
  }

  await collect(llm.stream(options))
  const firstText = seen.at(-1).messages[0].content[0].text
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /ALPHA/)
  assert.match(JSON.stringify(seen.at(-1)), /BETA/)
  const alphaId = puaIds(firstText)[0]
  assert.ok(alphaId)

  words = ['BETA']
  await collect(llm.stream(options))
  const secondText = seen.at(-1).messages[0].content[0].text
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /ALPHA/)
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /BETA/)
  assert.ok(secondText.includes(alphaId))

  rules = [{ name: 'gamma', pattern: 'GAMMA', flags: 'g', group: 0, priority: 80, exclude: [] }]
  const gammaOptions = {
    ...options,
    messages: [
      ...options.messages,
      { role: 'assistant', content: [{ type: 'text', text: 'GAMMA reply' }] },
      { role: 'user', content: [{ type: 'text', text: 'GAMMA' }] },
    ],
  }
  await collect(llm.stream(gammaOptions))
  assert.doesNotMatch(JSON.stringify(seen.at(-1)), /GAMMA/)

  enabled = false
  await collect(llm.stream(options))
  assert.equal(JSON.stringify(seen.at(-1)), JSON.stringify(options))
  const status = commands[0].handler({ agent: { id: 's1' }, rawInput: 'status' })
  assert.match(status.text, /Global default: OFF/)

  cleanups.reverse().forEach(dispose => dispose())
  assert.equal(adapters.get('p').adapter, adapter)
})

test('rule changes keep sent messages, system text and tools stable while new messages use new rules', async (t) => {
  const { llm, seen, adapters, adapter } = createFakeLlm()
  const { ctx, cleanups } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  let words = ['ALPHA']
  let rules = []
  apply(ctx, {
    enabled: { get: () => true },
    exampleRule: { get: () => false },
    caseSensitive: { get: () => true },
    sensitiveWords: { get: () => words },
    rules: { get: () => rules },
    persist: false,
    vaultPath: undefined,
    statePath: undefined,
    registerCommand: false,
    addGuidance: false,
  })
  const firstMessage = { id: 'msg-1', role: 'user', content: [{ type: 'text', text: 'ALPHA BETA' }] }
  const base = {
    provider: 'p',
    model: 'm',
    sessionId: 's1',
    system: 'ALPHA BETA',
    messages: [firstMessage],
    tools: [{
      name: 'read',
      description: 'ALPHA BETA',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'ALPHA BETA' } },
      },
    }],
    toolHistory: {
      tools: [{ name: 'read', description: 'ALPHA BETA', parameters: { type: 'object', properties: {} } }],
      updates: [{
        messageId: 'dev-1',
        additions: [{ name: 'write', description: 'ALPHA BETA', parameters: { type: 'object', properties: {} } }],
      }],
    },
  }
  await collect(llm.stream(base))
  const sent1 = seen.at(-1)
  const oldMessage = sent1.messages[0]
  const frozenMessage = JSON.stringify(oldMessage)
  const frozenSystem = sent1.system
  const frozenTools = JSON.stringify(sent1.tools)
  const frozenHistory = JSON.stringify(sent1.toolHistory)
  assert.doesNotMatch(frozenMessage, /ALPHA/)
  assert.match(frozenMessage, /BETA/)
  assert.doesNotMatch(frozenSystem, /ALPHA/)
  assert.match(frozenSystem, /BETA/)
  assert.doesNotMatch(frozenTools, /ALPHA/)
  assert.match(frozenTools, /BETA/)
  assert.doesNotMatch(frozenHistory, /ALPHA/)
  assert.match(frozenHistory, /BETA/)

  words = ['BETA']
  rules = [{ id: 'gamma', name: 'gamma', pattern: 'GAMMA\\d+', flags: 'g', group: 0, priority: 80, exclude: [] }]
  const next = {
    ...base,
    messages: [
      firstMessage,
      { id: 'msg-2', role: 'user', content: [{ type: 'text', text: 'ALPHA BETA GAMMA7' }] },
    ],
  }
  await collect(llm.stream(next))
  const sent2 = seen.at(-1)
  assert.equal(JSON.stringify(sent2.messages[0]), frozenMessage)
  assert.equal(sent2.system, frozenSystem)
  assert.equal(JSON.stringify(sent2.tools), frozenTools)
  assert.equal(JSON.stringify(sent2.toolHistory), frozenHistory)
  const alphaId = puaIds(oldMessage.content[0].text)[0]
  assert.ok(alphaId)
  const newText = sent2.messages[1].content[0].text
  assert.ok(newText.includes(alphaId))
  assert.doesNotMatch(newText, /ALPHA|BETA|GAMMA7/)
  assert.equal(puaIds(newText).length, 3)

  // The same message id with different content is redacted again with the
  // current rules instead of reusing the old form.
  const changed = {
    ...base,
    messages: [{ ...firstMessage, content: [{ type: 'text', text: 'ALPHA BETA GAMMA9' }] }],
  }
  await collect(llm.stream(changed))
  const changedText = seen.at(-1).messages[0].content[0].text
  assert.ok(changedText.includes(alphaId))
  assert.doesNotMatch(changedText, /ALPHA|BETA|GAMMA9/)
  assert.equal(puaIds(changedText).length, 3)

  cleanups.reverse().forEach(dispose => dispose())
  assert.equal(adapters.get('p').adapter, adapter)
})

test('sticky protection and message memo stay within each root session', async (t) => {
  const { llm, seen, adapters, adapter } = createFakeLlm()
  const { ctx, cleanups } = createNetworkContext(llm)
  t.after(() => { for (const dispose of cleanups.reverse()) dispose() })
  let words = ['ALPHA']
  apply(ctx, {
    enabled: { get: () => true },
    exampleRule: { get: () => false },
    caseSensitive: { get: () => true },
    sensitiveWords: { get: () => words },
    rules: { get: () => [] },
    persist: false,
    vaultPath: undefined,
    statePath: undefined,
    registerCommand: false,
    addGuidance: false,
  })
  const a1 = {
    provider: 'p',
    model: 'm',
    sessionId: 's1',
    messages: [{ id: 'a1', role: 'user', content: [{ type: 'text', text: 'ALPHA' }] }],
  }
  await collect(llm.stream(a1))
  const alphaId = puaIds(seen.at(-1).messages[0].content[0].text)[0]
  assert.ok(alphaId)

  words = []
  const a2 = { ...a1, messages: [{ id: 'a2', role: 'user', content: [{ type: 'text', text: 'ALPHA' }] }] }
  await collect(llm.stream(a2))
  assert.equal(seen.at(-1).messages[0].content[0].text, alphaId)

  const b1 = {
    provider: 'p',
    model: 'm',
    sessionId: 's2',
    messages: [{ id: 'b1', role: 'user', content: [{ type: 'text', text: 'ALPHA' }] }],
  }
  await collect(llm.stream(b1))
  assert.equal(seen.at(-1).messages[0].content[0].text, 'ALPHA')

  const b2 = { ...b1, messages: [{ id: 'a2', role: 'user', content: [{ type: 'text', text: 'ALPHA' }] }] }
  await collect(llm.stream(b2))
  assert.equal(seen.at(-1).messages[0].content[0].text, 'ALPHA')

  cleanups.reverse().forEach(dispose => dispose())
  assert.equal(adapters.get('p').adapter, adapter)
})
