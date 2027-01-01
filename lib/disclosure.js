/** Disclosure-tier decision and manifest shaping for the native root. */
import { buildGroupedManifest, buildGroupSummary } from './groups.js'
import { estimateTokens } from './catalog.js'

/** Runtime-context name the catalog manifest rides under. */
export const MANIFEST_CONTEXT = 'native-disclosure:catalog'

/** Framing header prepended to every manifest. */
export const MANIFEST_HEADER = 'Deferred tool catalog — these tools are NOT directly callable. To use one, call tool_search to find it, tool_describe to load its schema, or tool_call to invoke it. A searched, described, or called tool is injected into your visible tools for later turns.'

/**
 * Decide the disclosure tier. Tier 0 keeps the surface untouched; tiers 1-3
 * use a progressively cheaper listing.
 * @param input - the tier inputs.
 * @returns the tier for this assembly.
 */
export function computeTier(input) {
  if (input.deferredSize === 0) return 0
  if (!input.forced && input.catalogSize <= input.minCatalogSize) return 0
  if (input.manifestTokens <= input.budget) return 1
  if (input.namesOnlyTokens <= input.budget) return 2
  return 3
}

/** The listing budget: `min(thresholdPct% × contextWindow, listingMaxTokens)`. */
export function budgetFor(thresholdPct, contextWindow, listingMaxTokens) {
  return Math.min((thresholdPct / 100) * contextWindow, listingMaxTokens)
}

/**
 * Build the deferred-tool manifest text for a resolved tier.
 * @param deferred - deferred catalog rows.
 * @param tier - resolved disclosure tier (1-3).
 * @param header - framing header.
 * @returns the manifest text (empty when no deferred tools).
 */
export function buildManifest(deferred, tier, header = MANIFEST_HEADER) {
  if (tier === 0 || deferred.length === 0) return ''
  const listing = tier === 1
    ? buildGroupedManifest(deferred, 'full')
    : tier === 2
      ? buildGroupedManifest(deferred, 'names')
      : buildGroupSummary(deferred)
  return `${header}\n\n${listing}`
}

/**
 * Append (or replace) the manifest as a runtime context on the settled
 * assembly. Contexts survive a complete-prompt section replacement.
 * @param assembly - the settled assembly from the waterfall chain.
 * @param manifest - the manifest text; empty contributes nothing.
 * @returns the assembly carrying the manifest context.
 */
export function withManifest(assembly, manifest) {
  if (manifest === '') return assembly
  const contexts = (assembly.contexts ?? []).filter(context => context.name !== MANIFEST_CONTEXT)
  return { ...assembly, contexts: [...contexts, { name: MANIFEST_CONTEXT, text: manifest }] }
}

export { estimateTokens }
