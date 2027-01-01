/**
 * Minimal native tool registry used as the inner store of the disclosure root.
 * Mirrors the composition semantics of @deepseek-ai/dsh-tools' NativeToolRegistry:
 * own registrations plus live inclusions, deduplicated by definition identity
 * and rejected when one name resolves to several different definitions.
 * It is dependency-free so the plugin needs no import resolution beyond Node.
 */
export class ToolsRegistry {
  constructor(label = 'native-disclosure root') {
    this.label = label
    this.own = new Map()
    this.sources = new Set()
  }

  register(tool) {
    if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name === '') {
      throw new TypeError(`${this.label}: register() needs a tool definition with a name`)
    }
    if (this.own.has(tool.name)) {
      throw new Error(`tool "${tool.name}" is already registered in ${this.label}`)
    }
    this.own.set(tool.name, tool)
    return () => {
      if (this.own.get(tool.name) === tool) this.own.delete(tool.name)
    }
  }

  include(registry) {
    this.sources.add(registry)
    return () => {
      this.sources.delete(registry)
    }
  }

  get(name, scope) {
    const found = []
    const own = this.own.get(name)
    if (own !== undefined) found.push(own)
    for (const source of this.sources) {
      const tool = source.get(name, scope)
      if (tool !== undefined) found.push(tool)
    }
    if (found.length === 0) return undefined
    const first = found[0]
    if (found.some(tool => tool !== first)) {
      throw new Error(`tool "${name}" has several definitions in ${this.label}`)
    }
    return first
  }

  getAll(scope) {
    const out = []
    const byName = new Map()
    const add = tool => {
      const previous = byName.get(tool.name)
      if (previous === undefined) {
        byName.set(tool.name, tool)
        out.push(tool)
        return
      }
      if (previous !== tool) {
        throw new Error(`tool "${tool.name}" has several definitions in ${this.label}`)
      }
    }
    for (const tool of this.own.values()) add(tool)
    for (const source of this.sources) {
      for (const tool of source.getAll(scope)) add(tool)
    }
    return out
  }
}
