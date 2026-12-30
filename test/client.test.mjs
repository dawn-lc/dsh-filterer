import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import { Config } from '../dist/index.js'
import { DEFAULT_DISCOVERY_SYSTEM_PROMPT } from '../dist/lib/discovery-prompt.js'
import { DEFAULT_GUIDANCE } from '../dist/lib/guidance.js'
import { makePrimitivesStub, normalizeChildren } from './support/client-harness.mjs'

const bundle = fs.readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')
const source = fs.readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8')

function createReactMock() {
  const state = { index: 0, values: [], refs: [] }
  const react = {
    createElement(type, props, ...children) {
      const childList = children.length > 0
        ? children
        : (props && props.children !== undefined ? normalizeChildren(props.children) : [])
      const merged = { ...(props ?? {}), children: childList }
      if (typeof type === 'function') return type(merged)
      return { type, props: props ?? {}, children: childList }
    },
    useCallback(fn) { return fn },
    useEffect() {},
    useId() { return 'test-id' },
    useState(initial) {
      const index = state.index++
      if (!(index in state.values)) state.values[index] = typeof initial === 'function' ? initial() : initial
      return [state.values[index], (next) => {
        state.values[index] = typeof next === 'function' ? next(state.values[index]) : next
      }]
    },
    useRef(initial) {
      const index = state.index++
      if (!(index in state.refs)) state.refs[index] = { current: initial }
      return state.refs[index]
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  return {
    react,
    beginRender() { state.index = 0 },
    resetAll() { state.index = 0; state.values = []; state.refs = [] },
  }
}

function collect(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const item of node) collect(item, predicate, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) collect(child, predicate, out)
  return out
}

function find(node, predicate) { return collect(node, predicate)[0] }

function textOf(node) {
  const parts = []
  const visit = (value) => {
    if (value === null || value === undefined || typeof value === 'boolean') return
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (typeof value === 'string' || typeof value === 'number') { parts.push(String(value)); return }
    if (typeof value === 'object') {
      if (value.type === 'style') return
      ;(value.children ?? []).forEach(visit)
    }
  }
  visit(node)
  return parts.join('')
}

function same(actual, expected) { assert.equal(JSON.stringify(actual), JSON.stringify(expected)) }

// The only classes the plugin may use: scoped layout wrappers around DSH
// primitives. Control appearance, states and feedback stay with the primitives.
const LAYOUT_CLASSES = [
  'dsh-filterer-config',
  'dsh-filterer-settings',
  'dsh-filterer-settings-title',
  'dsh-filterer-title',
  'dsh-filterer-intro',
  'dsh-filterer-group',
  'dsh-filterer-row',
  'dsh-filterer-copy',
  'dsh-filterer-label',
  'dsh-filterer-help',
  'dsh-filterer-warn',
  'dsh-filterer-error',
  'dsh-filterer-field',
  'dsh-filterer-field-head',
  'dsh-filterer-stack',
  'dsh-filterer-list-row',
  'dsh-filterer-list-control',
  'dsh-filterer-discovered-word',
  'dsh-filterer-words-search',
  'dsh-filterer-words-pager',
  'dsh-filterer-flags-width',
  'dsh-filterer-short-width',
  'dsh-filterer-field-row',
  'dsh-filterer-field-label',
  'dsh-filterer-field-control',
  'dsh-filterer-inline',
  'dsh-filterer-rule',
  'dsh-filterer-rule-id',
  'dsh-filterer-rule-line',
  'dsh-filterer-option-label',
  'dsh-filterer-rule-switch',
  'dsh-filterer-rule-foot',
  'dsh-filterer-ops',
  'dsh-filterer-rule-note',
  'dsh-filterer-rule-error',
  'dsh-filterer-note',
  'dsh-filterer-path-field',
  'dsh-filterer-path-input',
  'dsh-filterer-path-invalid',
  'dsh-filterer-path-disabled',
  'dsh-filterer-field-error',
  'dsh-filterer-rules',
  'dsh-filterer-rules-head',
  'dsh-filterer-rules-title',
  'dsh-filterer-grow',
  'dsh-filterer-preview',
  'dsh-filterer-preview-result',
  'dsh-filterer-hits',
  'dsh-filterer-status',
]
const LAYOUT_CLASS_SET = new Set(LAYOUT_CLASSES)

/** Selectors of the layout stylesheet, one rule per line plus one-line media blocks. */
function selectorsOf(css) {
  const selectors = []
  for (const raw of css.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    if (line.startsWith('@media')) {
      const open = line.indexOf('{')
      const close = line.lastIndexOf('}')
      assert.ok(open > 0 && close > open, `media rule shape: ${line}`)
      const inner = line.slice(open + 1, close)
      const ruleRe = /([^{}]+)\{[^{}]*\}/g
      let match
      let consumed = 0
      while ((match = ruleRe.exec(inner)) !== null) {
        selectors.push(...match[1].split(',').map(item => item.trim()).filter(Boolean))
        consumed += match[0].length
      }
      assert.equal(consumed, inner.length, 'media query contains only simple scoped rules')
      continue
    }
    const open = line.indexOf('{')
    assert.ok(open > 0, `unexpected CSS line: ${line}`)
    selectors.push(...line.slice(0, open).split(',').map(item => item.trim()).filter(Boolean))
  }
  return selectors
}

const DEFAULT_VALUE = {
  enabled: false,
  exampleRule: false,
  caseSensitive: true,
  sensitiveWords: ['SECRET'],
  rules: [{ name: 'emp', pattern: 'EMP-\\d+', flags: 'g' }],
  discoveryEnabled: true,
  discoveryProvider: '',
  discoveryModel: '',
  discoveryErrorKeywords: [],
  discoverySystemPrompt: '',
  discoveredWords: [],
  persist: true,
  vaultPath: '',
  statePath: '',
  registerCommand: true,
  addGuidance: true,
  guidanceText: '',
}

function mountClient(overrides = {}) {
  const reactMock = createReactMock()
  const primitives = makePrimitivesStub()
  let definition
  new Function('window', bundle)({
    __ModuleLoader__: {
      load(value) { definition = value },
    },
  })
  assert.equal(definition.id, 'dsh-filterer')
  const plugin = definition.factory(name => {
    if (name === 'react') return reactMock.react
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return primitives
    throw new Error(`unexpected module ${name}`)
  })
  const snapshot = {
    status: overrides.status ?? 'ready',
    writable: overrides.writable ?? true,
    revision: overrides.revision ?? 3,
    base: overrides.base ?? { ...DEFAULT_VALUE, rules: [], sensitiveWords: [] },
    user: overrides.user ?? {},
    value: overrides.value ?? { ...DEFAULT_VALUE },
  }
  const calls = []
  const mutations = []
  const state = { setResult: true, mutateResult: true }
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    set: async (key, value) => { calls.push([key, value]); return state.setResult },
    mutate: async (ops, revision) => { mutations.push([ops, revision]); return state.mutateResult },
  }
  const registrations = []
  const dictionaries = {}
  const slots = {
    inject(_name, callback) { callback(); return () => {} },
    register(meta, component) { registrations.push({ meta, component }); return () => {} },
  }
  const configForms = {
    namespace: undefined,
    namespaces: undefined,
    get(namespace) { this.namespace = namespace; return form },
    whileServed(namespaces, callback) { this.namespaces = namespaces; return callback() },
  }
  const effects = []
  const child = {
    slots,
    configForms,
    effect(callback) { const dispose = callback(); effects.push(dispose); return dispose },
  }
  const ctx = {
    locale: {
      register(namespace, value) { dictionaries[namespace] = value; return () => {} },
      bind(namespace) {
        return (key, params) => {
          const template = dictionaries[namespace]?.en?.[key] ?? key
          if (params === undefined) return template
          return template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
        }
      },
    },
    effect(callback) { return callback() },
    inject(names, callback) { if (names.includes('configForms')) callback(child) },
  }
  plugin.apply(ctx)
  const bundleCard = registrations.find(item => item.meta.name === 'plugins.bundle.config')
  const section = registrations.find(item => item.meta.name === 'settings.section')
  const render = (component) => {
    reactMock.beginRender()
    return component({ view: 'page' })
  }
  return {
    plugin, reactMock, primitives, snapshot, form, calls, mutations, state, registrations, dictionaries,
    slots, configForms, effects, bundleCard, section,
    renderCard: () => render(bundleCard.component),
    renderSection: () => render(section.component),
  }
}

test('Config export is usable by the Host configuration service', () => {
  assert.ok(Config !== undefined && Config !== null)
  if (typeof Config === 'function') {
    const value = Config({ enabled: true, sensitiveWords: ['SECRET'] })
    assert.equal(typeof value, 'object')
  } else {
    assert.equal(typeof Config['~standard']?.validate, 'function')
    const result = Config['~standard'].validate({ enabled: true, sensitiveWords: ['SECRET'] })
    assert.equal(result.value.enabled, true)
    assert.deepEqual(result.value.sensitiveWords, ['SECRET'])
  }
})

test('client bundle resolves DSH primitives through the loader and avoids inline style objects', () => {
  for (const marker of ['__ModuleLoader__', 'plugins.bundle.config', 'settings.section', 'configForms', 'dsh-filterer']) {
    assert.ok(bundle.includes(marker), marker)
  }
  assert.doesNotMatch(bundle, /require\(['\"]node:/)
  assert.ok(bundle.includes("require('@deepseek-ai/dsh-client-ui-primitives/client')"), 'bundle requires DSH primitives through the loader')
  for (const name of ['Button', 'CodeBlock', 'InlineEditor', 'Input', 'Switch', 'Tag']) {
    assert.ok(bundle.includes(name), `bundle uses the ${name} primitive`)
  }
  for (const name of ['SettingsForm', 'SettingsFormModel', 'SettingsValueField']) {
    assert.ok(!bundle.includes(name), `bundle no longer depends on ${name}`)
    assert.ok(!source.includes(name), `source no longer depends on ${name}`)
  }
  assert.ok(!/\bstyle\s*:\s*\{/.test(bundle), 'no inline style objects in the bundle')
  assert.ok(!/<style[\s>]/.test(bundle), 'no raw style tag strings in the bundle')
  assert.match(source, /require\('@deepseek-ai\/dsh-client-ui-primitives\/client'\)/)
  assert.ok(source.includes("h('style', { key: 'style' }, CSS)"), 'scoped layout CSS is injected through a style element')
  assert.ok(!/\bstyle\s*:\s*\{/.test(source), 'no inline style objects in the source')
  assert.ok(!/<style[\s>]/.test(source), 'no raw style tag strings in the source')
})

test('client layout CSS is scoped, token-only and keeps controls on primitives', () => {
  const h = mountClient()
  let tree = h.renderCard()
  const styleNodes = collect(tree, node => node.type === 'style')
  assert.equal(styleNodes.length, 1, 'the card injects one scoped style element')
  const css = styleNodes[0].children.join('')
  assert.equal(typeof css, 'string')
  assert.ok(css.length > 0)

  // Every selector is scoped under the plugin prefix; no global or bare selectors.
  const selectors = selectorsOf(css)
  assert.ok(selectors.length > 20)
  for (const selector of selectors) {
    assert.match(selector, /^\.dsh-filterer-[a-z0-9-]+(?:$|[\s>+~:[.])/, `scoped selector: ${selector}`)
  }
  // CSS and both builds only use whitelisted layout classes.
  const cssClasses = [...css.matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(match => match[1])
  assert.ok(cssClasses.length > 20)
  for (const name of cssClasses) assert.ok(LAYOUT_CLASS_SET.has(name), `whitelisted CSS class ${name}`)
  const sourceClasses = [...source.matchAll(/className:\s*'([^']+)'/g)].map(match => match[1])
  assert.ok(sourceClasses.length > 20)
  for (const name of sourceClasses) assert.ok(LAYOUT_CLASS_SET.has(name), `whitelisted source class ${name}`)
  const bundleClasses = [...bundle.matchAll(/className:\s*"([^"]+)"/g)].map(match => match[1])
  assert.ok(bundleClasses.length > 20)
  for (const name of bundleClasses) assert.ok(LAYOUT_CLASS_SET.has(name), `whitelisted bundle class ${name}`)

  // Layout/typography only: colors and fonts ride DSH tokens, never literals.
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'no hex colors')
  assert.ok(!/\b(?:rgba?|hsla?)\(/.test(css), 'no rgb/hsl colors')
  assert.ok(!/\b(?:white|black|red|blue|green|gray|grey|orange|yellow|purple|pink|transparent)\b/i.test(css), 'no color keywords')
  for (const declaration of css.matchAll(/(?:^|[;{])\s*(color|background(?:-color)?|border(?:-top|-right|-bottom|-left)?(?:-color)?|outline(?:-color)?|box-shadow|text-shadow)\s*:\s*([^;}]+)/g)) {
    const property = declaration[1]
    const value = declaration[2].trim()
    assert.match(value, /^(?:inherit|var\(--dsw-[a-z0-9-]+\)|1px solid var\(--dsw-[a-z0-9-]+\))$/, `${property}: ${value} uses DSH tokens only`)
  }
  // No old hand-drawn control selectors, state overrides or painted chrome.
  assert.ok(!/\.dsh-filterer-(?:switch|button|textarea|input|mono|toggle|pre|badge|footer)\b/.test(css), 'no old custom control selectors')
  assert.ok(!/::?(?:after|before|placeholder|focus|hover|disabled|checked)\b/.test(css), 'no control pseudo-element/state overrides')
  assert.ok(!/\b(?:appearance|box-shadow|cursor|outline|transition|animation)\s*:/.test(css), 'no control chrome overrides')
  assert.ok(!/\bbackground(?:-color)?\s*:/.test(css), 'no background painting')
  assert.ok(!/\[type\s*=/.test(css), 'no raw input-type selectors')

  // The layout rules that primitives do not supply are present.
  for (const needle of [
    '.dsh-filterer-row{display:flex;align-items:center;justify-content:space-between;gap:24px',
    '.dsh-filterer-group+.dsh-filterer-group{margin-top:18px;padding-top:18px',
    '.dsh-filterer-settings{box-sizing:border-box;width:100%;max-width:960px;padding:4px 0',
    '.dsh-filterer-settings-title{margin:0;color:inherit;font-size:16px;font-weight:600;line-height:24px;letter-spacing:.01em}',
    '.dsh-filterer-intro{margin:4px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
    '.dsh-filterer-intro+.dsh-filterer-group{margin-top:10px}',
    '.dsh-filterer-label{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary)}',
    '.dsh-filterer-help{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
    '.dsh-filterer-field-label{padding-top:7px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
    '.dsh-filterer-path-input{flex:none;width:320px;max-width:55%}',
    '.dsh-filterer-row .dsh-filterer-path-input.dsh-filterer-path-invalid{border-color:var(--dsw-alias-state-error-primary)}',
    '.dsh-filterer-field-error{margin:0 0 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}',
    '.dsh-filterer-status{margin:14px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
    '.dsh-filterer-field-row{display:grid;grid-template-columns:max-content minmax(0,1fr)',
    '.dsh-filterer-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
    '.dsh-filterer-rules{display:flex;flex-direction:column;gap:8px}',
    '.dsh-filterer-preview{display:flex;flex-direction:column;gap:8px',
    '@media (max-width:520px){.dsh-filterer-row{gap:14px}}',
  ]) {
    assert.ok(css.includes(needle), needle)
  }
  // Controls stay primitives in the rendered tree.
  assert.equal(find(tree, node => node.type === h.primitives.SettingsForm), undefined)
  assert.equal(find(tree, node => node.type === h.primitives.SettingsValueField), undefined)
  assert.equal(collect(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save words and paths').length, 0)
  assert.ok(find(tree, node => node.type === h.primitives.Switch))
  assert.ok(find(tree, node => node.type === h.primitives.Input))
  const vaultInput = find(tree, node => node.type === h.primitives.Input && node.props.id === 'test-id-vault')
  const stateInput = find(tree, node => node.type === h.primitives.Input && node.props.id === 'test-id-state')
  assert.ok(vaultInput)
  assert.ok(stateInput)
  assert.equal(vaultInput.props.className, 'dsh-filterer-path-input')
  assert.equal(stateInput.props.className, 'dsh-filterer-path-input')
  assert.ok(find(tree, node => node.type === h.primitives.InlineEditor))
  const runButton = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Run')
  assert.ok(runButton)
  runButton.props.onClick()
  tree = h.renderCard()
  assert.ok(find(tree, node => node.type === h.primitives.CodeBlock))

  // The settings section injects the stylesheet once and reuses the card.
  const sectionTree = h.renderSection()
  assert.equal(collect(sectionTree, node => node.type === 'style').length, 1)
})

test('client module registers both surfaces without a staged settings model', () => {
  const h = mountClient()
  assert.deepEqual(h.plugin.inject, ['slots', 'locale'])
  assert.ok(h.bundleCard)
  assert.equal(h.bundleCard.meta.name, 'plugins.bundle.config')
  assert.equal(h.bundleCard.meta.key, 'dsh-filterer')
  assert.equal(h.bundleCard.meta.locale, 'dshFilterer')
  assert.equal(typeof h.bundleCard.component, 'function')
  assert.ok(h.section)
  assert.equal(h.section.meta.name, 'settings.section')
  assert.equal(h.section.meta.id, 'dsh-filterer')
  assert.equal(h.section.meta.order, 50)
  assert.equal(h.section.meta.locale, 'dshFilterer')
  assert.equal(typeof h.section.meta.label, 'function')
  assert.equal(h.section.meta.label(), 'Sensitive filter')
  assert.equal(typeof h.section.component, 'function')
  assert.equal(h.configForms.namespace, 'dsh-filterer')
  assert.equal(h.configForms.namespaces.join(','), 'dsh-filterer')

  const { en, zh } = h.dictionaries.dshFilterer
  assert.equal(Object.keys(en).sort().join(','), Object.keys(zh).sort().join(','))
  for (const key of Object.keys(en)) {
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en ${key}`)
    assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, `zh ${key}`)
  }
  for (const key of [
    'settings.overridden', 'settings.reset', 'settings.invalid',
    'field.sensitiveWords.add', 'field.sensitiveWords.remove',
    'rules.excludeAdd', 'rules.excludeRemove', 'preview.copy', 'preview.copied',
  ]) {
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en has ${key}`)
  }

  assert.equal(h.effects.length, 1)
  assert.equal(typeof h.effects[0], 'function')
})

test('settings section renders the same primitive configuration card', () => {
  const h = mountClient()
  const tree = h.renderSection()
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-dsh-filterer-settings'], '1')
  const heading = find(tree, node => node.type === 'h2')
  assert.ok(heading)
  assert.equal(textOf(heading), 'Sensitive filter')
  const config = find(tree, node => node.props?.['data-dsh-filterer-config'] === '1')
  assert.ok(config)
  assert.equal(find(tree, node => node.type === h.primitives.SettingsForm), undefined)
  assert.ok(find(tree, node => node.type === h.primitives.Input && node.props.id === 'test-id-vault'))
  assert.ok(find(tree, node => node.type === h.primitives.Input && node.props.id === 'test-id-state'))
})

test('toggles save through configForms.set and report save feedback', async () => {
  const h = mountClient()
  let tree = h.renderCard()
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-dsh-filterer-config'], '1')
  assert.equal(find(tree, node => node.type === h.primitives.SettingsForm), undefined)
  assert.equal(collect(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save words and paths').length, 0)
  assert.ok(textOf(tree).includes('Rules are applied to every non-structural field of a model request; only text matched by a rule is replaced.'))

  const groups = collect(tree, node => typeof node.props?.['data-dsh-filterer-group'] === 'string')
  assert.equal(groups.map(node => node.props['data-dsh-filterer-group']).join(','), 'general,rules,discovery,guidance,storage')
  for (const group of groups) {
    const key = group.props['data-dsh-filterer-group']
    assert.equal(group.props.role, 'group')
    assert.equal(group.props['aria-labelledby'], `test-id-${key}-title`)
    const title = find(group, node => node.type === 'h3')
    assert.ok(title)
    assert.equal(title.props.id, `test-id-${key}-title`)
  }

  const status = () => find(tree, node => node.props?.['data-dsh-filterer-status'] === '1')
  assert.equal(status().props.role, 'status')
  assert.equal(textOf(status()), 'Switches, sensitive words, discovery provider/model, error keywords, guidance text and paths save automatically. Rules use their own Save rules button. Storage and command settings restart the plugin.')

  const general = groups[0]
  const switches = collect(general, node => node.type === h.primitives.Switch)
  assert.equal(switches.length, 2)
  assert.equal(switches[0].props.label, 'Global default switch')
  assert.equal(switches[0].props.checked, false)
  assert.equal(switches[0].props.disabled, false)
  assert.equal(switches[0].props.describedBy, 'test-id-enabled-help')
  assert.equal(switches[1].props.label, 'Case-sensitive literal words')
  assert.ok(textOf(general).includes('Off by default. Use /filter in a conversation to opt in for that session or workspace.'))

  switches[0].props.onChange(true)
  await Promise.resolve()
  await Promise.resolve()
  same(h.calls[0], ['enabled', true])
  assert.equal(h.mutations.length, 0)
  tree = h.renderCard()
  assert.equal(textOf(status()), 'Saved.')

  h.state.setResult = false
  const switchesAgain = collect(tree, node => node.type === h.primitives.Switch)
  const caseSensitive = switchesAgain.find(node => node.props.label === 'Case-sensitive literal words')
  assert.ok(caseSensitive)
  caseSensitive.props.onChange(false)
  await Promise.resolve()
  await Promise.resolve()
  same(h.calls[1], ['caseSensitive', false])
  tree = h.renderCard()
  assert.equal(status().props.role, 'alert')
  assert.equal(textOf(status()), 'Save failed. Check the values and try again.')
})

test('auto-discovery switch saves and discovered words are reviewed in their own slot', async () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      sensitiveWords: ['SECRET', 'Alice Smith', '42 Main Street'],
      discoveredWords: ['Alice Smith', '42 Main Street'],
    },
  })
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
  }
  let tree = h.renderCard()
  const groupOf = current => find(current, node => node.props?.['data-dsh-filterer-group'] === 'discovery')
  const fieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'discoveredWords')
  const rowsOf = current => collect(fieldOf(current), node => typeof node.props?.['data-discovered-index'] === 'number')

  const discovery = groupOf(tree)
  assert.ok(discovery)
  assert.equal(textOf(find(discovery, node => node.type === 'h3')), 'Auto-discovery')
  const toggle = find(discovery, node => node.type === h.primitives.Switch)
  assert.ok(toggle)
  assert.equal(toggle.props.label, 'Auto-discover words from model errors')
  assert.equal(toggle.props.checked, true)
  assert.equal(toggle.props.disabled, false)
  assert.ok(textOf(discovery).includes('is re-redacted with the current rules and sent to the extraction model'))
  toggle.props.onChange(false)
  await flush()
  same(h.calls.at(-1), ['discoveryEnabled', false])
  tree = h.renderCard()
  assert.equal(textOf(find(tree, node => node.props?.['data-dsh-filterer-status'] === '1')), 'Saved.')

  assert.ok(textOf(fieldOf(tree)).includes('Removing a record only clears this review slot'))
  same(rowsOf(tree).map(node => node.props['data-discovered-index']), [0, 1])
  same(rowsOf(tree).map(node => textOf(node.children[0])), ['Alice Smith', '42 Main Street'])
  assert.equal(textOf(find(fieldOf(tree), node => node.type === h.primitives.Tag)), 'Records: 2')
  const removeButtons = collect(fieldOf(tree), node => node.type === h.primitives.Button && node.props?.['data-dsh-filterer-discovered-remove'] !== undefined)
  same(removeButtons.map(node => textOf(node)), ['Remove record', 'Remove record'])
  assert.equal(removeButtons[0].props['aria-label'], 'Remove discovered word record 1')
  removeButtons[0].props.onClick()
  await flush()
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['discoveredWords', '0'] }], 3])

  // The accepted snapshot now contains one record; clearing writes an empty list.
  h.snapshot.value = { ...h.snapshot.value, discoveredWords: ['42 Main Street'] }
  tree = h.renderCard()
  assert.equal(rowsOf(tree).length, 1)
  assert.equal(textOf(find(fieldOf(tree), node => node.type === h.primitives.Tag)), 'Records: 1')
  const clear = find(fieldOf(tree), node => node.props?.['data-dsh-filterer-discovered-clear'] === '1')
  assert.equal(textOf(clear), 'Clear records')
  assert.equal(clear.props.disabled, false)
  clear.props.onClick()
  await flush()
  same(h.mutations.at(-1), [[{ op: 'set', path: ['discoveredWords'], value: [] }], 3])

  // Fallback for a form handle without mutate: write the whole list with set.
  h.form.mutate = undefined
  h.snapshot.value = { ...h.snapshot.value, discoveredWords: ['Alice Smith', '42 Main Street'] }
  tree = h.renderCard()
  find(fieldOf(tree), node => node.props?.['data-dsh-filterer-discovered-remove'] === 1).props.onClick()
  await flush()
  same(h.calls.at(-1), ['discoveredWords', ['Alice Smith']])
})

test('the auto-discovery slot shows an empty state and locks all controls when read-only', () => {
  const empty = mountClient({ value: { ...DEFAULT_VALUE, discoveredWords: [] } })
  let tree = empty.renderCard()
  const fieldOf = (h, current) => find(current, node => node.props?.['data-dsh-filterer-field'] === 'discoveredWords')
  assert.ok(find(fieldOf(empty, tree), node => node.props?.['data-dsh-filterer-discovered-empty'] === '1'))
  assert.equal(textOf(find(fieldOf(empty, tree), node => node.props?.['data-dsh-filterer-discovered-empty'] === '1')), 'No auto-discovered words yet.')
  assert.equal(find(fieldOf(empty, tree), node => node.props?.['data-dsh-filterer-discovered-clear'] === '1').props.disabled, true)

  const locked = mountClient({
    writable: false,
    value: { ...DEFAULT_VALUE, discoveredWords: ['Alice Smith'] },
  })
  tree = locked.renderCard()
  const field = fieldOf(locked, tree)
  assert.ok(field)
  const buttons = collect(field, node => node.type === locked.primitives.Button)
  assert.ok(buttons.length >= 2)
  assert.ok(buttons.every(node => node.props.disabled === true))
  const switches = collect(tree, node => node.type === locked.primitives.Switch)
  assert.equal(switches.length, 8)
  assert.ok(switches.every(node => node.props.disabled === true))
  const inputs = collect(field, node => node.type === locked.primitives.Input)
  assert.equal(inputs.length, 0, 'the review slot does not add editable inputs')
  const group = find(tree, node => node.props?.['data-dsh-filterer-group'] === 'discovery')
  assert.ok(group)
  const discoveryInputs = collect(group, node => node.type === locked.primitives.Input)
  assert.equal(discoveryInputs.length, 2)
  assert.ok(discoveryInputs.every(node => node.props.disabled === true))
  assert.equal(find(group, node => node.props?.['data-dsh-filterer-keywords-add'] === '1').props.disabled, true)
})

test('auto-discovery provider, model and custom model-error keywords save through their field interactions', async () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      discoveryProvider: '',
      discoveryModel: '',
      discoveryErrorKeywords: ['data_inspection_failed'],
    },
  })
  let tree = h.renderCard()
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
  }
  const discoveryFieldOf = (current, name) => find(current, node => node.props?.['data-dsh-filterer-discovery-field'] === name)
  const inputOf = (current, name) => find(discoveryFieldOf(current, name), node => node.type === h.primitives.Input)
  const keywordsFieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'discoveryErrorKeywords')
  const keywordInputs = current => collect(keywordsFieldOf(current), node => node.type === h.primitives.Input && node.props?.['data-dsh-filterer-keyword-input'] !== undefined)
  const keywordValues = current => keywordInputs(current).map(node => node.props.value)

  const group = find(tree, node => node.props?.['data-dsh-filterer-group'] === 'discovery')
  assert.ok(group)

  // Provider and model are ordinary text rows; blur or Enter trims and saves.
  let providerField = discoveryFieldOf(tree, 'discoveryProvider')
  assert.ok(providerField)
  assert.ok(textOf(providerField).includes('Provider route used for the keyword-extraction call'))
  let providerInput = inputOf(tree, 'discoveryProvider')
  assert.equal(providerInput.props.id, 'test-id-discoveryProvider')
  assert.equal(providerInput.props.value, '')
  assert.equal(providerInput.props.placeholder, 'Auto (xAI/Grok)')
  providerInput.props.onChange({ target: { value: ' scnet ' } })
  tree = h.renderCard()
  inputOf(tree, 'discoveryProvider').props.onBlur()
  await flush()
  same(h.calls.at(-1), ['discoveryProvider', 'scnet'])
  assert.equal(inputOf(h.renderCard(), 'discoveryProvider').props.value, 'scnet')

  let modelInput = inputOf(h.renderCard(), 'discoveryModel')
  assert.ok(discoveryFieldOf(tree, 'discoveryModel'))
  assert.ok(textOf(discoveryFieldOf(tree, 'discoveryModel')).includes('Leave empty to auto-select'))
  assert.equal(modelInput.props.id, 'test-id-discoveryModel')
  assert.equal(modelInput.props.placeholder, 'Auto')
  modelInput.props.onChange({ target: { value: ' deepseek-v4-extract ' } })
  tree = h.renderCard()
  inputOf(tree, 'discoveryModel').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await flush()
  same(h.calls.at(-1), ['discoveryModel', 'deepseek-v4-extract'])
  assert.equal(inputOf(h.renderCard(), 'discoveryModel').props.value, 'deepseek-v4-extract')

  // Escape restores the saved value once the accepted snapshot matches.
  h.snapshot.value = { ...h.snapshot.value, discoveryProvider: 'scnet', discoveryModel: 'deepseek-v4-extract' }
  tree = h.renderCard()
  inputOf(tree, 'discoveryModel').props.onChange({ target: { value: 'unsaved-model' } })
  tree = h.renderCard()
  inputOf(tree, 'discoveryModel').props.onKeyDown({ key: 'Escape', preventDefault() {} })
  tree = h.renderCard()
  assert.equal(inputOf(tree, 'discoveryModel').props.value, 'deepseek-v4-extract')
  assert.equal(h.calls.at(-1)[0], 'discoveryModel')

  // Control characters are rejected inline without writing.
  const callsBeforeInvalid = h.calls.length
  inputOf(tree, 'discoveryProvider').props.onChange({ target: { value: 'bad\u0001route' } })
  tree = h.renderCard()
  inputOf(tree, 'discoveryProvider').props.onBlur()
  await flush()
  assert.equal(h.calls.length, callsBeforeInvalid)
  tree = h.renderCard()
  const providerAgain = discoveryFieldOf(tree, 'discoveryProvider')
  assert.ok(find(providerAgain, node => node.props?.role === 'alert' && textOf(node) === 'Enter a valid value'))
  assert.equal(inputOf(tree, 'discoveryProvider').props['aria-invalid'], true)
  inputOf(tree, 'discoveryProvider').props.onFocus()
  tree = h.renderCard()
  assert.equal(find(discoveryFieldOf(tree, 'discoveryProvider'), node => node.props?.role === 'alert'), undefined)
  inputOf(tree, 'discoveryProvider').props.onChange({ target: { value: 'scnet' } })
  tree = h.renderCard()

  // Custom model-error keywords: edit, add, remove and commit through blur/Enter.
  let keywordsField = keywordsFieldOf(tree)
  assert.ok(keywordsField)
  assert.ok(textOf(keywordsField).includes('case-insensitive substring matching'))
  same(keywordValues(tree), ['data_inspection_failed'])
  assert.equal(keywordInputs(tree)[0].props['aria-label'], 'Custom model error keywords 1')
  keywordInputs(tree)[0].props.onChange({ target: { value: ' data_inspection_failed ' } })
  tree = h.renderCard()
  keywordsFieldOf(tree).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await flush()
  // Same normalized list: no write.
  assert.equal(h.calls.at(-1)[0], 'discoveryModel')

  keywordInputs(tree)[0].props.onChange({ target: { value: 'my-gateway-blocked' } })
  tree = h.renderCard()
  keywordsFieldOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['discoveryErrorKeywords', ['my-gateway-blocked']])

  find(keywordsFieldOf(tree), node => node.props?.['data-dsh-filterer-keywords-add'] === '1').props.onClick()
  tree = h.renderCard()
  same(keywordValues(tree), ['my-gateway-blocked', ''])
  keywordInputs(tree)[1].props.onChange({ target: { value: 'content filter' } })
  tree = h.renderCard()
  keywordsFieldOf(tree).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await flush()
  same(h.calls.at(-1), ['discoveryErrorKeywords', ['my-gateway-blocked', 'content filter']])

  find(keywordsFieldOf(tree), node => node.props?.['data-dsh-filterer-keyword-remove'] === 0).props.onClick()
  tree = h.renderCard()
  same(keywordValues(tree), ['content filter'])
  keywordsFieldOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['discoveryErrorKeywords', ['content filter']])

  find(keywordsFieldOf(tree), node => node.props?.['data-dsh-filterer-keyword-remove'] === 0).props.onClick()
  tree = h.renderCard()
  assert.ok(find(keywordsFieldOf(tree), node => node.props?.['data-dsh-filterer-keywords-empty'] === '1'))
  keywordsFieldOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['discoveryErrorKeywords', []])
})

test('the review system prompt can be edited, saved, restored and shown read-only', async () => {
  const h = mountClient({
    value: { ...DEFAULT_VALUE, discoverySystemPrompt: '' },
  })
  let tree = h.renderCard()
  const fieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'discoverySystemPrompt')
  const editorOf = current => find(current, node => node.type === h.primitives.InlineEditor
    && node.props.label === 'Review system prompt')
  const buttonOf = (current, label) => find(current, node => node.type === h.primitives.Button && textOf(node) === label)
  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
  }
  assert.ok(fieldOf(tree))
  assert.ok(textOf(fieldOf(tree)).includes('System prompt sent to the extraction model for each review call'))
  assert.equal(editorOf(tree).props.value, DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  assert.equal(buttonOf(tree, 'Save review prompt').props.disabled, true)
  assert.equal(buttonOf(tree, 'Restore default review prompt').props.disabled, true)

  editorOf(tree).props.onChange('Custom review system prompt with {literal} braces')
  tree = h.renderCard()
  assert.equal(buttonOf(tree, 'Save review prompt').props.disabled, false)
  buttonOf(tree, 'Save review prompt').props.onClick()
  await flush()
  same(h.calls.at(-1), ['discoverySystemPrompt', 'Custom review system prompt with {literal} braces'])
  h.snapshot.value = { ...h.snapshot.value, discoverySystemPrompt: 'Custom review system prompt with {literal} braces' }
  tree = h.renderCard()
  assert.equal(editorOf(tree).props.value, 'Custom review system prompt with {literal} braces')
  assert.equal(buttonOf(tree, 'Restore default review prompt').props.disabled, false)

  // Esc reverts to the saved effective text.
  editorOf(tree).props.onChange('discard me')
  tree = h.renderCard()
  editorOf(tree).props.onCancel()
  tree = h.renderCard()
  assert.equal(editorOf(tree).props.value, 'Custom review system prompt with {literal} braces')

  // Restoring the default unsets the custom prompt.
  buttonOf(tree, 'Restore default review prompt').props.onClick()
  await flush()
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['discoverySystemPrompt'] }], 3])

  // Saving text identical to the built-in default also clears the custom value.
  const h2 = mountClient({
    value: { ...DEFAULT_VALUE, discoverySystemPrompt: '  Some custom prompt  ' },
  })
  let tree2 = h2.renderCard()
  const editorOf2 = current => find(current, node => node.type === h2.primitives.InlineEditor
    && node.props.label === 'Review system prompt')
  const flush2 = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
  }
  assert.equal(editorOf2(tree2).props.value, 'Some custom prompt')
  editorOf2(tree2).props.onChange(DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  tree2 = h2.renderCard()
  find(tree2, node => node.type === h2.primitives.Button && textOf(node) === 'Save review prompt').props.onClick()
  await flush2()
  same(h2.mutations.at(-1), [[{ op: 'unset', path: ['discoverySystemPrompt'] }], 3])

  // Overridden state shows the marker; read-only shows text instead of an editor.
  h2.snapshot.user = { discoverySystemPrompt: 'Some custom prompt' }
  tree2 = h2.renderCard()
  assert.ok(find(tree2, node => node.type === h2.primitives.Tag && textOf(node) === 'Overridden'))
  h2.snapshot.writable = false
  tree2 = h2.renderCard()
  assert.equal(find(tree2, node => node.type === h2.primitives.InlineEditor
    && node.props.label === 'Review system prompt'), undefined)
  const readOnly = find(tree2, node => node.props?.['data-dsh-filterer-discovery-prompt-text'] === '1')
  assert.ok(readOnly)
  assert.equal(textOf(readOnly), DEFAULT_DISCOVERY_SYSTEM_PROMPT)
  assert.equal(find(tree2, node => node.props?.['data-dsh-filterer-discovery-prompt-save'] === '1').props.disabled, true)
  assert.equal(find(tree2, node => node.props?.['data-dsh-filterer-discovery-prompt-reset'] === '1').props.disabled, true)
})

test('system prompt guidance can be edited, saved and restored to default', async () => {
  const h = mountClient({
    value: { ...DEFAULT_VALUE, sensitiveWords: [], rules: [], addGuidance: true, guidanceText: '' },
  })
  let tree = h.renderCard()
  const editorOf = current => find(current, node => node.type === h.primitives.InlineEditor
    && node.props.label === 'Injected system-prompt text')
  const buttonOf = (current, label) => find(current, node => node.type === h.primitives.Button && textOf(node) === label)
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }
  assert.ok(textOf(tree).includes('Only injected into sessions where filtering is enabled.'))
  const editor = editorOf(tree)
  assert.ok(editor)
  assert.equal(editor.props.value, DEFAULT_GUIDANCE)
  assert.equal(buttonOf(tree, 'Save prompt').props.disabled, true)
  assert.equal(buttonOf(tree, 'Restore default').props.disabled, true)

  editor.props.onChange('Custom guidance with {literal} braces')
  tree = h.renderCard()
  assert.equal(buttonOf(tree, 'Save prompt').props.disabled, false)
  buttonOf(tree, 'Save prompt').props.onClick()
  await flush()
  same(h.calls.at(-1), ['guidanceText', 'Custom guidance with {literal} braces'])
  h.snapshot.value = { ...h.snapshot.value, guidanceText: 'Custom guidance with {literal} braces' }
  tree = h.renderCard()
  assert.equal(editorOf(tree).props.value, 'Custom guidance with {literal} braces')
  assert.equal(buttonOf(tree, 'Restore default').props.disabled, false)

  editorOf(tree).props.onChange('discard me')
  tree = h.renderCard()
  editorOf(tree).props.onCancel()
  tree = h.renderCard()
  assert.equal(editorOf(tree).props.value, 'Custom guidance with {literal} braces')

  buttonOf(tree, 'Restore default').props.onClick()
  await flush()
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['guidanceText'] }], 3])
})

test('saving the built-in guidance text clears a custom override', async () => {
  const h = mountClient({
    value: { ...DEFAULT_VALUE, sensitiveWords: [], rules: [], guidanceText: '  My custom prompt  ' },
  })
  let tree = h.renderCard()
  const editorOf = current => find(current, node => node.type === h.primitives.InlineEditor
    && node.props.label === 'Injected system-prompt text')
  assert.equal(editorOf(tree).props.value, 'My custom prompt')
  editorOf(tree).props.onChange(DEFAULT_GUIDANCE)
  tree = h.renderCard()
  const save = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save prompt')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['guidanceText'] }], 3])
})

test('loading, unavailable and read-only profiles render the primitive states', () => {
  const h = mountClient({ status: 'loading', value: { ...DEFAULT_VALUE, rules: [] } })
  let tree = h.renderCard()
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-dsh-filterer-config'], '1')
  assert.equal(find(tree, node => node.type === h.primitives.SettingsForm), undefined)
  const loading = find(tree, node => node.props?.role === 'status')
  assert.ok(loading)
  assert.equal(textOf(loading), 'Loading configuration…')

  h.snapshot.status = 'unavailable'
  assert.equal(h.renderCard(), null)

  h.snapshot.status = 'ready'
  h.snapshot.writable = false
  tree = h.renderCard()
  assert.equal(find(tree, node => node.type === h.primitives.SettingsForm), undefined)
  assert.ok(textOf(tree).includes('This profile is read-only.'))
  const switches = collect(tree, node => node.type === h.primitives.Switch)
  assert.equal(switches.length, 7)
  assert.ok(switches.every(node => node.props.disabled === true))
  assert.equal(find(tree, node => node.type === h.primitives.InlineEditor), undefined)
  const readOnlyGuidance = find(tree, node => node.props?.['data-dsh-filterer-guidance-text'] === '1')
  assert.ok(readOnlyGuidance)
  assert.equal(textOf(readOnlyGuidance), DEFAULT_GUIDANCE)
  const codeBlocks = collect(tree, node => node.type === h.primitives.CodeBlock)
  assert.ok(codeBlocks.some(node => node.props.code.includes('EXAMPLE_SECRET_ABCD1234')))
  const buttons = collect(tree, node => node.type === h.primitives.Button)
  assert.ok(buttons.length > 0)
  assert.ok(buttons.every(node => node.props.disabled === true))
  const inputs = collect(tree, node => node.type === h.primitives.Input)
  assert.ok(inputs.length > 0)
  assert.ok(inputs.every(node => node.props.disabled === true))
  const vaultInput = find(tree, node => node.type === h.primitives.Input && node.props.id === 'test-id-vault')
  const stateInput = find(tree, node => node.type === h.primitives.Input && node.props.id === 'test-id-state')
  assert.ok(vaultInput)
  assert.ok(stateInput)
  assert.equal(vaultInput.props.disabled, true)
  assert.equal(stateInput.props.disabled, true)
  assert.equal(vaultInput.props.className, 'dsh-filterer-path-input dsh-filterer-path-disabled')
  assert.equal(stateInput.props.className, 'dsh-filterer-path-input dsh-filterer-path-disabled')
})

test('sensitive words and paths save automatically on blur, Enter and reset', async () => {
  const h = mountClient()
  let tree = h.renderCard()
  const wordsFieldOf = (current) => find(current, node => node.props?.['data-dsh-filterer-field'] === 'sensitiveWords')
  const wordsWrapperOf = (current) => find(current, node => node.props?.['data-dsh-filterer-words'] === '1')
  const pathWrapperOf = (current, field) => find(current, node => node.props?.['data-dsh-filterer-path'] === field)
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  const wordsField = wordsFieldOf(tree)
  assert.ok(wordsField)
  assert.ok(textOf(wordsField).includes('One word per field. They are replaced wherever they occur in a request content field; changes save automatically.'))
  const wordInputsOf = current => collect(current, node => node.type === h.primitives.Input && node.props.className === 'dsh-filterer-list-control')
  let wordInputs = wordInputsOf(wordsField)
  assert.equal(wordInputs.length, 1)
  assert.equal(wordInputs[0].props.value, 'SECRET')
  assert.equal(wordInputs[0].props['aria-label'], 'Sensitive words 1')
  assert.equal(find(wordsField, node => node.type === h.primitives.Tag), undefined)

  // Typing then leaving the field writes the list without a save button.
  wordInputs[0].props.onChange({ target: { value: 'SECRET2' } })
  tree = h.renderCard()
  wordsWrapperOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['sensitiveWords', ['SECRET2']])

  // Add and remove are list edits; leaving the field persists the normalized list.
  const addWord = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && textOf(node) === 'Add word')
  assert.ok(addWord)
  addWord.props.onClick()
  tree = h.renderCard()
  wordInputs = wordInputsOf(wordsFieldOf(tree))
  assert.equal(wordInputs.length, 2)
  assert.equal(wordInputs[1].props.value, '')
  wordInputs[1].props.onChange({ target: { value: 'TOKEN' } })
  tree = h.renderCard()
  wordsWrapperOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['sensitiveWords', ['SECRET2', 'TOKEN']])

  const removeWord = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && node.props['aria-label'] === 'Remove word 1')
  assert.ok(removeWord)
  removeWord.props.onClick()
  tree = h.renderCard()
  wordsWrapperOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['sensitiveWords', ['TOKEN']])

  // The reset control unsets the user layer and restores the composition value.
  h.snapshot.user = { sensitiveWords: ['TOKEN'] }
  tree = h.renderCard()
  const badge = find(wordsFieldOf(tree), node => node.type === h.primitives.Tag)
  assert.ok(badge)
  assert.equal(textOf(badge), 'Overridden')
  const resetWords = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && textOf(node) === 'Reset to default')
  assert.ok(resetWords)
  resetWords.props.onClick()
  await flush()
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['sensitiveWords'] }], 3])
  tree = h.renderCard()
  assert.equal(wordInputsOf(wordsFieldOf(tree))[0].props.value, '')

  // Path fields are compact two-column rows with native Inputs: label + help on
  // the left, input on the right. They write on blur and Enter, revert on Escape,
  // reject control characters inline and unset when emptied.
  h.snapshot.user = {}
  tree = h.renderCard()
  const pathInputsOf = (current) => ({
    vault: find(current, node => node.type === h.primitives.Input && node.props.id === 'test-id-vault'),
    state: find(current, node => node.type === h.primitives.Input && node.props.id === 'test-id-state'),
  })
  let pathInputs = pathInputsOf(tree)
  assert.ok(pathInputs.vault)
  assert.ok(pathInputs.state)
  assert.equal(pathInputs.vault.props.value, '')
  assert.equal(pathInputs.vault.props.placeholder, 'Profile data directory')
  assert.equal(pathInputs.vault.props.disabled, false)
  assert.equal(pathInputs.vault.props['aria-invalid'], undefined)
  assert.equal(pathInputs.vault.props['aria-describedby'], 'test-id-vault-help')
  assert.equal(pathInputs.vault.props.className, 'dsh-filterer-path-input')
  assert.equal(pathInputs.state.props.value, '')
  assert.equal(pathInputs.state.props.placeholder, 'Profile data directory')
  assert.equal(pathInputs.state.props.className, 'dsh-filterer-path-input')

  const vaultRow = pathWrapperOf(tree, 'vaultPath')
  assert.equal(vaultRow.props.className, 'dsh-filterer-path-field')
  const vaultLabel = find(vaultRow, node => node.type === 'label')
  assert.ok(vaultLabel)
  assert.equal(vaultLabel.props.htmlFor, 'test-id-vault')
  assert.equal(textOf(vaultLabel), 'Vault file path')
  assert.ok(textOf(vaultRow).includes('Leave empty to use the profile data directory. Changes save automatically and restart the plugin.'))
  const stateRow = pathWrapperOf(tree, 'statePath')
  const stateLabel = find(stateRow, node => node.type === 'label')
  assert.ok(stateLabel)
  assert.equal(stateLabel.props.htmlFor, 'test-id-state')
  assert.equal(textOf(stateLabel), 'Session/workspace state file path')

  // Blur commits the trimmed path through form.set.
  pathInputs.vault.props.onChange({ target: { value: '  /vault.json  ' } })
  tree = h.renderCard()
  pathInputsOf(tree).vault.props.onBlur()
  await flush()
  same(h.calls.at(-1), ['vaultPath', '/vault.json'])
  assert.equal(pathInputsOf(h.renderCard()).vault.props.value, '/vault.json')

  // Enter prevents the default and commits the trimmed draft.
  pathInputsOf(tree).vault.props.onChange({ target: { value: '/vault-enter.json' } })
  tree = h.renderCard()
  let prevented = false
  pathInputsOf(tree).vault.props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true } })
  await flush()
  assert.equal(prevented, true)
  same(h.calls.at(-1), ['vaultPath', '/vault-enter.json'])
  assert.equal(pathInputsOf(h.renderCard()).vault.props.value, '/vault-enter.json')
  // The host pushes the accepted value back into the configuration snapshot.
  h.snapshot.value = { ...h.snapshot.value, vaultPath: '/vault-enter.json' }

  // A control character is rejected on commit: inline error, invalid border,
  // no write, draft kept. Escape restores the accepted value and clears it.
  const callCount = h.calls.length
  pathInputsOf(tree).vault.props.onChange({ target: { value: '/tmp/ignored\u0000.json' } })
  tree = h.renderCard()
  pathInputsOf(tree).vault.props.onBlur()
  tree = h.renderCard()
  assert.equal(h.calls.length, callCount, 'an invalid path is not written')
  assert.equal(pathInputsOf(tree).vault.props.value, '/tmp/ignored\u0000.json')
  assert.equal(pathInputsOf(tree).vault.props['aria-invalid'], true)
  assert.equal(pathInputsOf(tree).vault.props.className, 'dsh-filterer-path-input dsh-filterer-path-invalid')
  assert.equal(pathInputsOf(tree).vault.props['aria-describedby'], 'test-id-vault-help test-id-vault-error')
  const inlineError = find(pathWrapperOf(tree, 'vaultPath'), node => node.type === 'p' && node.props?.role === 'alert')
  assert.ok(inlineError)
  assert.equal(inlineError.props.id, 'test-id-vault-error')
  assert.equal(inlineError.props.className, 'dsh-filterer-field-error')
  assert.equal(textOf(inlineError), 'Enter a valid value')
  let escapePrevented = false
  pathInputsOf(tree).vault.props.onKeyDown({ key: 'Escape', preventDefault() { escapePrevented = true } })
  tree = h.renderCard()
  assert.equal(escapePrevented, true)
  assert.equal(pathInputsOf(tree).vault.props.value, '/vault-enter.json')
  assert.equal(pathInputsOf(tree).vault.props['aria-invalid'], undefined)
  assert.equal(pathInputsOf(tree).vault.props.className, 'dsh-filterer-path-input')
  assert.equal(pathInputsOf(tree).vault.props['aria-describedby'], 'test-id-vault-help')
  assert.ok(!textOf(pathWrapperOf(tree, 'vaultPath')).includes('Enter a valid value'))

  // Focusing an invalid field clears its error; a valid edit saves on blur.
  pathInputsOf(tree).vault.props.onChange({ target: { value: '/tmp/ignored\u0000.json' } })
  tree = h.renderCard()
  pathInputsOf(tree).vault.props.onBlur()
  tree = h.renderCard()
  assert.equal(pathInputsOf(tree).vault.props['aria-invalid'], true)
  pathInputsOf(tree).vault.props.onFocus()
  tree = h.renderCard()
  assert.equal(pathInputsOf(tree).vault.props['aria-invalid'], undefined)
  assert.equal(pathInputsOf(tree).vault.props.className, 'dsh-filterer-path-input')
  pathInputsOf(tree).vault.props.onChange({ target: { value: '/vault-final.json' } })
  tree = h.renderCard()
  pathInputsOf(tree).vault.props.onBlur()
  await flush()
  same(h.calls.at(-1), ['vaultPath', '/vault-final.json'])

  // While a path write crosses the wire both path inputs are disabled.
  let resolveSet
  h.form.set = (key, value) => {
    h.calls.push([key, value])
    return new Promise((resolve) => { resolveSet = resolve })
  }
  pathInputsOf(tree).state.props.onChange({ target: { value: '/state.json' } })
  tree = h.renderCard()
  pathInputsOf(tree).state.props.onBlur()
  tree = h.renderCard()
  assert.equal(pathInputsOf(tree).vault.props.disabled, true)
  assert.equal(pathInputsOf(tree).state.props.disabled, true)
  assert.equal(pathInputsOf(tree).state.props.className, 'dsh-filterer-path-input dsh-filterer-path-disabled')
  resolveSet(true)
  await flush()
  same(h.calls.at(-1), ['statePath', '/state.json'])
  tree = h.renderCard()
  assert.equal(pathInputsOf(tree).vault.props.disabled, false)
  assert.equal(pathInputsOf(tree).state.props.disabled, false)
  assert.equal(pathInputsOf(tree).state.props.value, '/state.json')

  // An accepted empty draft unsets the field (restores the default) and the
  // input falls back to the accepted empty value.
  const beforeUnset = h.mutations.length
  pathInputsOf(tree).vault.props.onChange({ target: { value: '   ' } })
  tree = h.renderCard()
  pathInputsOf(tree).vault.props.onBlur()
  await flush()
  assert.equal(h.mutations.length, beforeUnset + 1)
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['vaultPath'] }], 3])
  assert.equal(pathInputsOf(h.renderCard()).vault.props.value, '')
})

test('sensitive words search filters rows and keeps hidden drafts on save', async () => {
  const h = mountClient({
    value: { ...DEFAULT_VALUE, sensitiveWords: ['Alpha', 'Beta', 'alphabet', 'Delta', 'Alpha Two'], rules: [] },
  })
  let tree = h.renderCard()
  const wordsFieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'sensitiveWords')
  const wordsWrapperOf = current => find(current, node => node.props?.['data-dsh-filterer-words'] === '1')
  const searchOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-search'] === '1')
  const rowsOf = current => collect(wordsFieldOf(current), node => typeof node.props?.['data-word-index'] === 'number')
  const inputsOf = current => collect(wordsFieldOf(current), node => node.type === h.primitives.Input && node.props.className === 'dsh-filterer-list-control')
  const summaryOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-summary'] === '1')
  const clearOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-clear'] === '1')
  const pagerOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-pager'] === '1')
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  const search = searchOf(tree)
  assert.ok(search)
  assert.equal(search.props.type, 'search')
  assert.equal(search.props.value, '')
  assert.equal(search.props.placeholder, 'Search sensitive words')
  assert.equal(search.props['aria-label'], 'Search sensitive words')
  assert.equal(search.props['aria-describedby'], 'test-id-words-help')
  assert.equal(search.props.className, 'dsh-filterer-words-search')
  assert.equal(search.props.disabled, false)
  assert.equal(rowsOf(tree).length, 5)
  assert.equal(summaryOf(tree), undefined)
  assert.equal(clearOf(tree), undefined)
  assert.equal(pagerOf(tree), undefined)

  // Case-insensitive substring search keeps the underlying row indices.
  search.props.onChange({ target: { value: 'alpha' } })
  tree = h.renderCard()
  same(rowsOf(tree).map(node => node.props['data-word-index']), [0, 2, 4])
  same(inputsOf(tree).map(node => node.props.value), ['Alpha', 'alphabet', 'Alpha Two'])
  assert.ok(summaryOf(tree))
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–3 of 3')
  assert.ok(clearOf(tree))
  assert.equal(textOf(clearOf(tree)), 'Clear search')
  assert.equal(pagerOf(tree), undefined)

  // Editing a filtered row updates its real index; hidden drafts survive the save.
  inputsOf(tree)[2].props.onChange({ target: { value: 'Alpha Three' } })
  tree = h.renderCard()
  same(inputsOf(tree).map(node => node.props.value), ['Alpha', 'alphabet', 'Alpha Three'])
  wordsWrapperOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['sensitiveWords', ['Alpha', 'Beta', 'alphabet', 'Delta', 'Alpha Three']])

  // Matching trims the query and ignores case; a miss renders the empty state.
  searchOf(tree).props.onChange({ target: { value: '  BETA  ' } })
  tree = h.renderCard()
  same(inputsOf(tree).map(node => node.props.value), ['Beta'])
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–1 of 1')
  searchOf(tree).props.onChange({ target: { value: 'missing' } })
  tree = h.renderCard()
  assert.equal(rowsOf(tree).length, 0)
  assert.equal(inputsOf(tree).length, 0)
  assert.equal(summaryOf(tree), undefined)
  const empty = find(wordsFieldOf(tree), node => node.props?.['data-dsh-filterer-words-empty'] === '1')
  assert.ok(empty)
  assert.equal(textOf(empty), 'No sensitive words match this search.')

  // Clear search restores the whole list.
  clearOf(tree).props.onClick()
  tree = h.renderCard()
  assert.equal(searchOf(tree).props.value, '')
  assert.equal(rowsOf(tree).length, 5)
  assert.equal(summaryOf(tree), undefined)
  assert.equal(clearOf(tree), undefined)

  // Escape clears a non-empty search without touching the rows.
  searchOf(tree).props.onChange({ target: { value: 'delta' } })
  tree = h.renderCard()
  let prevented = false
  searchOf(tree).props.onKeyDown({ key: 'Escape', preventDefault() { prevented = true } })
  tree = h.renderCard()
  assert.equal(prevented, true)
  assert.equal(searchOf(tree).props.value, '')
  assert.equal(rowsOf(tree).length, 5)
  same(inputsOf(tree).map(node => node.props.value), ['Alpha', 'Beta', 'alphabet', 'Delta', 'Alpha Three'])

  // A row being edited stays visible even if its text stops matching; it
  // leaves the filtered view once focus moves away.
  searchOf(tree).props.onChange({ target: { value: 'delta' } })
  tree = h.renderCard()
  same(inputsOf(tree).map(node => node.props.value), ['Delta'])
  rowsOf(tree)[0].props.onFocus()
  tree = h.renderCard()
  inputsOf(tree)[0].props.onChange({ target: { value: 'omega' } })
  tree = h.renderCard()
  same(inputsOf(tree).map(node => node.props.value), ['omega'])
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–1 of 1')
  wordsFieldOf(tree).props.onBlur()
  tree = h.renderCard()
  assert.equal(rowsOf(tree).length, 0)
  assert.ok(find(wordsFieldOf(tree), node => node.props?.['data-dsh-filterer-words-empty'] === '1'))
})

test('sensitive words paginate ten rows per page and keep row indices stable', async () => {
  const words = Array.from({ length: 25 }, (_, index) => `word-${String(index + 1).padStart(2, '0')}`)
  const h = mountClient({ value: { ...DEFAULT_VALUE, sensitiveWords: words, rules: [] } })
  let tree = h.renderCard()
  const wordsFieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'sensitiveWords')
  const wordsWrapperOf = current => find(current, node => node.props?.['data-dsh-filterer-words'] === '1')
  const rowsOf = current => collect(wordsFieldOf(current), node => typeof node.props?.['data-word-index'] === 'number')
  const inputsOf = current => collect(wordsFieldOf(current), node => node.type === h.primitives.Input && node.props.className === 'dsh-filterer-list-control')
  const summaryOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-summary'] === '1')
  const pageOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-page'] === '1')
  const prevOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-prev'] === '1')
  const nextOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-next'] === '1')
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  let rows = rowsOf(tree)
  assert.equal(rows.length, 10)
  assert.equal(rows[0].props['data-word-index'], 0)
  assert.equal(rows[9].props['data-word-index'], 9)
  same(inputsOf(tree).map(node => node.props.value), words.slice(0, 10))
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–10 of 25')
  assert.equal(textOf(pageOf(tree)), 'Page 1 of 3')
  assert.equal(textOf(prevOf(tree)), 'Previous page')
  assert.equal(textOf(nextOf(tree)), 'Next page')
  assert.equal(prevOf(tree).props.disabled, true)
  assert.equal(nextOf(tree).props.disabled, false)

  nextOf(tree).props.onClick()
  tree = h.renderCard()
  rows = rowsOf(tree)
  same(rows.map(node => node.props['data-word-index']), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19])
  same(inputsOf(tree).map(node => node.props.value), words.slice(10, 20))
  assert.equal(textOf(summaryOf(tree)), 'Showing 11–20 of 25')
  assert.equal(textOf(pageOf(tree)), 'Page 2 of 3')
  assert.equal(prevOf(tree).props.disabled, false)
  assert.equal(nextOf(tree).props.disabled, false)
  assert.equal(inputsOf(tree)[0].props['aria-label'], 'Sensitive words 11')

  nextOf(tree).props.onClick()
  tree = h.renderCard()
  rows = rowsOf(tree)
  same(rows.map(node => node.props['data-word-index']), [20, 21, 22, 23, 24])
  assert.equal(textOf(summaryOf(tree)), 'Showing 21–25 of 25')
  assert.equal(textOf(pageOf(tree)), 'Page 3 of 3')
  assert.equal(nextOf(tree).props.disabled, true)
  prevOf(tree).props.onClick()
  tree = h.renderCard()
  assert.equal(textOf(pageOf(tree)), 'Page 2 of 3')

  // Editing on page 2 writes the underlying row, not the first row of the list.
  inputsOf(tree)[0].props.onChange({ target: { value: 'changed-11' } })
  tree = h.renderCard()
  wordsWrapperOf(tree).props.onBlur()
  await flush()
  const saved = h.calls.at(-1)
  assert.equal(saved[0], 'sensitiveWords')
  assert.equal(saved[1].length, 25)
  assert.equal(saved[1][0], 'word-01')
  assert.equal(saved[1][10], 'changed-11')
  assert.equal(saved[1][24], 'word-25')

  // Removing the first row on page 2 shifts only the underlying list.
  const removeFirst = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && node.props['aria-label'] === 'Remove word 11')
  assert.ok(removeFirst)
  removeFirst.props.onClick()
  tree = h.renderCard()
  rows = rowsOf(tree)
  assert.equal(rows.length, 10)
  same(rows.map(node => node.props['data-word-index']).slice(0, 2), [10, 11])
  same(inputsOf(tree).map(node => node.props.value).slice(0, 2), ['word-12', 'word-13'])
  assert.equal(textOf(summaryOf(tree)), 'Showing 11–20 of 24')
  assert.equal(textOf(pageOf(tree)), 'Page 2 of 3')

  // Deleting the last rows of the last page clamps the view to the new last page.
  nextOf(tree).props.onClick()
  tree = h.renderCard()
  assert.equal(textOf(pageOf(tree)), 'Page 3 of 3')
  for (let remaining = 4; remaining > 0; remaining -= 1) {
    const lastRow = rowsOf(tree).at(-1)
    assert.ok(lastRow)
    const remove = find(lastRow, node => node.type === h.primitives.Button && typeof node.props['aria-label'] === 'string' && node.props['aria-label'].startsWith('Remove word '))
    assert.ok(remove)
    remove.props.onClick()
    tree = h.renderCard()
  }
  rows = rowsOf(tree)
  assert.equal(rows.length, 10)
  assert.equal(rows[0].props['data-word-index'], 10)
  assert.equal(textOf(summaryOf(tree)), 'Showing 11–20 of 20')
  assert.equal(textOf(pageOf(tree)), 'Page 2 of 2')
  assert.equal(nextOf(tree).props.disabled, true)
  assert.equal(prevOf(tree).props.disabled, false)

  // Adding a word jumps to the page containing the new blank row.
  const addWord = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && textOf(node) === 'Add word')
  assert.ok(addWord)
  addWord.props.onClick()
  tree = h.renderCard()
  rows = rowsOf(tree)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].props['data-word-index'], 20)
  same(inputsOf(tree).map(node => node.props.value), [''])
  assert.equal(textOf(summaryOf(tree)), 'Showing 21–21 of 21')
  assert.equal(textOf(pageOf(tree)), 'Page 3 of 3')
  assert.equal(prevOf(tree).props.disabled, false)
  assert.equal(nextOf(tree).props.disabled, true)
})

test('sensitive words search paginates matches and adding a word clears the search', () => {
  const words = Array.from({ length: 30 }, (_, index) => `secret-${index + 1}`)
  const h = mountClient({ value: { ...DEFAULT_VALUE, sensitiveWords: words, rules: [] } })
  let tree = h.renderCard()
  const wordsFieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'sensitiveWords')
  const searchOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-search'] === '1')
  const rowsOf = current => collect(wordsFieldOf(current), node => typeof node.props?.['data-word-index'] === 'number')
  const inputsOf = current => collect(wordsFieldOf(current), node => node.type === h.primitives.Input && node.props.className === 'dsh-filterer-list-control')
  const summaryOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-summary'] === '1')
  const pageOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-page'] === '1')
  const prevOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-prev'] === '1')
  const nextOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-next'] === '1')
  const clearOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-clear'] === '1')

  searchOf(tree).props.onChange({ target: { value: 'secret-2' } })
  tree = h.renderCard()
  assert.equal(rowsOf(tree).length, 10)
  assert.equal(rowsOf(tree)[0].props['data-word-index'], 1)
  assert.equal(rowsOf(tree)[1].props['data-word-index'], 19)
  assert.equal(inputsOf(tree)[0].props.value, 'secret-2')
  assert.equal(inputsOf(tree)[0].props['aria-label'], 'Sensitive words 2')
  assert.equal(inputsOf(tree)[1].props['aria-label'], 'Sensitive words 20')
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–10 of 11')
  assert.equal(textOf(pageOf(tree)), 'Page 1 of 2')
  assert.equal(nextOf(tree).props.disabled, false)

  nextOf(tree).props.onClick()
  tree = h.renderCard()
  assert.equal(textOf(summaryOf(tree)), 'Showing 11–11 of 11')
  assert.equal(textOf(pageOf(tree)), 'Page 2 of 2')
  assert.equal(rowsOf(tree).length, 1)
  assert.equal(rowsOf(tree)[0].props['data-word-index'], 28)
  assert.equal(inputsOf(tree)[0].props.value, 'secret-29')
  assert.equal(nextOf(tree).props.disabled, true)

  // Adding from a filtered page clears the filter and shows the new blank row.
  const addWord = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && textOf(node) === 'Add word')
  assert.ok(addWord)
  addWord.props.onClick()
  tree = h.renderCard()
  assert.equal(searchOf(tree).props.value, '')
  assert.equal(clearOf(tree), undefined)
  assert.equal(rowsOf(tree).length, 1)
  assert.equal(rowsOf(tree)[0].props['data-word-index'], 30)
  assert.equal(inputsOf(tree)[0].props.value, '')
  assert.equal(textOf(summaryOf(tree)), 'Showing 31–31 of 31')
  assert.equal(textOf(pageOf(tree)), 'Page 4 of 4')
  assert.equal(prevOf(tree).props.disabled, false)
  assert.equal(nextOf(tree).props.disabled, true)
})

test('removing filtered words and resetting or importing clears search and pagination', async () => {
  const words = Array.from({ length: 12 }, (_, index) => `item-${String(index + 1).padStart(2, '0')}`)
  const h = mountClient({
    value: { ...DEFAULT_VALUE, sensitiveWords: words, rules: [] },
    user: { sensitiveWords: words },
  })
  let tree = h.renderCard()
  const wordsFieldOf = current => find(current, node => node.props?.['data-dsh-filterer-field'] === 'sensitiveWords')
  const wordsWrapperOf = current => find(current, node => node.props?.['data-dsh-filterer-words'] === '1')
  const searchOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-search'] === '1')
  const rowsOf = current => collect(wordsFieldOf(current), node => typeof node.props?.['data-word-index'] === 'number')
  const inputsOf = current => collect(wordsFieldOf(current), node => node.type === h.primitives.Input && node.props.className === 'dsh-filterer-list-control')
  const summaryOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-summary'] === '1')
  const pageOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-page'] === '1')
  const pagerOf = current => find(wordsFieldOf(current), node => node.props?.['data-dsh-filterer-words-pager'] === '1')
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }

  searchOf(tree).props.onChange({ target: { value: 'item-1' } })
  tree = h.renderCard()
  same(rowsOf(tree).map(node => node.props['data-word-index']), [9, 10, 11])
  same(inputsOf(tree).map(node => node.props.value), ['item-10', 'item-11', 'item-12'])
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–3 of 3')
  assert.equal(pagerOf(tree), undefined)

  // Removing from a filtered view deletes the real row, not the displayed slot.
  const removeTen = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && node.props['aria-label'] === 'Remove word 10')
  assert.ok(removeTen)
  removeTen.props.onClick()
  tree = h.renderCard()
  same(rowsOf(tree).map(node => node.props['data-word-index']), [9, 10])
  same(inputsOf(tree).map(node => node.props.value), ['item-11', 'item-12'])
  wordsWrapperOf(tree).props.onBlur()
  await flush()
  same(h.calls.at(-1), ['sensitiveWords', ['item-01', 'item-02', 'item-03', 'item-04', 'item-05', 'item-06', 'item-07', 'item-08', 'item-09', 'item-11', 'item-12']])

  // Reset clears the search and page state along with the user layer.
  const resetWords = find(wordsFieldOf(tree), node => node.type === h.primitives.Button && textOf(node) === 'Reset to default')
  assert.ok(resetWords)
  resetWords.props.onClick()
  await flush()
  same(h.mutations.at(-1), [[{ op: 'unset', path: ['sensitiveWords'] }], 3])
  tree = h.renderCard()
  assert.equal(searchOf(tree).props.value, '')
  assert.equal(pagerOf(tree), undefined)
  assert.equal(rowsOf(tree).length, 1)
  same(inputsOf(tree).map(node => node.props.value), [''])

  // Import also clears an active search and returns to the first page.
  searchOf(tree).props.onChange({ target: { value: 'item' } })
  tree = h.renderCard()
  assert.equal(rowsOf(tree).length, 0)
  const importedWords = Array.from({ length: 12 }, (_, index) => `imported-${String(index + 1).padStart(2, '0')}`)
  const payload = { format: 'dsh-filterer', version: 1, sensitiveWords: importedWords, exampleRule: false, rules: [] }
  const importInput = find(tree, node => node.props?.['data-dsh-filterer-import-input'] === '1')
  importInput.props.onChange({
    target: {
      files: [{ size: 1000, text: async () => JSON.stringify(payload) }],
      value: '',
    },
  })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  tree = h.renderCard()
  const confirm = find(tree, node => node.props?.['data-dsh-filterer-import-confirm'] === '1')
  assert.ok(confirm)
  const confirmButton = find(confirm, node => node.type === h.primitives.Button && textOf(node) === 'Replace and import')
  assert.ok(confirmButton)
  confirmButton.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  tree = h.renderCard()
  assert.equal(searchOf(tree).props.value, '')
  assert.equal(rowsOf(tree).length, 10)
  assert.equal(rowsOf(tree)[0].props['data-word-index'], 0)
  same(inputsOf(tree).map(node => node.props.value), importedWords.slice(0, 10))
  assert.equal(textOf(summaryOf(tree)), 'Showing 1–10 of 12')
  assert.equal(textOf(pageOf(tree)), 'Page 1 of 2')
  assert.ok(pagerOf(tree))
})

test('removed label and marker fields are not rendered', () => {
  const h = mountClient()
  const tree = h.renderCard()
  const inputIds = collect(tree, node => node.type === h.primitives.Input).map(node => node.props.id)
  assert.equal(inputIds.includes('test-id-word-label'), false)
  assert.equal(inputIds.includes('test-id-token-marker'), false)
  const inputs = collect(tree, node => node.type === h.primitives.Input)
  assert.equal(inputs.some(node => typeof node.props['aria-label'] === 'string' && node.props['aria-label'].startsWith('Placeholder label ')), false)
})

test('export downloads sensitive words and rules as JSON', async () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      sensitiveWords: ['SECRET', 'SECRET', ' internal '],
      exampleRule: true,
      rules: [{
        id: 'emp',
        enabled: true,
        name: 'emp',
        pattern: 'EMP-\\d+',
        flags: 'g',
        group: 1,
        priority: 60,
        exclude: ['PUBLIC'],
      }],
    },
  })
  let tree = h.renderCard()
  const search = find(tree, node => node.props?.['data-dsh-filterer-words-search'] === '1')
  assert.ok(search)
  search.props.onChange({ target: { value: 'internal' } })
  tree = h.renderCard()
  assert.equal(collect(tree, node => typeof node.props?.['data-word-index'] === 'number').length, 1)
  const exportButton = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Export')
  assert.ok(exportButton)
  const originalCreate = URL.createObjectURL
  const originalRevoke = URL.revokeObjectURL
  const originalSetTimeout = globalThis.setTimeout
  const originalDocument = globalThis.document
  let capturedBlob
  let capturedAnchor
  URL.createObjectURL = blob => {
    capturedBlob = blob
    return 'blob:test'
  }
  URL.revokeObjectURL = () => {}
  globalThis.setTimeout = (callback) => {
    callback()
    return 0
  }
  globalThis.document = {
    createElement(tag) {
      capturedAnchor = { tag, href: '', download: '', rel: '', click() {} }
      return capturedAnchor
    },
  }
  try {
    exportButton.props.onClick()
    tree = h.renderCard()
    assert.ok(capturedBlob)
    const payload = JSON.parse(await capturedBlob.text())
    same(payload.format, 'dsh-filterer')
    same(payload.version, 1)
    same(payload.sensitiveWords, ['SECRET', 'internal'])
    same(payload.exampleRule, true)
    same(payload.rules, [{
      id: 'emp',
      enabled: true,
      pattern: 'EMP-\\d+',
      name: 'emp',
      flags: 'g',
      group: 1,
      priority: 60,
      exclude: ['PUBLIC'],
    }])
    assert.match(capturedAnchor.download, /^dsh-filterer-.*\.json$/)
    assert.ok(textOf(tree).includes('Sensitive words and rules exported.'))
  } finally {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    globalThis.setTimeout = originalSetTimeout
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})

test('import replaces sensitive words and rules after confirmation', async () => {
  const h = mountClient({
    value: { ...DEFAULT_VALUE, sensitiveWords: [], rules: [], exampleRule: false },
    revision: 7,
  })
  let tree = h.renderCard()
  const input = find(tree, node => node.props?.['data-dsh-filterer-import-input'] === '1')
  assert.ok(input)
  const payload = {
    format: 'dsh-filterer',
    version: 1,
    sensitiveWords: [' Alpha ', 'Beta', 'Alpha', ''],
    exampleRule: true,
    rules: [
      {
        id: 'new-rule',
        enabled: true,
        pattern: 'TOKEN-\\d+',
        flags: 'g',
        name: 'token',
        group: 1,
        priority: 70,
        exclude: ['PUBLIC'],
      },
      { id: 'example-placeholder', enabled: false, pattern: 'X\\d+', flags: 'g' },
    ],
  }
  input.props.onChange({
    target: {
      files: [{ size: 1000, text: async () => JSON.stringify(payload) }],
      value: '',
    },
  })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  tree = h.renderCard()
  const confirm = find(tree, node => node.props?.['data-dsh-filterer-import-confirm'] === '1')
  assert.ok(confirm)
  assert.ok(textOf(confirm).includes('Values already protected in existing sessions keep their IDs'))
  const confirmButton = find(confirm, node => node.type === h.primitives.Button && textOf(node) === 'Replace and import')
  assert.ok(confirmButton)
  confirmButton.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(h.mutations.length, 1)
  same(h.mutations[0], [[
    { op: 'set', path: ['sensitiveWords'], value: ['Alpha', 'Beta'] },
    {
      op: 'set',
      path: ['rules'],
      value: [
        {
          id: 'new-rule',
          enabled: true,
          pattern: 'TOKEN-\\d+',
          name: 'token',
          flags: 'g',
          group: 1,
          priority: 70,
          exclude: ['PUBLIC'],
        },
        { id: 'example-placeholder-2', enabled: false, pattern: 'X\\d+', flags: 'g' },
      ],
    },
    { op: 'set', path: ['exampleRule'], value: true },
  ], 7])
  tree = h.renderCard()
  const wordsField = find(tree, node => node.props?.['data-dsh-filterer-words'] === '1')
  const words = collect(wordsField, node => node.type === h.primitives.Input && node.props.className === 'dsh-filterer-list-control').map(node => node.props.value)
  same(words, ['Alpha', 'Beta'])
  assert.ok(textOf(tree).includes('Sensitive words and rules imported.'))
})

test('import rejects invalid files and export blocks invalid draft rules', async () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      rules: [{ id: 'broken', enabled: true, pattern: '(', flags: 'g' }],
    },
  })
  let tree = h.renderCard()
  const input = find(tree, node => node.props?.['data-dsh-filterer-import-input'] === '1')
  assert.ok(input)
  input.props.onChange({
    target: {
      files: [{ size: 10, text: async () => '{not json' }],
      value: '',
    },
  })
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  tree = h.renderCard()
  const invalid = find(tree, node => node.props?.['data-dsh-filterer-io-message'] === 'io.invalid')
  assert.ok(invalid)
  assert.equal(invalid.props.role, 'alert')
  assert.ok(textOf(invalid).includes('not a valid sensitive-words-and-rules export'))
  assert.equal(h.mutations.length, 0)
  assert.equal(find(tree, node => node.props?.['data-dsh-filterer-import-confirm'] === '1'), undefined)

  const exportButton = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Export')
  assert.ok(exportButton)
  const originalDocument = globalThis.document
  let created = false
  globalThis.document = { createElement() { created = true; return {} } }
  try {
    exportButton.props.onClick()
    tree = h.renderCard()
    assert.equal(created, false)
    const error = find(tree, node => node.props?.['data-dsh-filterer-io-message'] === 'rule.error.pattern')
    assert.ok(error)
  } finally {
    if (originalDocument === undefined) delete globalThis.document
    else globalThis.document = originalDocument
  }
})

test('path rows reject control characters, clear errors on focus and lock while saving', async () => {
  const h = mountClient({ value: { ...DEFAULT_VALUE, statePath: '/state.json' } })
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }
  const inputOf = (tree, id) => find(tree, node => node.type === h.primitives.Input && node.props.id === id)
  let tree = h.renderCard()
  assert.equal(inputOf(tree, 'test-id-state').props.value, '/state.json')

  // Control characters never reach the host: inline error, aria-invalid and red border.
  const before = h.calls.length
  inputOf(tree, 'test-id-vault').props.onChange({ target: { value: '/bad\u0001path' } })
  tree = h.renderCard()
  inputOf(tree, 'test-id-vault').props.onBlur()
  tree = h.renderCard()
  assert.equal(h.calls.length, before)
  assert.equal(h.mutations.length, 0)
  assert.equal(inputOf(tree, 'test-id-vault').props['aria-invalid'], true)
  assert.equal(inputOf(tree, 'test-id-vault').props.className, 'dsh-filterer-path-input dsh-filterer-path-invalid')
  const error = find(tree, node => node.props?.id === 'test-id-vault-error')
  assert.ok(error)
  assert.equal(error.props.role, 'alert')
  assert.equal(error.props.className, 'dsh-filterer-field-error')
  assert.equal(textOf(error), 'Enter a valid value')
  assert.equal(inputOf(tree, 'test-id-vault').props.value, '/bad\u0001path')

  // Focus clears the error and class; Escape restores the saved value.
  inputOf(tree, 'test-id-vault').props.onFocus()
  tree = h.renderCard()
  assert.equal(inputOf(tree, 'test-id-vault').props['aria-invalid'], undefined)
  assert.equal(inputOf(tree, 'test-id-vault').props.className, 'dsh-filterer-path-input')
  assert.equal(find(tree, node => node.props?.id === 'test-id-vault-error'), undefined)
  inputOf(tree, 'test-id-vault').props.onKeyDown({ key: 'Escape', preventDefault() {} })
  tree = h.renderCard()
  assert.equal(inputOf(tree, 'test-id-vault').props.value, '')

  // While a write is in flight the path inputs are disabled; the accepted draft stays.
  let resolveSet
  h.form.set = (key, value) => {
    h.calls.push([key, value])
    return new Promise(resolve => { resolveSet = resolve })
  }
  inputOf(tree, 'test-id-vault').props.onChange({ target: { value: '/vault.json' } })
  tree = h.renderCard()
  inputOf(tree, 'test-id-vault').props.onBlur()
  tree = h.renderCard()
  assert.equal(inputOf(tree, 'test-id-vault').props.disabled, true)
  assert.equal(inputOf(tree, 'test-id-state').props.disabled, true)
  assert.ok(inputOf(tree, 'test-id-vault').props.className.includes('dsh-filterer-path-disabled'))
  resolveSet(true)
  await flush()
  tree = h.renderCard()
  assert.equal(inputOf(tree, 'test-id-vault').props.disabled, false)
  assert.equal(inputOf(tree, 'test-id-vault').props.value, '/vault.json')
  same(h.calls.at(-1), ['vaultPath', '/vault.json'])

  // Emptying a path prefers the form's unset operation when available.
  h.form.unset = async (key) => {
    h.calls.push(['unset', key])
    return true
  }
  inputOf(tree, 'test-id-state').props.onChange({ target: { value: '  ' } })
  tree = h.renderCard()
  inputOf(tree, 'test-id-state').props.onBlur()
  await flush()
  same(h.calls.at(-1), ['unset', 'statePath'])
  assert.equal(h.mutations.length, 0)
  tree = h.renderCard()
  assert.equal(inputOf(tree, 'test-id-state').props.value, '')
  assert.equal(inputOf(tree, 'test-id-state').props.disabled, false)
})

test('structured rule editor saves rules, validates fields and clears previews', async () => {
  const h = mountClient({ value: { ...DEFAULT_VALUE, rules: [], exampleRule: false }, revision: 4 })
  let tree = h.renderCard()
  const exampleRow = find(tree, node => node.props?.['data-rule-id'] === 'example-placeholder')
  assert.ok(exampleRow)
  assert.equal(exampleRow.props['data-rule-example'], '1')
  assert.ok(textOf(exampleRow).includes('Rule id: example-placeholder'))
  assert.ok(textOf(exampleRow).includes('Built-in example rule. It only matches the synthetic EXAMPLE_SECRET_<alphanumerics> placeholder; its fields are read-only.'))
  const exampleToggle = find(exampleRow, node => node.type === h.primitives.Switch)
  assert.ok(exampleToggle)
  assert.equal(exampleToggle.props.label, 'Enabled example-placeholder')
  assert.equal(exampleToggle.props.checked, false)
  assert.equal(exampleToggle.props.disabled, false)
  const exampleInputs = collect(exampleRow, node => node.type === h.primitives.Input)
  assert.ok(exampleInputs.length > 0)
  assert.ok(exampleInputs.every(node => node.props.disabled === true))

  const add = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Add rule')
  assert.ok(add)
  add.props.onClick()
  tree = h.renderCard()
  // The dirty notice is rendered once, as the rule editor's status line.
  assert.equal(textOf(tree).split('Unsaved changes.').length - 1, 1, 'unsaved notice appears exactly once')
  const customRow = find(tree, node => typeof node.props?.['data-rule-id'] === 'string' && node.props['data-rule-id'] !== 'example-placeholder')
  assert.ok(customRow)
  const ruleId = customRow.props['data-rule-id']
  assert.match(ruleId, /^rule-/)
  assert.equal(customRow.props['data-rule-example'], undefined)
  const actionButtons = collect(customRow, node => node.type === h.primitives.Button && typeof node.props['data-rule-action'] === 'string')
  assert.equal(actionButtons.map(node => node.props['data-rule-action']).join(','), 'up,down,remove')
  assert.equal(actionButtons[0].props.title, 'Move rule up')
  assert.equal(actionButtons[0].props['aria-label'], `Move rule up ${ruleId}`)
  assert.equal(actionButtons[0].props.disabled, true)
  assert.equal(actionButtons[1].props.title, 'Move rule down')
  assert.equal(actionButtons[1].props['aria-label'], `Move rule down ${ruleId}`)
  assert.equal(actionButtons[1].props.disabled, true)
  assert.equal(actionButtons[2].props.title, 'Remove rule')
  assert.equal(actionButtons[2].props['aria-label'], `Remove rule ${ruleId}`)
  assert.equal(actionButtons[2].props.disabled, false)
  const input = (label, value) => find(tree, node => node.type === h.primitives.Input
    && node.props['aria-label'] === label && (value === undefined || node.props.value === value))

  const pattern = input(`Match ${ruleId}`, '')
  assert.ok(pattern)
  assert.equal(pattern.props.placeholder, 'e.g. EMP-\\d{6}')
  pattern.props.onChange({ target: { value: 'EMP-\\d{6}' } })
  tree = h.renderCard()
  const name = input(`Name (optional) ${ruleId}`, '')
  assert.ok(name)
  name.props.onChange({ target: { value: 'employee-id' } })
  tree = h.renderCard()
  const excludeFirst = input(`Exclude ${ruleId} 1`, '')
  assert.ok(excludeFirst)
  assert.equal(excludeFirst.props.placeholder, 'e.g. PUBLIC')
  excludeFirst.props.onChange({ target: { value: 'PUBLIC' } })
  tree = h.renderCard()
  const addExclude = find(tree, node => node.type === h.primitives.Button && node.props['aria-label'] === `Add exclude ${ruleId}`)
  assert.ok(addExclude)
  addExclude.props.onClick()
  tree = h.renderCard()
  const excludeSecond = input(`Exclude ${ruleId} 2`, '')
  assert.ok(excludeSecond)
  excludeSecond.props.onChange({ target: { value: 'INTERNAL' } })
  tree = h.renderCard()
  const excludeInputs = collect(customRowOf(tree, ruleId), node => node.type === h.primitives.Input && typeof node.props['aria-label'] === 'string' && node.props['aria-label'].startsWith(`Exclude ${ruleId}`))
  assert.equal(JSON.stringify(excludeInputs.map(node => node.props.value)), JSON.stringify(['PUBLIC', 'INTERNAL']))

  const run = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Run')
  assert.ok(run)
  run.props.onClick()
  tree = h.renderCard()
  const codeBlocks = collect(tree, node => node.type === h.primitives.CodeBlock)
  assert.equal(codeBlocks.length, 1)
  assert.equal(codeBlocks[0].props.copyLabel, 'Copy')
  assert.equal(codeBlocks[0].props.copiedLabel, 'Copied')
  assert.match(codeBlocks[0].props.code, /^[\uE000-\uE03F]{2}\n/)
  assert.doesNotMatch(codeBlocks[0].props.code, /EMP-123456/)
  assert.match(codeBlocks[0].props.code, /EXAMPLE_[\uE000-\uE03F]{2}_ABCD1234$/)
  assert.ok(textOf(tree).includes('hits: 2'))
  assert.match(textOf(tree), /rule: employee-id → [\uE000-\uE03F]{2} · EMP-123456/)
  assert.match(textOf(tree), /rule: literal-1 → [\uE000-\uE03F]{2} · SECRET/)

  const save = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save rules')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(h.mutations.length, 1)
  const [ops, revision] = h.mutations[0]
  assert.equal(revision, 4)
  same(ops, [
    { op: 'set', path: ['exampleRule'], value: false },
    {
      op: 'set',
      path: ['rules'],
      value: [{ id: ruleId, enabled: true, pattern: 'EMP-\\d{6}', name: 'employee-id', flags: 'g', exclude: ['PUBLIC', 'INTERNAL'] }],
    },
  ])
  tree = h.renderCard()
  assert.ok(textOf(tree).includes('Saved.'))
  assert.equal(find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save rules').props.disabled, true)

  const patternAgain = input(`Match ${ruleId}`, 'EMP-\\d{6}')
  assert.ok(patternAgain)
  patternAgain.props.onChange({ target: { value: '(' } })
  tree = h.renderCard()
  const saveAgain = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save rules')
  assert.ok(saveAgain)
  saveAgain.props.onClick()
  await Promise.resolve()
  tree = h.renderCard()
  assert.equal(h.mutations.length, 1)
  const error = find(tree, node => node.props?.['data-rule-error'] === `${ruleId}:pattern`)
  assert.ok(error)
  assert.equal(error.props.role, 'alert')
  assert.match(textOf(error), /valid non-empty JavaScript regular expression/)
  assert.ok(textOf(tree).includes('Save failed. Check the rule fields and try again.'))
  const invalidPattern = input(`Match ${ruleId}`, '(')
  assert.ok(invalidPattern)
  assert.equal(invalidPattern.props['aria-invalid'], true)

  invalidPattern.props.onChange({ target: { value: 'EMP-\\d{6}' } })
  tree = h.renderCard()
  h.state.mutateResult = false
  const saveRefused = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Save rules')
  assert.ok(saveRefused)
  saveRefused.props.onClick()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(h.mutations.length, 2)
  tree = h.renderCard()
  assert.ok(textOf(tree).includes('Save failed. Check the rule fields and try again.'))
})

function customRowOf(tree, ruleId) {
  return find(tree, node => node.props?.['data-rule-id'] === ruleId)
}

test('rule rows reorder, remove and discard with a two-step confirmation', () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      rules: [
        { id: 'first', enabled: true, pattern: 'A', flags: 'g' },
        { id: 'second', enabled: true, pattern: 'B', flags: 'g' },
      ],
    },
  })
  const rowIds = (tree) => collect(tree, node => typeof node.props?.['data-rule-id'] === 'string' && node.props['data-rule-id'] !== 'example-placeholder')
    .map(node => node.props['data-rule-id'])
  let tree = h.renderCard()
  assert.equal(rowIds(tree).join(','), 'first,second')
  const moveDown = find(customRowOf(tree, 'first'), node => node.props?.['data-rule-action'] === 'down')
  assert.ok(moveDown)
  assert.equal(moveDown.props.disabled, false)
  moveDown.props.onClick()
  tree = h.renderCard()
  assert.equal(rowIds(tree).join(','), 'second,first')
  const remove = find(customRowOf(tree, 'second'), node => node.props?.['data-rule-action'] === 'remove')
  assert.ok(remove)
  remove.props.onClick()
  tree = h.renderCard()
  assert.equal(rowIds(tree).join(','), 'first')
  const discard = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Discard changes')
  assert.ok(discard)
  assert.equal(discard.props.disabled, false)
  discard.props.onClick()
  tree = h.renderCard()
  const armed = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Click again to discard')
  assert.ok(armed)
  assert.equal(armed.props['data-armed'], '1')
  armed.props.onClick()
  tree = h.renderCard()
  assert.equal(rowIds(tree).join(','), 'first,second')
  const discardAgain = find(tree, node => node.type === h.primitives.Button && textOf(node) === 'Discard changes')
  assert.ok(discardAgain)
  assert.equal(discardAgain.props.disabled, true)
})

test('preview runs draft rules from InlineEditor and clears when the sample changes', () => {
  const h = mountClient({ value: { ...DEFAULT_VALUE, sensitiveWords: [], rules: [], exampleRule: true }, revision: 5 })
  let tree = h.renderCard()
  const exampleRow = find(tree, node => node.props?.['data-rule-id'] === 'example-placeholder')
  const toggle = find(exampleRow, node => node.type === h.primitives.Switch)
  assert.equal(toggle.props.checked, true)
  const editor = find(tree, node => node.type === h.primitives.InlineEditor)
  assert.ok(editor)
  assert.equal(editor.props.label, 'Sample text')
  assert.ok(editor.props.value.includes('EXAMPLE_SECRET_ABCD1234'))
  editor.props.onChange('EXAMPLE_SECRET_sadsa\nEXAMPLE_SECRET_1321321')
  tree = h.renderCard()
  const edited = find(tree, node => node.type === h.primitives.InlineEditor)
  assert.equal(edited.props.value, 'EXAMPLE_SECRET_sadsa\nEXAMPLE_SECRET_1321321')
  edited.props.onSave()
  tree = h.renderCard()
  const codeBlocks = collect(tree, node => node.type === h.primitives.CodeBlock)
  assert.equal(codeBlocks.length, 1)
  assert.match(codeBlocks[0].props.code, /^[\uE000-\uE03F]{2}\n[\uE000-\uE03F]{2}$/)
  assert.ok(textOf(tree).includes('hits: 2'))
  const hitLines = collect(tree, node => typeof node.props?.['data-preview-hit'] === 'number').map(textOf)
  assert.equal(hitLines.length, 2)
  assert.match(hitLines[0], /^rule: example-placeholder → [\uE000-\uE03F]{2} · EXAMPLE_SECRET_sadsa$/)
  assert.match(hitLines[1], /^rule: example-placeholder → [\uE000-\uE03F]{2} · EXAMPLE_SECRET_1321321$/)
  const editorAfter = find(tree, node => node.type === h.primitives.InlineEditor)
  editorAfter.props.onChange('nothing here')
  tree = h.renderCard()
  assert.equal(find(tree, node => node.type === h.primitives.CodeBlock), undefined)
  assert.ok(!textOf(tree).includes('hits: 2'))
})

test('preview shows simulated random PUA IDs for words and rules', () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      sensitiveWords: ['张三', 'SECRET'],
      rules: [{ id: 'emp', enabled: true, pattern: 'EMP-\\d{6}', flags: 'g' }],
      exampleRule: false,
    },
  })
  let tree = h.renderCard()
  const editor = find(tree, node => node.type === h.primitives.InlineEditor)
  editor.props.onChange('张三 SECRET EMP-123456 张三')
  tree = h.renderCard()
  find(tree, node => node.type === h.primitives.InlineEditor).props.onSave()
  tree = h.renderCard()
  const code = find(tree, node => node.type === h.primitives.CodeBlock)
  assert.match(code.props.code, /^[\uE000-\uE03F]{2} [\uE000-\uE03F]{2} [\uE000-\uE03F]{2} [\uE000-\uE03F]{2}$/)
  const tokens = code.props.code.split(' ')
  assert.equal(tokens[0], tokens[3])
  assert.notEqual(tokens[0], tokens[1])
  assert.notEqual(tokens[1], tokens[2])
  assert.ok(textOf(tree).includes('Version sent to the model'))
  assert.ok(textOf(tree).includes('The IDs above are temporary random PUA strings; real requests use the current session table. Private-use characters may render as boxes or blanks in some fonts.'))
  const hitLines = collect(tree, node => typeof node.props?.['data-preview-hit'] === 'number').map(textOf)
  assert.equal(hitLines.length, 4)
  assert.match(hitLines[0], /^rule: literal-1 → [\uE000-\uE03F]{2} · 张三$/)
  assert.match(hitLines[1], /^rule: literal-2 → [\uE000-\uE03F]{2} · SECRET$/)
  assert.match(hitLines[2], /^rule: emp → [\uE000-\uE03F]{2} · EMP-123456$/)
  assert.match(hitLines[3], /^rule: literal-1 → [\uE000-\uE03F]{2} · 张三$/)
})

test('preview splits a multi-line match into per-line PUA IDs like the engine', () => {
  const h = mountClient({
    value: {
      ...DEFAULT_VALUE,
      sensitiveWords: [],
      rules: [{ id: 'block', enabled: true, pattern: 'A\\nB', flags: 'g' }],
      exampleRule: false,
    },
  })
  let tree = h.renderCard()
  find(tree, node => node.type === h.primitives.InlineEditor).props.onChange('A\nB')
  tree = h.renderCard()
  find(tree, node => node.type === h.primitives.InlineEditor).props.onSave()
  tree = h.renderCard()
  const code = find(tree, node => node.type === h.primitives.CodeBlock)
  assert.match(code.props.code, /^[\uE000-\uE03F]{2}\n[\uE000-\uE03F]{2}$/)
})
