/**
 * Static and runtime configuration for the native disclosure root.
 *
 * Static tuning comes from the plugin row in cordis.patch.yml. Groups, core,
 * matcher and preload may also live in a runtime JSON file:
 *   - `~/.dsh/dsh-native-disclosure.json` (preferred), falling back to
 *   - `~/.dsh/dsh-tool-search.json` (compatible with dsh-tool-search configs), and
 *   - `<cwd>/.dsh/dsh-native-disclosure.json` / `<cwd>/.dsh/dsh-tool-search.json`.
 * Reads are synchronous because the root's `getAll(scope)` runs inside
 * synchronous model-step capture; the parsed files are cached by mtime/size.
 */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { validateGroups } from './groups.js'

/** Runtime file names, preferred first; the legacy name keeps old configs working. */
export const RUNTIME_FILES = ['dsh-native-disclosure.json', 'dsh-tool-search.json']

/** Static defaults; mirror the retired dsh-tool-search tuning. */
export const STATIC_DEFAULTS = {
  enabled: 'auto',
  thresholdPct: 5,
  listingMaxTokens: 4000,
  contextWindow: 128000,
  searchDefaultLimit: 5,
  maxSearchLimit: 20,
  minCatalogSize: 12,
  configScope: 'auto',
  core: ['todo_write'],
  matcherTimeoutMs: 15000,
  maxWarmTools: 8,
}

const ERROR_PREFIX = 'dsh-native-disclosure'

/** Resolve the harness home: `$DSH_HOME` when set (tilde-expanded), else `~/.dsh`. */
export function resolveDshHome() {
  const env = process.env.DSH_HOME
  if (env !== undefined && env !== '') {
    return env.startsWith('~') ? join(homedir(), env.slice(1)) : resolve(env)
  }
  return join(homedir(), '.dsh')
}

/** Candidate user-global runtime config files, preferred first. */
export function userConfigPaths() {
  const home = resolveDshHome()
  return RUNTIME_FILES.map(file => join(home, file))
}

/** Candidate project runtime config files for a workspace, preferred first. */
export function projectConfigPaths(cwd) {
  return RUNTIME_FILES.map(file => join(cwd, '.dsh', file))
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function arrayOfStrings(value, where) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`${ERROR_PREFIX}: ${where} must be an array of strings`)
  }
  return value
}

/**
 * Parse and shape-validate a runtime config file.
 * @param text - the raw file text.
 * @param path - the file path, used in diagnostics.
 * @returns the validated runtime config.
 */
export function parseRuntimeFile(text, path) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error(`${ERROR_PREFIX}: malformed runtime config ${path}: not valid JSON`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${ERROR_PREFIX}: malformed runtime config ${path}: expected a JSON object`)
  }
  const config = {}
  if (raw.groups !== undefined) {
    if (!Array.isArray(raw.groups)) throw new Error(`${ERROR_PREFIX}: ${path}: "groups" must be an array`)
    const groups = raw.groups.map(entry => {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`${ERROR_PREFIX}: ${path}: each group must be an object`)
      }
      const group = entry
      if (typeof group.name !== 'string') {
        throw new Error(`${ERROR_PREFIX}: ${path}: each group needs a string "name"`)
      }
      const tools = arrayOfStrings(group.tools, `${path}: group "${group.name}" "tools"`)
      const prefixes = arrayOfStrings(group.prefixes, `${path}: group "${group.name}" "prefixes"`)
      return { name: group.name, ...tools !== undefined ? { tools } : {}, ...prefixes !== undefined ? { prefixes } : {} }
    })
    const reason = validateGroups(groups)
    if (reason !== undefined) throw new Error(`${ERROR_PREFIX}: ${path}: invalid groups: ${reason}`)
    config.groups = groups
  }
  if (raw.matcher !== undefined) {
    if (raw.matcher === null || typeof raw.matcher !== 'object' || Array.isArray(raw.matcher)) {
      throw new Error(`${ERROR_PREFIX}: ${path}: "matcher" must be an object`)
    }
    const matcher = raw.matcher
    for (const key of ['endpoint', 'apiKey', 'model']) {
      if (typeof matcher[key] !== 'string' || matcher[key] === '') {
        throw new Error(`${ERROR_PREFIX}: ${path}: matcher "${key}" must be a non-empty string`)
      }
    }
    const out = { endpoint: matcher.endpoint, apiKey: matcher.apiKey, model: matcher.model }
    if (matcher.instruction !== undefined) {
      if (typeof matcher.instruction !== 'string' || matcher.instruction === '') {
        throw new Error(`${ERROR_PREFIX}: ${path}: matcher "instruction" must be a non-empty string`)
      }
      out.instruction = matcher.instruction
    }
    if (matcher.topN !== undefined) {
      if (typeof matcher.topN !== 'number' || !Number.isInteger(matcher.topN) || matcher.topN <= 0) {
        throw new Error(`${ERROR_PREFIX}: ${path}: matcher "topN" must be a positive integer`)
      }
      out.topN = matcher.topN
    }
    config.matcher = out
  }
  if (raw.preload !== undefined) {
    if (raw.preload === null || typeof raw.preload !== 'object' || Array.isArray(raw.preload)) {
      throw new Error(`${ERROR_PREFIX}: ${path}: "preload" must be an object`)
    }
    if (typeof raw.preload.enabled !== 'boolean') {
      throw new Error(`${ERROR_PREFIX}: ${path}: preload "enabled" must be a boolean`)
    }
    if (typeof raw.preload.topK !== 'number' || !Number.isInteger(raw.preload.topK) || raw.preload.topK <= 0) {
      throw new Error(`${ERROR_PREFIX}: ${path}: preload "topK" must be a positive integer`)
    }
    config.preload = { enabled: raw.preload.enabled, topK: raw.preload.topK }
  }
  if (raw.core !== undefined) {
    const core = arrayOfStrings(raw.core, `${path}: "core"`)
    if (core !== undefined) config.core = core
  }
  return config
}

function positiveNumber(value, fallback, name) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${ERROR_PREFIX}: "${name}" must be a positive number`)
  }
  return value
}

/**
 * Normalize the static plugin-row config over the built-in defaults.
 * @param raw - config passed by the Cordis loader (may be undefined).
 * @returns static tuning with every field resolved.
 */
export function normalizeStaticConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const enabled = source.enabled ?? STATIC_DEFAULTS.enabled
  if (enabled !== 'auto' && enabled !== 'on' && enabled !== 'off') {
    throw new Error(`${ERROR_PREFIX}: "enabled" must be "auto", "on", or "off"`)
  }
  const configScope = source.configScope ?? STATIC_DEFAULTS.configScope
  if (configScope !== 'auto' && configScope !== 'user' && configScope !== 'project') {
    throw new Error(`${ERROR_PREFIX}: "configScope" must be "auto", "user", or "project"`)
  }
  const core = arrayOfStrings(source.core, '"core"') ?? STATIC_DEFAULTS.core
  return {
    enabled,
    thresholdPct: positiveNumber(source.thresholdPct, STATIC_DEFAULTS.thresholdPct, 'thresholdPct'),
    listingMaxTokens: positiveNumber(source.listingMaxTokens, STATIC_DEFAULTS.listingMaxTokens, 'listingMaxTokens'),
    contextWindow: positiveNumber(source.contextWindow, STATIC_DEFAULTS.contextWindow, 'contextWindow'),
    searchDefaultLimit: positiveNumber(source.searchDefaultLimit, STATIC_DEFAULTS.searchDefaultLimit, 'searchDefaultLimit'),
    maxSearchLimit: positiveNumber(source.maxSearchLimit, STATIC_DEFAULTS.maxSearchLimit, 'maxSearchLimit'),
    minCatalogSize: source.minCatalogSize ?? STATIC_DEFAULTS.minCatalogSize,
    configScope,
    core: [...core],
    matcherTimeoutMs: positiveNumber(source.matcherTimeoutMs, STATIC_DEFAULTS.matcherTimeoutMs, 'matcherTimeoutMs'),
    maxWarmTools: source.maxWarmTools ?? STATIC_DEFAULTS.maxWarmTools,
  }
}

/** Merge static tuning with the effective runtime file's data. */
export function mergeRuntime(staticConfig, runtime) {
  return {
    ...staticConfig,
    core: [...staticConfig.core, ...(runtime?.core ?? [])],
    groups: runtime?.groups ?? [],
    matcher: runtime?.matcher,
    preload: runtime?.preload,
  }
}

/**
 * Synchronous, mtime-cached runtime config reader.
 */
export class SyncConfigStore {
  constructor(warn) {
    this.warn = warn
    this.cache = new Map()
  }

  /** Read one runtime file; missing files resolve to `undefined`. */
  read(path) {
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        this.cache.delete(path)
        return undefined
      }
      this.warn(`${ERROR_PREFIX}: cannot stat runtime config ${path}: ${errorMessage(error)}`)
      return undefined
    }
    const hit = this.cache.get(path)
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value
    let value
    try {
      value = parseRuntimeFile(readFileSync(path, 'utf8'), path)
    } catch (error) {
      this.warn(errorMessage(error))
      value = undefined
    }
    this.cache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, value })
    return value
  }

  /** First existing candidate file's parsed value, or undefined. */
  first(paths) {
    for (const path of paths) {
      let exists = true
      try {
        statSync(path)
      } catch {
        exists = false
      }
      if (!exists) continue
      return this.read(path)
    }
    return undefined
  }

  /**
   * Resolve the effective runtime config for a workspace.
   * @param configScope - `user`, `project` (falls back to user when absent), or `auto`.
   * @param cwd - the session workspace, required for project resolution.
   * @returns the effective runtime config (possibly empty).
   */
  resolve(configScope, cwd) {
    const user = () => this.first(userConfigPaths()) ?? {}
    if (configScope === 'user') return user()
    if (cwd !== undefined) {
      const project = this.first(projectConfigPaths(cwd))
      if (project !== undefined) return project
      if (configScope === 'project') {
        this.warn(`${ERROR_PREFIX}: no project runtime config under ${cwd}/.dsh; falling back to the user config`)
      }
    }
    return user()
  }
}
