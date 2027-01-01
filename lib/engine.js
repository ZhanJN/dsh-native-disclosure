/**
 * Native disclosure engine: the model keeps native direct tool calls while the
 * root's `getAll(agent)` only declares eager (core + warm + bridge) tools.
 * Deferred tools stay registered and are reachable through the bridge tools.
 */
import { snapshotCatalog, describeTool } from './catalog.js'
import { FORCED_EAGER, buildGroupedManifest } from './groups.js'
import { keywordSearch, searchCatalog } from './matcher.js'
import {
  MANIFEST_HEADER,
  budgetFor,
  buildManifest,
  computeTier,
  estimateTokens,
  withManifest,
} from './disclosure.js'
import { mergeRuntime } from './config.js'

/** Bridge names; always eager and never callable through `tool_call`. */
export const BRIDGE_NAMES = ['tool_search', 'tool_describe', 'tool_call']
/** Names the bridge must refuse even when they exist in the catalog. */
export const BLOCKED_FROM_BRIDGE = new Set([...BRIDGE_NAMES, 'skill', 'run_code'])

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** The agent behind a scope key, when the runtime supplied one. */
export function agentOf(scope) {
  if (scope === undefined || scope === null) return undefined
  return typeof scope === 'object' && scope.session !== undefined ? scope : undefined
}

/** The session workspace of an agent, when the session carries one. */
export function cwdOf(agent) {
  return agent?.session?.header?.cwd
}

/** Extract the last non-empty user text from a session, or `''` when none. */
export function lastUserText(session) {
  const derive = session?.deriveMessages
  if (derive === undefined) return ''
  const messages = derive.call(session)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'user') continue
    const content = message.content
    if (!Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const block = content[j]
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        return block.text
      }
    }
  }
  return ''
}

export class NativeDisclosureEngine {
  /**
   * @param ctx - plugin context (for logging and bridge-side root checks).
   * @param config - normalized static tuning.
   * @param store - SyncConfigStore.
   * @param inner - ToolsRegistry holding the live registrations.
   */
  constructor(ctx, config, store, inner) {
    this.ctx = ctx
    this.config = config
    this.store = store
    this.inner = inner
    /** Session id -> (tool name -> last-use sequence): LRU-bounded warm set. */
    this.warm = new Map()
    this.warmSeq = 0
    /** Agents inside a bridge dispatch, whose root `get` is widened. */
    this.exposed = new WeakMap()
    /** Sessions whose preload already ran. */
    this.preloaded = new Set()
  }

  /** Resolve static + runtime config for one agent (synchronous). */
  configFor(agent) {
    const runtime = this.store.resolve(this.config.configScope, cwdOf(agent))
    return mergeRuntime(this.config, runtime)
  }

  /** Names of a session's warm tools in warm order (oldest first). */
  warmNamesFor(agent) {
    if (agent === undefined) return []
    return [...(this.warm.get(agent.session.id) ?? new Map()).keys()]
  }

  /**
   * Add tools to a session's warm set, bounded by `maxWarmTools`.
   * `lru`: newest wins, evict least-recently-warmed beyond the cap.
   * `fill`: only free slots are filled; existing warm tools are untouched.
   * @param agent - the owning agent (warmth is per session).
   * @param names - tool names to warm.
   * @param mode - `lru` or `fill`.
   */
  warmTools(agent, names, mode = 'lru') {
    const session = agent?.session
    if (session === undefined || names.length === 0) return
    let set = this.warm.get(session.id)
    if (set === undefined) {
      set = new Map()
      this.warm.set(session.id, set)
    }
    const cap = this.config.maxWarmTools
    if (mode === 'fill') {
      if (set.size >= cap) return
      for (const name of names) {
        if (set.has(name)) continue
        if (set.size >= cap) break
        set.set(name, ++this.warmSeq)
      }
      return
    }
    for (const name of names) set.set(name, ++this.warmSeq)
    while (set.size > cap) {
      let oldest
      let oldestSeq = Number.POSITIVE_INFINITY
      for (const [name, seq] of set) {
        if (seq < oldestSeq) {
          oldestSeq = seq
          oldest = name
        }
      }
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }

  /** Directly declared names for one agent: core + forced bridge + warm. */
  eagerNames(agent, config) {
    return new Set([
      ...config.core,
      ...FORCED_EAGER,
      ...this.warmNamesFor(agent),
    ])
  }

  /** Evaluate disclosure state for one agent from its live registrations. */
  plan(agent, config = this.configFor(agent), defs = this.inner.getAll(agent)) {
    const eager = this.eagerNames(agent, config)
    const deferred = defs.filter(definition => !eager.has(definition.name))
    let active = config.enabled !== 'off' && deferred.length > 0
    if (active && config.enabled === 'auto' && defs.length <= config.minCatalogSize) active = false
    return { config, defs, eager, deferred, active }
  }

  /** Root `getAll(scope)`: full list without an agent, disclosed list for one. */
  getAll(scope) {
    const agent = agentOf(scope)
    if (agent === undefined) return this.inner.getAll(scope)
    const state = this.plan(agent)
    if (!state.active) return state.defs
    return state.defs.filter(definition => state.eager.has(definition.name))
  }

  /**
   * Root `get(name, scope)`: disclosed names only, except while a bridge
   * dispatch is running for the agent (the deferred target must resolve, and
   * the outer model step does not declare it, so `tool_call` dispatches without
   * a `toolStep`).
   */
  get(name, scope) {
    const agent = agentOf(scope)
    if (agent === undefined) return this.inner.get(name, scope)
    if ((this.exposed.get(agent) ?? 0) > 0) return this.inner.get(name, scope)
    const state = this.plan(agent)
    if (!state.active) return this.inner.get(name, scope)
    if (state.eager.has(name)) return this.inner.get(name, scope)
    return undefined
  }

  /** Run `run` with the agent's root `get` widened to every registered tool. */
  async withExposed(agent, run) {
    if (agent === undefined) return run()
    const depth = (this.exposed.get(agent) ?? 0) + 1
    this.exposed.set(agent, depth)
    try {
      return await run()
    } finally {
      if (depth <= 1) this.exposed.delete(agent)
      else this.exposed.set(agent, depth - 1)
    }
  }

  /**
   * Whether this plugin's root serves the agent now: its disclosed list
   * includes the bridge, while another root (a preset PTC root) would not.
   */
  rootActiveFor(agent) {
    try {
      return this.ctx.tools.getAll(agent).some(tool => tool.name === 'tool_search')
    } catch {
      return false
    }
  }

  /** Whether the agent currently runs under a PTC root (only `run_code` offered). */
  isPtcRoot(agent) {
    try {
      return this.ctx.tools.getAll(agent).some(tool => tool.name === 'run_code')
    } catch {
      return false
    }
  }

  /** Resolve one registered tool from the inner registry, regardless of disclosure. */
  definition(name, agent) {
    return this.inner.get(name, agent)
  }

  /** Full catalog lookup: whether a name belongs to the agent's catalog. */
  knowsTool(name, agent) {
    return this.inner.getAll(agent).some(definition => definition.name === name)
  }

  /**
   * Search the deferred catalog and return ranked matches (does not warm;
   * the bridge warms with the `fill` policy so search never evicts warm tools).
   * @param query - the model's search query.
   * @param limit - requested result count.
   * @param agent - the calling agent.
   * @returns matches plus the ranking mode used.
   */
  async search(query, limit, agent) {
    const config = this.configFor(agent)
    const defs = this.inner.getAll(agent)
    const rows = snapshotCatalog(defs, config.groups)
    const eager = this.eagerNames(agent, config)
    const deferred = rows.filter(row => !eager.has(row.name))
    const bounded = Math.min(Math.max(limit ?? this.config.searchDefaultLimit, 1), this.config.maxSearchLimit)
    const matcher = config.matcher
    if (matcher === undefined) {
      return {
        matches: keywordSearch(query, deferred, bounded),
        mode: 'keyword',
        hint: 'no rerank matcher configured: add one to ~/.dsh/dsh-native-disclosure.json for semantic ranking',
      }
    }
    try {
      const matches = await searchCatalog(matcher, query, deferred, bounded, this.config.matcherTimeoutMs)
      return { matches, mode: 'rerank' }
    } catch (error) {
      this.ctx.logger?.warn?.(`dsh-native-disclosure: rerank failed, falling back to keyword matching: ${errorMessage(error)}`)
      return {
        matches: keywordSearch(query, deferred, bounded),
        mode: 'keyword',
        hint: `rerank failed (${errorMessage(error)}); fell back to keyword matching`,
      }
    }
  }

  /** Resolve the full schema of one catalog tool. */
  describe(name, agent) {
    const config = this.configFor(agent)
    const rows = snapshotCatalog(this.inner.getAll(agent), config.groups)
    return describeTool(rows, name)
  }

  /**
   * Assemble-time transform: append the deferred manifest and withdraw the
   * guidance sections owned solely by deferred tools. The tool declarations
   * themselves are already owned by the root's `getAll`.
   */
  async assemble(assembly, scope) {
    const agent = agentOf(scope)
    if (agent === undefined) return assembly
    if (!this.rootActiveFor(agent)) return assembly
    const config = this.configFor(agent)
    if (config.enabled === 'off') return assembly
    if (config.preload?.enabled === true && config.matcher !== undefined) {
      await this.preload(agent, config)
    }
    const defs = this.inner.getAll(agent)
    const state = this.plan(agent, config, defs)
    if (!state.active) return assembly
    const rows = snapshotCatalog(defs, config.groups)
    const deferredRows = rows.filter(row => !state.eager.has(row.name))
    const budget = budgetFor(config.thresholdPct, config.contextWindow, config.listingMaxTokens)
    const tier = computeTier({
      catalogSize: rows.length,
      deferredSize: deferredRows.length,
      manifestTokens: estimateTokens(buildGroupedManifest(deferredRows, 'full')),
      namesOnlyTokens: estimateTokens(buildGroupedManifest(deferredRows, 'names')),
      budget,
      minCatalogSize: config.minCatalogSize,
      forced: config.enabled === 'on',
    })
    if (tier === 0) return assembly
    const manifest = buildManifest(deferredRows, tier, MANIFEST_HEADER)
    let out = withManifest(assembly, manifest)
    const deferredNames = new Set(deferredRows.map(row => row.name))
    out = this.stripDeferredGuidance(out, defs, deferredNames)
    return out
  }

  /**
   * Withdraw system-prompt guidance sections whose owning tools are all
   * deferred. Tool guidance is rendered from registration visibility, which
   * this root does not change, so the disclosure layer removes it here.
   */
  stripDeferredGuidance(assembly, defs, deferredNames) {
    const sectionTools = new Map()
    for (const definition of defs) {
      const guidance = definition.guidance
      if (guidance === undefined) continue
      const section = guidance.section ?? `tool:${definition.name}`
      let members = sectionTools.get(section)
      if (members === undefined) {
        members = new Set()
        sectionTools.set(section, members)
      }
      members.add(definition.name)
    }
    if (sectionTools.size === 0) return assembly
    let changed = false
    const sections = (assembly.sections ?? []).map(section => {
      const members = sectionTools.get(section.name)
      if (members === undefined) return section
      if (![...members].every(name => deferredNames.has(name))) return section
      if (section.text === '') return section
      changed = true
      return { ...section, text: '' }
    })
    return changed ? { ...assembly, sections } : assembly
  }

  /** Warm top-K matches for the last user message once per session. */
  async preload(agent, config) {
    const session = agent.session
    if (session === undefined || this.preloaded.has(session.id)) return
    const query = lastUserText(session)
    if (query === '') return
    this.preloaded.add(session.id)
    try {
      const defs = this.inner.getAll(agent)
      const rows = snapshotCatalog(defs, config.groups)
      const eager = this.eagerNames(agent, config)
      const deferred = rows.filter(row => !eager.has(row.name))
      const matches = await searchCatalog(config.matcher, query, deferred, config.preload.topK, this.config.matcherTimeoutMs)
      this.warmTools(agent, matches.map(match => match.name))
    } catch (error) {
      this.ctx.logger?.warn?.(`dsh-native-disclosure: preload failed: ${errorMessage(error)}`)
    }
  }
}
