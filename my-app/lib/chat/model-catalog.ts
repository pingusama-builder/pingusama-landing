// Pure, zero-dependency catalog, alias remapper, validator, and retired-model
// TTL cache for Vertex AI Gemini model IDs.
//
// Kept free of internal imports so routes, server actions, tools, and tests can
// import these helpers directly even when `@/lib/chat/models` or
// `@/lib/chat/vertex` are partially mocked.

export type DirectVertexModel = `gemini-${string}`
export type LegacyModelTier = "small" | "medium" | "large"
export type ModelSelection = "auto" | LegacyModelTier | DirectVertexModel
export type ModelOverrideSelection = LegacyModelTier | DirectVertexModel

export const DEFAULT_PRIMARY_VERTEX_MODEL: DirectVertexModel = "gemini-4-hydrogen"
export const DEFAULT_ALT_VERTEX_MODEL: DirectVertexModel = "gemini-4-argon"
export const DEFAULT_CLIENT_VERTEX_MODELS: readonly DirectVertexModel[] = [
  DEFAULT_PRIMARY_VERTEX_MODEL,
  DEFAULT_ALT_VERTEX_MODEL,
]

export const VERTEX_MODEL_ID_RE = /^gemini-[a-z0-9][a-z0-9.-]{1,62}$/
export const RETIRED_MODEL_TTL_MS = 10 * 60 * 1000

const retiredModels = new Map<string, number>()

export function isValidVertexModelId(value: unknown): value is DirectVertexModel {
  return typeof value === "string" && VERTEX_MODEL_ID_RE.test(value)
}

export function isLegacyModelTier(value: unknown): value is LegacyModelTier {
  return value === "small" || value === "medium" || value === "large"
}

export function isValidModelPreference(value: unknown): value is ModelSelection {
  return value === "auto" || isLegacyModelTier(value) || isValidVertexModelId(value)
}

export function isValidOneTurnOverride(value: unknown): value is ModelOverrideSelection {
  return isLegacyModelTier(value) || isValidVertexModelId(value)
}

export function parseModelAliases(
  env: Record<string, string | undefined> = process.env
): Record<string, DirectVertexModel> {
  const rawPrimary = (env.GEMINI_MODEL ?? "").trim()
  const primary: DirectVertexModel = isValidVertexModelId(rawPrimary)
    ? rawPrimary
    : DEFAULT_PRIMARY_VERTEX_MODEL

  const rawAlt = (env.GEMINI_ALT_MODEL ?? "").trim()
  const alt: DirectVertexModel = isValidVertexModelId(rawAlt)
    ? rawAlt
    : DEFAULT_ALT_VERTEX_MODEL

  const aliases: Record<string, DirectVertexModel> = {
    hydrogen: primary,
    argon: alt,
    neon: "gemini-4-neon",
  }

  const rawList = (env.GEMINI_MODEL_ALIASES ?? "").trim()
  if (rawList) {
    for (const part of rawList.split(/[,;]+/)) {
      const m = part.trim().match(/^([^:=]+)[:=](.+)$/)
      if (!m) continue
      const from = m[1].trim().toLowerCase()
      const to = m[2].trim().toLowerCase()
      if (from && isValidVertexModelId(to)) {
        aliases[from] = to
      }
    }
  }

  return aliases
}

export function resolveAliasChain(
  key: string,
  aliases: Record<string, DirectVertexModel>
): DirectVertexModel | null {
  const start = key.trim().toLowerCase()
  if (!start) return null

  const seen = new Set<string>([start])
  let cur = start
  let hops = 0

  while (hops < 4 && Object.prototype.hasOwnProperty.call(aliases, cur)) {
    const next = aliases[cur]
    if (!next || seen.has(next)) break
    seen.add(next)
    cur = next
    hops += 1
  }

  if (hops >= 1 && isValidVertexModelId(cur)) {
    return cur
  }
  return null
}

export function normalizeModelSelectionInput(
  raw: unknown,
  env: Record<string, string | undefined> = process.env
): ModelSelection | null {
  if (typeof raw !== "string") return null
  const t = raw.trim().toLowerCase()
  if (!t) return null
  if (t === "auto" || isLegacyModelTier(t)) return t
  const aliased = resolveAliasChain(t, parseModelAliases(env))
  if (aliased) return aliased
  if (isValidVertexModelId(t)) return t
  return null
}

export function markVertexModelRetired(modelId: string, nowMs = Date.now()): void {
  const key = modelId.trim().toLowerCase()
  if (!key) return
  retiredModels.set(key, nowMs + RETIRED_MODEL_TTL_MS)
}

export function isVertexModelRetired(modelId: string, nowMs = Date.now()): boolean {
  const key = modelId.trim().toLowerCase()
  if (!key) return false
  const expiresAt = retiredModels.get(key)
  if (expiresAt === undefined) return false
  if (expiresAt <= nowMs) {
    retiredModels.delete(key)
    return false
  }
  return true
}

export function clearRetiredVertexModels(): void {
  retiredModels.clear()
}

export function isModelRetiredHttpError(status: number, rawBody: string): boolean {
  if (status === 404) return true
  if (status === 400) {
    return /publisher model[\s\S]*not found|model[\s\S]*(not[_\s-]?found|does not exist|retired|deprecated|discontinued|unknown)/i.test(
      rawBody
    )
  }
  return false
}

export function getFallbackVertexModel(
  failedModel: string,
  env: Record<string, string | undefined> = process.env
): DirectVertexModel {
  const failed = failedModel.trim().toLowerCase()
  const aliases = parseModelAliases(env)

  const aliased = resolveAliasChain(failed, aliases)
  if (aliased && aliased !== failed && !isVertexModelRetired(aliased)) {
    return aliased
  }

  const rawPrimary = (env.GEMINI_MODEL ?? "").trim()
  const resolvedPrimary =
    (rawPrimary && (resolveAliasChain(rawPrimary, aliases) ?? (isValidVertexModelId(rawPrimary) ? rawPrimary : null))) ||
    DEFAULT_PRIMARY_VERTEX_MODEL
  if (resolvedPrimary !== failed && !isVertexModelRetired(resolvedPrimary)) {
    return resolvedPrimary
  }

  const candidates: string[] = []
  const rawModels = (env.GEMINI_MODELS ?? "").trim()
  if (rawModels) {
    candidates.push(...rawModels.split(/[,;\s]+/))
  }
  if (env.GEMINI_ALT_MODEL) {
    candidates.push(env.GEMINI_ALT_MODEL)
  }
  for (const raw of candidates) {
    const t = raw.trim().toLowerCase()
    if (!t) continue
    const resolved = resolveAliasChain(t, aliases) ?? t
    if (isValidVertexModelId(resolved) && resolved !== failed && !isVertexModelRetired(resolved)) {
      return resolved
    }
  }

  return resolvedPrimary
}

export function remapVertexModel(
  requestedModel: string,
  env: Record<string, string | undefined> = process.env
): { model: string; remappedFrom?: string; reason?: "alias" | "retired_cache" } {
  const trimmed = requestedModel.trim()
  if (!trimmed) {
    return { model: (env.GEMINI_MODEL || DEFAULT_PRIMARY_VERTEX_MODEL).trim() }
  }

  const aliases = parseModelAliases(env)
  const aliased = resolveAliasChain(trimmed, aliases)
  if (aliased && aliased !== trimmed) {
    if (isVertexModelRetired(aliased)) {
      const fb = getFallbackVertexModel(aliased, env)
      return { model: fb, remappedFrom: trimmed, reason: "retired_cache" }
    }
    return { model: aliased, remappedFrom: trimmed, reason: "alias" }
  }

  if (isVertexModelRetired(trimmed)) {
    const fb = getFallbackVertexModel(trimmed, env)
    if (fb !== trimmed) {
      return { model: fb, remappedFrom: trimmed, reason: "retired_cache" }
    }
  }

  return { model: trimmed }
}

export function getConfiguredVertexModels(
  env: Record<string, string | undefined> = process.env
): DirectVertexModel[] {
  const aliases = parseModelAliases(env)
  const rawModels = (env.GEMINI_MODELS ?? "").trim()
  const rawList = rawModels
    ? rawModels.split(/[,;\s]+/)
    : [
        (env.GEMINI_MODEL || DEFAULT_PRIMARY_VERTEX_MODEL).trim(),
        (env.GEMINI_ALT_MODEL || DEFAULT_ALT_VERTEX_MODEL).trim(),
      ]

  const out: DirectVertexModel[] = []
  const seen = new Set<string>()
  for (const entry of rawList) {
    const t = entry.trim().toLowerCase()
    if (!t) continue
    const resolved = resolveAliasChain(t, aliases) ?? t
    if (!isValidVertexModelId(resolved)) continue
    if (isVertexModelRetired(resolved)) continue
    if (seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }

  return out.length > 0 ? out : [DEFAULT_PRIMARY_VERTEX_MODEL]
}
