/**
 * dsh-native-disclosure: a native tool-calling progressive disclosure root for
 * DeepSeek Harness.
 *
 * A profile-level Host plugin that replaces the deployment's native tool
 * registry with a filtering native root:
 *   - `getAll(agent)` declares only eager tools (core + warm + bridge tools),
 *     so native function calling stays available and deferred tools leave the
 *     request's tool definitions entirely — including tools registered on the
 *     Agent's own scope, which `tools.restrict()` cannot hide.
 *   - `get(name, agent)` still resolves deferred tools while a bridge
 *     `tool_call` dispatch is running, so real approvals, guards and events
 *     apply to the underlying tool.
 *   - `tool_search` / `tool_describe` / `tool_call` are always eager.
 *   - The settled system prompt gets a grouped manifest of deferred tools
 *     (runtime context `native-disclosure:catalog`) and loses guidance sections that
 *     belong exclusively to deferred tools.
 *
 * Presets that select their own root (for example a PTC preset) are not
 * affected: they use their nearest root. Every preset falling back to the
 * deployment root gets this disclosure.
 */
import { normalizeStaticConfig, SyncConfigStore } from './config.js'
import { NativeDisclosureEngine, BLOCKED_FROM_BRIDGE } from './engine.js'
import { ToolsRegistry } from './registry.js'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Load the host's shared tool execution pipeline.
 *
 * A linked local plugin lives outside the profile's node_modules, so bare
 * `@deepseek-ai/*` specifiers cannot resolve from this directory. The desktop
 * host is spawned as:
 *   electron(ELECTRON_RUN_AS_NODE) <entry> <runtimeDir> <projectDir> ...
 * so `process.argv[2]` is the immutable runtime directory that carries
 * `node_modules/@deepseek-ai/dsh-tools`. Electron's Node supports importing
 * from inside `app.asar`, so that path works even though plain Node cannot
 * see it.
 */
function pipelineCandidates() {
  const candidates = []
  const roots = []
  if (process.argv[2]) roots.push(process.argv[2])
  if (process.env.DSH_INSTALL_DIR) roots.push(process.env.DSH_INSTALL_DIR)
  for (const root of roots) {
    for (const rel of [
      ['node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js'],
      ['@deepseek-ai', 'dsh-tools', 'lib', 'pipeline.js'],
      ['..', 'dsh-tools', 'lib', 'pipeline.js'],
      ['..', '..', 'dsh-tools', 'lib', 'pipeline.js'],
      ['dsh-tools', 'lib', 'pipeline.js'],
    ]) {
      const file = path.join(root, ...rel)
      try {
        if (fs.existsSync(file)) candidates.push(pathToFileURL(file).href)
      } catch {}
    }
  }
  candidates.push('@deepseek-ai/dsh-tools/pipeline')
  return candidates
}

async function loadPipeline() {
  let lastError
  for (const specifier of pipelineCandidates()) {
    try {
      const mod = await import(specifier)
      if (typeof mod.ToolExecutionPipeline === 'function') return mod.ToolExecutionPipeline
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`dsh-native-disclosure: cannot load @deepseek-ai/dsh-tools/pipeline: ${errorMessage(lastError)}`)
}

const ToolExecutionPipeline = await loadPipeline()

/** Cordis plugin name. */
export const name = 'native-disclosure'
/** Tool registration, dispatch, and prompt presentation. */
export const inject = ['tools', 'systemPrompt']

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function textRender(_args, value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
}

function parseEnvelope(value) {
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object') return {}
    return parsed
  } catch {
    return {}
  }
}

/** Project the nested result's model-facing content onto the bridge result. */
function bridgeRender(args, value) {
  return parseEnvelope(value).content ?? textRender(args, value)
}

/** Carry the nested result's replayable presentation metadata. */
function bridgeMeta(_args, value) {
  return parseEnvelope(value).meta ?? null
}

/**
 * Build a bridge ToolDefinition without importing harness packages: only the
 * fields the tool registry requires (schema, canonical output, execute).
 */
function bridgeTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: options.parameters,
    output: {
      schema: { type: 'string' },
      render: options.render,
      ...options.meta === undefined ? {} : { presentationMeta: options.meta },
    },
    async execute(args, exec) {
      return options.execute(args ?? {}, exec)
    },
  }
}

function registerBridgeTools(ctx, engine) {
  // Nested dispatches run through the shared invocation pipeline as inner
  // calls of the enclosing `tool_call` execution: policy, approval, guards,
  // automatic review and session events all treat them as PTC-style nested
  // calls. The source lookup reads the inner registry (never `ctx.tools`, which
  // the root must not re-enter).
  const pipeline = new ToolExecutionPipeline(ctx, {
    get: (name, scope) => engine.definition(name, scope),
  })

  async function dispatchNested(exec, name, toolArgs, definition) {
    const session = exec.agent?.session
    const subCallId = `${String(exec.callId)}:tool:${name}`
    const schema = {
      name: definition.name,
      description: definition.description,
      parameters: structuredClone(definition.parameters),
    }
    session?.append('tool/ptc-dispatch-start', {
      rootCallId: exec.rootCallId,
      parentCallId: exec.callId,
      subCallId,
      name,
      arguments: toolArgs,
    })
    let result
    try {
      const input = {
        callId: subCallId,
        rootCallId: exec.rootCallId,
        name,
        schema,
        arguments: toolArgs,
        ...exec.agent === undefined ? {} : { agent: exec.agent },
        parent: { token: exec.token, host: exec.host },
        signal: exec.signal,
      }
      const prepared = await pipeline.prepare(input)
      if (prepared.kind === 'dispatch') {
        const outcome = await pipeline.dispatch(prepared.exec)
        result = await pipeline.complete(prepared.exec, outcome)
      } else {
        result = await pipeline.complete(prepared.exec, prepared)
      }
    } catch (error) {
      result = {
        isError: true,
        error: { message: errorMessage(error) },
        content: [{ type: 'text', text: `Error: ${errorMessage(error)}` }],
      }
    }
    session?.append('tool/ptc-dispatch', {
      rootCallId: exec.rootCallId,
      parentCallId: exec.callId,
      subCallId,
      name,
      arguments: toolArgs,
      isError: result.isError,
      ...result.error?.info === undefined ? {} : { error: result.error.info },
      content: result.content,
      ...result.meta === undefined ? {} : { meta: result.meta },
    })
    return result
  }

  // A failed nested dispatch is returned to the bridge as a ToolBatchResult,
  // but the outer call must itself fail so the model sees the real error.
  const failures = new Map()
  const observeFailure = ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'tool_call') return next()
    try {
      const result = await next()
      return result.isError ? result : failures.get(exec.token) ?? result
    } finally {
      failures.delete(exec.token)
    }
  })

  const disposers = [
    ctx.tools.register(bridgeTool({
      name: 'tool_search',
      description: 'Search the deferred tool catalog (tools hidden to save tokens) and return ranked matches. Matches fill free warm slots in the visible context for later turns without evicting tools already warm. Ranking uses the configured rerank matcher with a keyword fallback.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or a natural-language description of the tool you need.' },
          limit: { type: 'integer', description: 'Maximum number of matches to return.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      render: textRender,
      async execute(args, exec) {
        const { query, limit } = args
        if (typeof query !== 'string' || query.trim() === '') {
          throw new Error('tool_search: "query" must be a non-empty string')
        }
        if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
          throw new Error('tool_search: "limit" must be a positive integer')
        }
        try {
          const outcome = await engine.search(query, limit, exec.agent)
          await engine.warmTools(exec.agent, outcome.matches.map(match => match.name), 'fill')
          const payload = { matches: outcome.matches, mode: outcome.mode }
          if (outcome.hint !== undefined) payload.hint = outcome.hint
          return JSON.stringify(payload)
        } catch (error) {
          return JSON.stringify({ error: errorMessage(error) })
        }
      },
    })),
    ctx.tools.register(bridgeTool({
      name: 'tool_describe',
      description: 'Load the full schema (parameters and description) of one deferred tool by name. The tool becomes visible in the context for later turns.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact deferred tool name to describe.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      render: textRender,
      async execute(args, exec) {
        const { name } = args
        if (typeof name !== 'string' || name.trim() === '') {
          throw new Error('tool_describe: "name" must be a non-empty string')
        }
        const schema = engine.describe(name, exec.agent)
        if (schema === undefined) return JSON.stringify({ error: `unknown tool "${name}"` })
        await engine.warmTools(exec.agent, [name])
        return JSON.stringify(schema)
      },
    })),
    ctx.tools.register(bridgeTool({
      name: 'tool_call',
      description: 'Invoke a deferred tool by name with its arguments. The call runs as the real tool: approvals, guards, and events use the real tool name. The tool becomes visible in the context for later turns.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Exact deferred tool name to invoke.' },
          arguments: { type: 'object', description: 'Arguments object passed to the deferred tool.', additionalProperties: true },
        },
        required: ['name'],
        additionalProperties: false,
      },
      render: bridgeRender,
      meta: bridgeMeta,
      async execute(args, exec) {
        const { name, arguments: toolArgs } = args
        if (typeof name !== 'string' || name.trim() === '') {
          throw new Error('tool_call: "name" must be a non-empty string')
        }
        if (toolArgs !== undefined && (toolArgs === null || typeof toolArgs !== 'object' || Array.isArray(toolArgs))) {
          throw new Error('tool_call: "arguments" must be an object')
        }
        if (engine.isPtcRoot(exec.agent)) {
          throw new Error('tool_call is not available under another tool root (for example PTC); call the tool through that root instead')
        }
        if (BLOCKED_FROM_BRIDGE.has(name) || !engine.knowsTool(name, exec.agent)) {
          throw new Error(`tool "${name}" is not callable through tool_call`)
        }
        const definition = engine.definition(name, exec.agent)
        if (definition === undefined) {
          throw new Error(`tool "${name}" is not callable through tool_call`)
        }
        try {
          const result = await engine.withExposed(exec.agent, () => dispatchNested(exec, name, toolArgs ?? {}, definition))
          await engine.warmTools(exec.agent, [name])
          if (result.isError) {
            failures.set(exec.token, result)
            return JSON.stringify({
              ok: false,
              error: result.error?.message ?? 'tool call failed',
              content: result.content,
              meta: result.meta ?? null,
            })
          }
          for (const context of result.additionalContexts ?? []) exec.deferContext(context)
          if (result.concludesTurn) exec.concludeTurn()
          return JSON.stringify({
            ok: true,
            value: result.value,
            content: result.content,
            meta: result.meta ?? null,
          })
        } catch (error) {
          throw new Error(errorMessage(error))
        }
      },
    })),
  ]

  ctx.effect(() => () => {
    observeFailure()
    for (const dispose of disposers) dispose()
  })
}

/**
 * Install the native disclosure root, its bridge tools, and the assembly
 * manifest transform.
 * @param ctx - profile-scope Cordis context.
 * @param rawConfig - static tuning from the plugin row (optional).
 * @returns the engine instance.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeStaticConfig(rawConfig)
  const store = new SyncConfigStore(message => ctx.logger?.warn?.(message))
  const inner = new ToolsRegistry('dsh-native-disclosure root')
  const engine = new NativeDisclosureEngine(ctx, config, store, inner)
  const root = {
    register: tool => inner.register(tool),
    include: registry => inner.include(registry),
    get: (name, scope) => engine.get(name, scope),
    getAll: scope => engine.getAll(scope),
  }
  ctx.tools.setRoot(root)
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const settled = await next()
    if (config.enabled === 'off') return settled
    return engine.assemble(settled, context.scope)
  })
  registerBridgeTools(ctx, engine)
  return engine
}
