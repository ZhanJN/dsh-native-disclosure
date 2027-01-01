/** Catalog snapshots built from registered ToolDefinitions. */
import { groupFor } from './groups.js'

/**
 * Estimate the token cost of manifest text. Conservative upper bound: CJK
 * characters at 1.5 chars/token, everything else at 4 chars/token.
 * @param text - the manifest text to budget.
 * @returns an estimated token count.
 */
export function estimateTokens(text) {
  let cjk = 0
  let other = 0
  for (const char of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff]/.test(char)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk / 1.5 + other / 4)
}

/**
 * Snapshot registered tool definitions as group-annotated catalog rows.
 * @param definitions - ToolDefinition list from the inner registry.
 * @param groups - configured groups used to annotate each tool.
 * @returns catalog rows in registry order.
 */
export function snapshotCatalog(definitions, groups) {
  return definitions.map(definition => ({
    name: definition.name,
    description: definition.description ?? '',
    parameters: definition.parameters,
    group: groupFor(definition.name, groups ?? []),
  }))
}

/**
 * Resolve the full schema for one catalog tool.
 * @param entries - the catalog snapshot.
 * @param name - the tool name to look up.
 * @returns the model-facing schema fields, or `undefined` when unknown.
 */
export function describeTool(entries, name) {
  const entry = entries.find(candidate => candidate.name === name)
  if (entry === undefined) return undefined
  return { name: entry.name, description: entry.description, parameters: entry.parameters }
}
