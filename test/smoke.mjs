// Offline smoke test for the pure modules and the disclosure engine (no host needed).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { validateGroups, buildGroupedManifest } from '../lib/groups.js'
import { snapshotCatalog, describeTool } from '../lib/catalog.js'
import { keywordSearch } from '../lib/matcher.js'
import { computeTier, buildManifest, withManifest, MANIFEST_CONTEXT, MANIFEST_HEADER } from '../lib/disclosure.js'
import { normalizeStaticConfig, mergeRuntime, SyncConfigStore } from '../lib/config.js'
import { ToolsRegistry } from '../lib/registry.js'
import { NativeDisclosureEngine } from '../lib/engine.js'

const groups = [
  { name: 'files', tools: ['read', 'write'] },
  { name: 'extra', tools: ['extra_one', 'extra_two', 'extra_three'] },
]
assert.equal(validateGroups(groups), undefined)
assert.match(validateGroups([{ name: 'x', tools: [] }]), /no tools or prefixes/)

const tmp = mkdtempSync(join(tmpdir(), 'dnd-smoke-'))
process.env.DSH_HOME = tmp

const def = (name, guidance) => ({
  name,
  description: `${name} does things`,
  parameters: { type: 'object', properties: { x: { type: 'string' } } },
  ...(guidance ? { guidance } : {}),
})
const inner = new ToolsRegistry('smoke')
const tools = [
  def('read', { section: 'tool:read', order: 1100, text: 'READ GUIDANCE' }),
  def('write'),
  def('extra_one', { section: 'tool:extra_one', order: 1200, text: 'EXTRA GUIDANCE' }),
  def('extra_two'),
  def('extra_three'),
  def('skill'),
  def('tool_search'),
  def('tool_describe'),
  def('tool_call'),
]
for (const tool of tools) inner.register(tool)

const rows = snapshotCatalog(tools, groups)
assert.equal(rows.length, 9)
assert.equal(rows.find(r => r.name === 'extra_one').group, 'extra')
assert.equal(describeTool(rows, 'extra_two').name, 'extra_two')
assert.equal(keywordSearch('extra', rows, 5).length, 3)

const config = normalizeStaticConfig({ enabled: 'on', core: ['read', 'write'], maxWarmTools: 2 })
assert.equal(config.core.length, 2)
assert.equal(mergeRuntime(config, { groups }).groups.length, 2)
assert.equal(computeTier({ catalogSize: 9, deferredSize: 3, manifestTokens: 10, namesOnlyTokens: 5, budget: 100, minCatalogSize: 0, forced: true }), 1)
const manifest = buildManifest(rows.slice(2, 5), 1, MANIFEST_HEADER)
assert.ok(manifest.startsWith('Deferred tool catalog'))
const merged = withManifest({ sections: [], contexts: [] }, manifest)
assert.equal(merged.contexts[0].name, MANIFEST_CONTEXT)
assert.equal(buildGroupedManifest(rows.slice(2, 4), 'names').split('\n')[0], '## extra')

const ctx = {
  logger: { warn: () => {} },
  tools: { getAll: () => tools },
}
const store = new SyncConfigStore(() => {})
const engine = new NativeDisclosureEngine(ctx, config, store, inner)
const agent = { session: { id: 's1', header: { cwd: tmp } } }

const names = (a) => engine.getAll(a).map(t => t.name).sort()
assert.deepEqual(names(agent), ['read', 'skill', 'tool_call', 'tool_describe', 'tool_search', 'write'])
assert.equal(engine.getAll().length, 9)
assert.equal(engine.get('extra_one', agent), undefined)
assert.ok(engine.get('tool_search', agent))

const found = await engine.search('extra', 5, agent)
assert.equal(found.mode, 'keyword')
assert.equal(found.matches.length, 3)

engine.warmTools(agent, ['extra_one'], 'fill')
assert.deepEqual(names(agent), ['extra_one', 'read', 'skill', 'tool_call', 'tool_describe', 'tool_search', 'write'])

engine.warmTools(agent, ['extra_two'], 'fill')
assert.ok(names(agent).includes('extra_two'))
engine.warmTools(agent, ['extra_three'], 'fill')
assert.equal(names(agent).length, 8, 'fill mode must not evict warm tools')
assert.ok(!names(agent).includes('extra_three'), 'fill mode ignores new tools when warm slots are full')
engine.warmTools(agent, ['extra_three'], 'lru')
assert.ok(names(agent).includes('extra_three'))
assert.ok(!names(agent).includes('extra_one'), 'lru evicts the least recently warmed tool')

assert.equal(engine.describe('extra_two', agent).name, 'extra_two')
const exposed = await engine.withExposed(agent, () => engine.get('extra_one', agent))
assert.ok(exposed)
assert.equal(engine.get('extra_one', agent), undefined)

const assembly = {
  sections: [
    { name: 'deployment:persona-prefix', order: 0, text: 'You are a coding agent.' },
    { name: 'tool:read', order: 1100, text: 'READ GUIDANCE' },
    { name: 'tool:extra_one', order: 1200, text: 'EXTRA GUIDANCE' },
  ],
  contexts: [],
}
const assembled = await engine.assemble(assembly, agent)
const catalog = assembled.contexts.find(c => c.name === MANIFEST_CONTEXT)
assert.ok(catalog && catalog.text.startsWith('Deferred tool catalog'))
assert.equal(assembled.sections.find(s => s.name === 'tool:read').text, 'READ GUIDANCE')
assert.equal(assembled.sections.find(s => s.name === 'tool:extra_one').text, '')
assert.match(catalog.text, /extra_one/)

rmSync(tmp, { recursive: true, force: true })
console.log('smoke ok')
