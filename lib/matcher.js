/**
 * Catalog ranking: optional OpenAI-compatible rerank matcher plus a
 * deterministic keyword fallback so tool_search never dead-ends.
 * Adapted from dsh-tool-search (MIT, Letter2025).
 */

/**
 * Call an OpenAI-compatible rerank endpoint (e.g. DashScope compatible-mode
 * `qwen3-reranker`). The endpoint receives `{ model, query, documents, top_n }`
 * and returns `{ results: [{ index, relevance_score }] }`.
 * @param matcher - endpoint/apiKey/model and optional topN.
 * @param query - the search query.
 * @param documents - one text per candidate.
 * @param timeoutMs - abort deadline for the request.
 * @returns hits sorted by relevance score, highest first.
 */
export async function rerank(matcher, query, documents, timeoutMs) {
  if (documents.length === 0) return []
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(matcher.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${matcher.apiKey}`,
      },
      body: JSON.stringify({
        model: matcher.model,
        query,
        documents,
        ...matcher.instruction !== undefined && matcher.instruction !== '' ? { instruction: matcher.instruction } : {},
        ...matcher.topN !== undefined ? { top_n: matcher.topN } : {},
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`rerank HTTP ${response.status}: ${detail.slice(0, 300)}`)
    }
    const data = await response.json()
    if (data === null || typeof data !== 'object' || !Array.isArray(data.results)) {
      throw new Error('malformed rerank response: results must be an array')
    }
    return data.results
      .filter(result => result !== null
        && typeof result === 'object'
        && Number.isInteger(result.index)
        && Number.isFinite(result.relevance_score ?? 0))
      .map(result => ({ index: result.index, score: result.relevance_score ?? 0 }))
      .sort((a, b) => b.score - a.score)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Semantically search the catalog through the configured rerank matcher.
 * @param matcher - the rerank configuration.
 * @param query - the model's search query.
 * @param entries - the deferred catalog rows.
 * @param limit - how many matches to return.
 * @param timeoutMs - rerank request deadline.
 * @returns matches sorted by relevance, capped at `limit`.
 */
export async function searchCatalog(matcher, query, entries, limit, timeoutMs) {
  if (entries.length === 0) return []
  const documents = entries.map(entry => `${entry.group !== undefined ? `[${entry.group}] ` : ''}${entry.name}: ${entry.description}`)
  const hits = await rerank(matcher, query, documents, timeoutMs)
  const matches = []
  const seen = new Set()
  for (const hit of hits) {
    if (matches.length >= limit) break
    const entry = entries[hit.index]
    if (entry === undefined || seen.has(entry.name)) continue
    seen.add(entry.name)
    matches.push({ name: entry.name, description: entry.description, group: entry.group, score: hit.score })
  }
  return matches
}

/** Cross-language query expansion for the keyword fallback. */
const SYNONYM_GROUPS = [
  ['截图', 'screenshot', 'snapshot'],
  ['仓库', 'repo', 'repository'],
  ['问题', 'issue'],
]

function queryTokens(normalized) {
  const tokens = new Set()
  for (const part of new Intl.Segmenter('zh', { granularity: 'word' }).segment(normalized)) {
    if (part.isWordLike) tokens.add(part.segment)
  }
  for (const group of SYNONYM_GROUPS) {
    if (group.some(term => normalized.includes(term))) {
      for (const term of group) tokens.add(term)
    }
  }
  return [...tokens]
}

/**
 * Keyword fallback search over the catalog: exact-name matches rank highest,
 * then name substring hits, group hits, and description hits.
 * @param query - the model's search query.
 * @param entries - the deferred catalog rows.
 * @param limit - how many matches to return.
 * @returns matches with a keyword score, sorted descending, capped at `limit`.
 */
export function keywordSearch(query, entries, limit) {
  if (entries.length === 0) return []
  const normalized = query.trim().toLowerCase()
  const tokens = queryTokens(normalized)
  const scored = []
  const seen = new Set()
  for (const entry of entries) {
    if (seen.has(entry.name)) continue
    const name = entry.name.toLowerCase()
    const description = entry.description.toLowerCase()
    const group = (entry.group ?? '').toLowerCase()
    let score = 0
    if (name === normalized) score += 100
    for (const token of tokens) {
      if (name.includes(token)) score += 10
      if (description.includes(token)) score += 1
      if (group.includes(token)) score += 2
    }
    if (score > 0) {
      seen.add(entry.name)
      scored.push({ entry, score })
    }
  }
  scored.sort((a, b) => {
    const exact = Number(b.entry.name.toLowerCase() === normalized) - Number(a.entry.name.toLowerCase() === normalized)
    return exact !== 0 ? exact : b.score - a.score
  })
  return scored.slice(0, limit).map(({ entry, score }) => ({
    name: entry.name,
    description: entry.description,
    group: entry.group,
    score,
  }))
}
