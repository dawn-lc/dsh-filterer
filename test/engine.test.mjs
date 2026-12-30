import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { normalizeConfig, readConfig } from '../dist/lib/config.js'
import { EXAMPLE_RULES, SensitiveFilterEngine, editorRules } from '../dist/lib/engine.js'
import { RedactionMemo } from '../dist/lib/memo.js'
import { chooseIdLength, PuaTokenTable, PUA_ESCAPE, PUA_ALPHABET_SIZE } from '../dist/lib/pua.js'
import { resolveRootSessionId } from '../dist/lib/sessions.js'
import { TableStore } from '../dist/lib/vault.js'

function tempVault(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-filter-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  return path.join(directory, 'vault.json')
}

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

function makeEngine(t, overrides = {}, storeOptions = {}) {
  const config = normalizeConfig({
    persist: false,
    ...overrides,
  })
  const tables = new TableStore({
    path: overrides.vaultPath ?? tempVault(t),
    persist: config.persist,
    random: storeOptions.random ?? seededRandom(1),
    ...storeOptions,
  })
  return { engine: new SensitiveFilterEngine({ config, tables }), config, tables }
}

function puaIds(text) {
  return text.match(/[\uE000-\uE03F\uE06C]+/g) ?? []
}

test('literal words get stable random PUA IDs and restore exactly', (t) => {
  const { engine, tables } = makeEngine(t, { sensitiveWords: ['张三', 'Project Apollo'] })
  const original = '作者：张三，项目 Project Apollo，再次张三。'
  const first = engine.redact(original)
  assert.equal(first.changed, true)
  assert.doesNotMatch(first.text, /张三|Project Apollo/)
  const ids = [...new Set(puaIds(first.text))]
  assert.equal(ids.length, 2)
  assert.equal(tables.size, 2)
  for (const id of ids) {
    assert.match(id, /^[\uE000-\uE03F]+$/)
    assert.equal(id.length, 1)
  }
  assert.equal(engine.restore(first.text), original)
  const second = engine.redact(first.text)
  assert.equal(second.changed, false)
  assert.equal(second.text, first.text)
  assert.equal(tables.size, 2)
})

test('adjacent identifiers and surrounding text restore without ambiguity', (t) => {
  const { engine } = makeEngine(t, { sensitiveWords: ['Alice', 'Bob'] })
  const original = 'xAliceBob! Alice,Bob'
  const result = engine.redact(original)
  const puaChars = [...result.text].filter(char => char >= '\uE000' && char <= '\uE03F')
  assert.equal(puaChars.length, 4)
  assert.ok(result.text.startsWith('x'))
  assert.ok(result.text.includes('! '))
  assert.equal(engine.restore(result.text), original)
})

test('literal matching honors case sensitivity and preserves each matched spelling', (t) => {
  const insensitive = makeEngine(t, { sensitiveWords: ['Alice'], caseSensitive: false }).engine
  const result = insensitive.redact('alice and ALICE and Alice')
  assert.equal(puaIds(result.text).length, 3)
  assert.equal(insensitive.tables.size, 3)
  assert.equal(insensitive.restore(result.text), 'alice and ALICE and Alice')

  const sensitive = makeEngine(t, { sensitiveWords: ['Alice'] }).engine
  const sensitiveResult = sensitive.redact('alice and ALICE and Alice')
  assert.equal(puaIds(sensitiveResult.text).length, 1)
  assert.equal(sensitive.restore(sensitiveResult.text), 'alice and ALICE and Alice')
})

test('short literal words embedded in longer words round-trip (test word: ass)', (t) => {
  const { engine } = makeEngine(t, { sensitiveWords: ['ass'] })
  const original = 'assistant class ass ASS'
  const result = engine.redact(original)
  assert.equal(result.changed, true)
  assert.equal(result.text.includes('ass'), false)
  assert.ok(result.text.endsWith(' ASS'))
  assert.equal(engine.restore(result.text), original)

  const whole = makeEngine(t, {
    sensitiveWords: [],
    rules: [{ name: 'whole-word', pattern: '\\bass\\b', flags: 'g' }],
  }).engine
  const wholeResult = whole.redact(original)
  assert.ok(wholeResult.text.includes('assistant'))
  assert.ok(wholeResult.text.includes('class'))
  assert.equal(whole.restore(wholeResult.text), original)
})

test('no sensitive-value detection rules are built in by default', (t) => {
  const { engine, tables } = makeEngine(t)
  const original = [
    'key: sk-proj-1234567890abcdefghijklmnop',
    'contact: alice@example.com',
    'phone: 13812345678',
    'password = "hunter2-secret"',
    'password = process.env.PASSWORD',
    'open C:\\code\\dsh-filterer\\test-live\\fixture.txt',
    'read /home/alice/secret-project/file.ts',
  ].join('\n')
  const result = engine.redact(original)
  assert.equal(result.changed, false)
  assert.equal(result.text, original)
  assert.equal(tables.size, 0)
})

test('the single opt-in example rule only matches its synthetic placeholder', (t) => {
  const { engine } = makeEngine(t, { exampleRule: true })
  assert.equal(EXAMPLE_RULES.length, 1)
  const original = 'demo EXAMPLE_SECRET_ABCD1234; EXAMPLE_SECRET_sadsa; EXAMPLE_SECRET_1321321; real sk-proj-1234567890abcdefghijklmnop; alice@example.com; EXAMPLE_SECRET_'
  const result = engine.redact(original)
  assert.equal(result.changed, true)
  assert.doesNotMatch(result.text, /EXAMPLE_SECRET_ABCD1234/)
  assert.doesNotMatch(result.text, /EXAMPLE_SECRET_sadsa/)
  assert.doesNotMatch(result.text, /EXAMPLE_SECRET_1321321/)
  assert.match(result.text, /sk-proj-1234567890abcdefghijklmnop/)
  assert.match(result.text, /alice@example\.com/)
  assert.match(result.text, /EXAMPLE_SECRET_$/)
  assert.equal(engine.restore(result.text), original)
})

test('multi-line literal values preserve line count', (t) => {
  const original = ['begin', 'line one', 'line two', 'end'].join('\n')
  const { engine } = makeEngine(t, { sensitiveWords: ['line one\nline two'] })
  const result = engine.redact(original)
  assert.equal(result.changed, true)
  assert.equal(result.text.split('\n').length, original.split('\n').length)
  assert.equal(engine.restore(result.text), original)
})

test('existing PUA IDs and unknown PUA strings are never wrapped in new IDs', (t) => {
  const { engine, tables } = makeEngine(t, {
    sensitiveWords: ['EXAMPLE_SECRET_ABCD1234'],
    rules: [
      { name: 'credential', pattern: 'password\\s*=\\s*"([^"]+)"', group: 1 },
      { name: 'email', pattern: '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}' },
      { name: 'token-in-path', pattern: '[\uE000-\uE03F]+\\.txt' },
    ],
  })
  const id = '\uE000'
  const other = '\uE001'
  const original = `password = "${id}" mail ${id}@example.com file ${id}.txt other ${other}`
  const result = engine.redact(original)
  assert.equal(result.changed, false)
  assert.equal(result.text, original)
  assert.equal(tables.size, 0)

  const real = 'password = "hunter2" mail alice@example.com'
  const realResult = engine.redact(real)
  assert.equal(realResult.changed, true)
  assert.doesNotMatch(realResult.text, /hunter2|alice@example\.com/)
  assert.equal(engine.restore(realResult.text), real)
})

test('custom regex rules support capture groups and exclusions', (t) => {
  const { engine } = makeEngine(t, {
    sensitiveWords: [],
    rules: [
      { name: 'employee', pattern: 'EMP-\\d{6}', flags: 'g' },
      { name: 'code', pattern: 'CODE: ([A-Z0-9]{6})', group: 1, exclude: ['PUBLIC'] },
    ],
  })
  const original = 'EMP-123456 CODE: ABC123 CODE: PUBLIC'
  const result = engine.redact(original)
  assert.doesNotMatch(result.text, /EMP-123456|ABC123/)
  assert.match(result.text, /CODE: PUBLIC/)
  assert.equal(engine.restore(result.text), original)
})

test('custom rules with higher priority win over overlapping literals', (t) => {
  const { engine } = makeEngine(t, {
    sensitiveWords: ['sk-proj'],
    rules: [{ name: 'token-shape', pattern: 'sk-proj-[a-z0-9]+', priority: 95 }],
  })
  const original = 'key=sk-proj-1234567890abcdefghijklmnop'
  const result = engine.redact(original)
  assert.equal(puaIds(result.text).length, 1)
  assert.match(result.text, /^key=[\uE000-\uE03F]+$/)
  assert.equal(engine.restore(result.text), original)
})

test('unknown PUA-shaped strings are preserved and redaction is idempotent', (t) => {
  const { engine } = makeEngine(t, { sensitiveWords: ['secret'] })
  const unknown = '\uE000\uE001'
  const result = engine.redact(`secret ${unknown} secret`)
  assert.ok(result.text.includes(unknown))
  assert.equal(engine.restore(result.text), `secret ${unknown} secret`)
  assert.equal(engine.redact(result.text).changed, false)
})

test('session tables are independent and restore falls back to other tables', (t) => {
  const { engine, tables } = makeEngine(t, { sensitiveWords: ['Alice'] })
  const first = engine.redact('Alice', 'session-a')
  const second = engine.redact('Alice', 'session-b')
  const firstId = puaIds(first.text)[0]
  const secondId = puaIds(second.text)[0]
  assert.notEqual(firstId, secondId)
  assert.equal(tables.get('session-a').getToken('Alice'), firstId)
  assert.equal(tables.get('session-b').getToken('Alice'), secondId)
  // Restoring in session-b still resolves session-a's ID.
  assert.equal(engine.restore(first.text, 'session-b'), 'Alice')
  assert.equal(engine.restore(second.text, 'session-a'), 'Alice')
  assert.equal(engine.restore(first.text, 'session-a'), 'Alice')
})

test('table persistence keeps per-session IDs stable across engine reloads', (t) => {
  const vaultPath = tempVault(t)
  const first = makeEngine(t, {
    sensitiveWords: ['张三'],
    persist: true,
    vaultPath,
  })
  const original = '联系人：张三'
  const firstResult = first.engine.redact(original, 'session-a')
  assert.equal(firstResult.changed, true)
  assert.equal(fs.existsSync(vaultPath), true)
  const data = JSON.parse(fs.readFileSync(vaultPath, 'utf8'))
  assert.equal(data.version, 2)
  assert.ok(data.tables['session-a'])
  assert.equal(data.tables['session-a'].idLength, 1)

  const second = makeEngine(t, {
    sensitiveWords: ['张三'],
    persist: true,
    vaultPath,
  })
  const secondResult = second.engine.redact(original, 'session-a')
  assert.equal(secondResult.text, firstResult.text)
  assert.equal(second.engine.restore(firstResult.text, 'session-a'), original)
})

test('values protected in a session stay protected after their rules are removed', (t) => {
  const { engine: first, tables } = makeEngine(t, { sensitiveWords: ['ALPHA', 'ALPHA BETA'] })
  const original = 'ALPHA BETA and ALPHA'
  const firstResult = first.redact(original, 'session-a')
  assert.equal(firstResult.changed, true)
  assert.equal(first.restore(firstResult.text, 'session-a'), original)

  const second = new SensitiveFilterEngine({ config: normalizeConfig({ persist: false }), tables })
  assert.equal(second.hasRules, false)
  const stickyResult = second.redact(original, 'session-a')
  assert.equal(stickyResult.text, firstResult.text)
  assert.equal(second.restore(stickyResult.text, 'session-a'), original)

  const otherSession = second.redact(original, 'session-b')
  assert.equal(otherSession.changed, false)
  assert.equal(otherSession.text, original)
})

test('sticky protection covers regex captures and multiline values', (t) => {
  const { engine: first, tables } = makeEngine(t, {
    sensitiveWords: ['line one\nline two'],
    rules: [{ id: 'token', name: 'token', pattern: 'TOKEN-(\\w+)', flags: 'g', group: 1, priority: 80, exclude: [] }],
  })
  const original = 'TOKEN-abc123\nline one\nline two'
  const firstResult = first.redact(original, 'session-m')
  assert.equal(first.restore(firstResult.text, 'session-m'), original)

  const second = new SensitiveFilterEngine({ config: normalizeConfig({ persist: false }), tables })
  const stickyResult = second.redact(original, 'session-m')
  assert.equal(stickyResult.text, firstResult.text)
  assert.equal(second.restore(stickyResult.text, 'session-m'), original)
})

test('partial current-rule matches cannot split a sticky value, while a broader rule can cover it', (t) => {
  const { engine: first, tables } = makeEngine(t, { sensitiveWords: ['Alice'] })
  const firstResult = first.redact('Alice', 'session-p')
  const aliceId = puaIds(firstResult.text)[0]
  assert.ok(aliceId)

  const partial = new SensitiveFilterEngine({
    config: normalizeConfig({
      persist: false,
      rules: [{ id: 'ali', name: 'ali', pattern: 'Ali', flags: 'g', group: 0, priority: 100, exclude: [] }],
    }),
    tables,
  })
  assert.equal(partial.redact('Alice', 'session-p').text, aliceId)
  assert.equal(partial.redact('Ali', 'session-p').changed, true)

  const broader = new SensitiveFilterEngine({
    config: normalizeConfig({
      persist: false,
      rules: [{ id: 'full', name: 'full', pattern: 'Alice Smith', flags: 'g', group: 0, priority: 80, exclude: [] }],
    }),
    tables,
  })
  const covered = broader.redact('Alice Smith', 'session-p')
  const ids = puaIds(covered.text)
  assert.equal(ids.length, 1)
  assert.notEqual(ids[0], aliceId)
  assert.equal(broader.restore(covered.text, 'session-p'), 'Alice Smith')
})

test('redaction memo is session-scoped, signature-checked and bounded', () => {
  const memo = new RedactionMemo({ maxSessions: 2 })
  memo.set('a', 'key', 'sig-1', { changed: false, value: undefined })
  memo.set('b', 'key', 'sig-1', { changed: false, value: undefined })
  assert.equal(memo.get('a', 'key', 'sig-1').hit, true)
  memo.set('c', 'key', 'sig-1', { changed: false, value: undefined })
  assert.equal(memo.get('b', 'key', 'sig-1').hit, false)
  assert.equal(memo.get('a', 'key', 'sig-1').hit, true)
  assert.equal(memo.get('a', 'key', 'sig-2').hit, false)
  const cached = memo.get('a', 'key', 'sig-1')
  assert.equal(cached.hit, true)
  assert.deepEqual(cached.value, { changed: false, value: undefined })
})

test('table overflow uses the reserved PUA escape and stays parseable', (t) => {
  const table = new PuaTokenTable({ idLength: 1, random: seededRandom(7) })
  const ids = new Set()
  for (let index = 0; index < PUA_ALPHABET_SIZE; index += 1) {
    const id = table.getToken(`value-${index}`)
    assert.equal(id.length, 1)
    ids.add(id)
  }
  assert.equal(ids.size, PUA_ALPHABET_SIZE)
  const overflow = table.getToken('overflow')
  assert.equal(overflow.startsWith(PUA_ESCAPE), true)
  assert.equal(overflow.length, 3)
  assert.equal(table.parseId(overflow), 1)
  assert.equal(table.getOriginal(overflow), 'overflow')

  const store = new TableStore({ persist: false, random: seededRandom(3) })
  const sessionTable = store.tableFor('s', 1)
  for (let index = 0; index < PUA_ALPHABET_SIZE; index += 1) sessionTable.getToken(`v-${index}`)
  const overflowId = sessionTable.getToken('v-overflow')
  assert.equal(overflowId.startsWith(PUA_ESCAPE), true)
  assert.equal(store.restore(`before ${overflowId} after`, 's'), 'before v-overflow after')
  const baseId = sessionTable.getToken('v-0')
  assert.equal(store.restore(`${baseId}${overflowId}`, 's'), 'v-0v-overflow')
})

test('ID length scales with the configured sensitive item count', () => {
  assert.equal(chooseIdLength(0, false), 1)
  assert.equal(chooseIdLength(16, false), 1)
  assert.equal(chooseIdLength(17, false), 2)
  assert.equal(chooseIdLength(1024, false), 2)
  assert.equal(chooseIdLength(1025, false), 3)
  assert.equal(chooseIdLength(1, true), 2)
  assert.equal(chooseIdLength(10, true), 2)
})

test('resolveRootSessionId walks parentSession to the root and handles missing or cyclic parents', () => {
  const sessions = new Map([
    ['main', { header: {} }],
    ['child', { header: { parentSession: 'main' } }],
    ['grandchild', { header: { parentSession: 'child' } }],
    ['orphan', { header: { parentSession: 'missing' } }],
    ['cycle-a', { header: { parentSession: 'cycle-b' } }],
    ['cycle-b', { header: { parentSession: 'cycle-a' } }],
  ])
  const ctx = {
    get(name) {
      return name === 'sessions' ? { get: id => sessions.get(id) } : undefined
    },
  }
  assert.equal(resolveRootSessionId(ctx, 'main'), 'main')
  assert.equal(resolveRootSessionId(ctx, 'child'), 'main')
  assert.equal(resolveRootSessionId(ctx, 'grandchild'), 'main')
  assert.equal(resolveRootSessionId(ctx, 'orphan'), 'missing')
  assert.equal(resolveRootSessionId(ctx, 'unknown'), 'unknown')
  assert.equal(resolveRootSessionId(ctx, 'cycle-a'), 'cycle-a')

  const agentsOnly = {
    get(name) {
      return name === 'agents' ? { get: id => ({ session: sessions.get(id) }) } : undefined
    },
  }
  assert.equal(resolveRootSessionId(agentsOnly, 'grandchild'), 'main')
})

test('store rejects malformed files and old formats', (t) => {
  const vaultPath = tempVault(t)
  fs.writeFileSync(vaultPath, '{not json', 'utf8')
  assert.throws(() => new TableStore({ path: vaultPath }), /not valid JSON/)
  fs.writeFileSync(vaultPath, JSON.stringify({ version: 1, entries: { bad: 'x' } }), 'utf8')
  assert.throws(() => new TableStore({ path: vaultPath }), /unsupported format/)
  fs.writeFileSync(vaultPath, JSON.stringify({ version: 2, tables: { s: { idLength: 1, generation: 0, entries: { bad: 'x' } } } }), 'utf8')
  assert.throws(() => new TableStore({ path: vaultPath }), /invalid entry/)
  fs.writeFileSync(vaultPath, JSON.stringify({ version: 2, tables: { s: { idLength: 1, generation: 0, entries: { 'DSHFILTER_0123456789abcdef01234567': 'Alice' } } } }), 'utf8')
  assert.throws(() => new TableStore({ path: vaultPath }), /invalid entry/)
})

test('configuration rejects malformed values and ignores removed label fields', () => {
  assert.throws(() => normalizeConfig({ sensitiveWords: [''] }), /non-empty strings/)
  assert.throws(() => normalizeConfig({ sensitiveWords: [1] }), /non-empty strings/)
  assert.throws(() => normalizeConfig({ rules: {} }), /rules must be an array/)
  assert.throws(() => normalizeConfig({ rules: [{ pattern: '' }] }), /pattern must be a non-empty string/)
  assert.throws(() => normalizeConfig({ rules: [{ pattern: 'x', group: -1 }] }), /group must be a non-negative integer/)
  assert.throws(() => normalizeConfig({ rules: [{ pattern: 'x', enabled: 'yes' }] }), /enabled must be a boolean/)
  assert.throws(() => normalizeConfig({ rules: [{ id: 'dup', pattern: 'x' }, { id: 'dup', pattern: 'y' }] }), /unique ids/)
  assert.throws(() => normalizeConfig({ exampleRule: 'yes' }), /exampleRule must be a boolean/)
  assert.throws(() => normalizeConfig({ guidanceText: 5 }), /guidanceText must be a string/)
  const defaults = normalizeConfig({})
  assert.equal(defaults.enabled, false)
  assert.equal(defaults.exampleRule, false)
  assert.equal(defaults.caseSensitive, true)
  assert.equal(defaults.guidanceText, '')
  assert.equal(normalizeConfig({ guidanceText: '  custom prompt  ' }).guidanceText, 'custom prompt')
  assert.equal('wordLabel' in defaults, false)
  assert.equal('tokenMarker' in defaults, false)
  const withOldFields = normalizeConfig({
    wordLabel: 'person',
    tokenMarker: 'U+E001',
    rules: [{ id: 'r', pattern: 'x', label: 'person' }],
  })
  assert.equal('wordLabel' in withOldFields, false)
  assert.equal('tokenMarker' in withOldFields, false)
  assert.equal('label' in withOldFields.rules[0], false)
  assert.equal('redactPaths' in defaults, false)
})

test('readConfig unwraps live configuration references', () => {
  const config = readConfig({
    enabled: { get: () => true },
    exampleRule: { get: () => true },
    caseSensitive: { get: () => false },
    sensitiveWords: { get: () => ['SECRET'] },
    rules: { get: () => [{ pattern: 'EMP-\\d+', flags: 'g' }] },
    persist: false,
    vaultPath: '',
    statePath: undefined,
    registerCommand: true,
    addGuidance: false,
    guidanceText: { get: () => '  live prompt  ' },
  })
  assert.equal(config.enabled, true)
  assert.equal(config.exampleRule, true)
  assert.deepEqual(config.sensitiveWords, ['SECRET'])
  assert.equal(config.rules[0].pattern, 'EMP-\\d+')
  assert.equal(config.rules[0].name, 'custom-1')
  assert.equal(config.rules[0].id, 'rule-1')
  assert.equal(config.rules[0].enabled, true)
  assert.equal(config.vaultPath, undefined)
  assert.equal(config.addGuidance, false)
  assert.equal(config.guidanceText, 'live prompt')
})

test('example rules have unique names', () => {
  assert.equal(new Set(EXAMPLE_RULES.map(rule => rule.name)).size, EXAMPLE_RULES.length)
})

test('a disabled rule is kept in configuration but never applied', (t) => {
  const { engine } = makeEngine(t, {
    rules: [
      { id: 'off', enabled: false, pattern: 'ALPHA' },
      { id: 'on', enabled: true, pattern: 'BETA' },
    ],
  })
  const result = engine.redact('ALPHA BETA')
  assert.match(result.text, /ALPHA/)
  assert.doesNotMatch(result.text, /BETA/)
  assert.equal(puaIds(result.text).length, 1)
})

test('editorRules lists the built-in example first, then custom rules with their switches', () => {
  const config = normalizeConfig({
    exampleRule: true,
    rules: [{ id: 'custom-a', enabled: false, name: 'Employee id', pattern: 'EMP-\\d+', flags: 'gi', priority: 60 }],
  })
  const rows = editorRules(config)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].id, 'example-placeholder')
  assert.equal(rows[0].builtin, true)
  assert.equal(rows[0].enabled, true)
  assert.equal(rows[0].pattern, EXAMPLE_RULES[0].pattern)
  assert.equal('label' in rows[0], false)
  assert.equal(rows[1].id, 'custom-a')
  assert.equal(rows[1].builtin, false)
  assert.equal(rows[1].enabled, false)
  assert.equal(rows[1].name, 'Employee id')
  assert.equal(rows[1].flags, 'gi')
  assert.equal(rows[1].priority, 60)
  assert.equal('label' in rows[1], false)
})
