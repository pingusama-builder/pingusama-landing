// Model registry + difficulty routing for the companion.
// Resolves which model answers a turn: a one-turn override wins, then a pinned
// per-thread preference, then difficulty-based auto-routing on `auto`, then the
// default tier. The hybrid classifier scores a message with a cheap heuristic
// and only spends a small-model call when the score lands in a borderline band.
//
// 2026-12-23 — every in-site LLM call now runs on Google Cloud Vertex AI
// Gemini (lib/chat/vertex.ts). One canonical model constant moves every tier
// at once; GEMINI_MODEL overrides it per environment. The tier names stay so
// the UI, per-thread preference, and difficulty classifier are unchanged; they
// now all resolve to the same Vertex model.

import { vertexTurn, DEFAULT_VERTEX_MODEL } from "@/lib/chat/vertex"
import {
  type DirectVertexModel,
  isValidVertexModelId,
  isValidModelPreference,
  remapVertexModel,
} from "@/lib/chat/model-catalog"

export type { DirectVertexModel }
export { isValidVertexModelId, isValidModelPreference, remapVertexModel }

export type ModelTier = "small" | "medium" | "large"
export type ModelOverride = ModelTier | DirectVertexModel
export type ModelPreference = "auto" | ModelTier | DirectVertexModel
export type DifficultyBand = "easy" | "medium" | "hard"
export type ReasoningEffort = "minimal" | "low" | "medium" | "high"
export type ReasoningPreference = "auto" | ReasoningEffort

// The single Vertex AI Gemini model every tier resolves to by default (verified
// live on Vertex 2026-12-23: gemini-4-hydrogen, tools + streaming + 1M context).
// Optional GEMINI_MODEL_SMALL / _MEDIUM / _LARGE overrides allow splitting
// tiers onto distinct Vertex aliases without code edits.
export const COMPANION_MODEL = process.env.GEMINI_MODEL || DEFAULT_VERTEX_MODEL

export const MODEL_TIERS: Record<ModelTier, string> = {
  small: process.env.GEMINI_MODEL_SMALL || COMPANION_MODEL,
  medium: process.env.GEMINI_MODEL_MEDIUM || COMPANION_MODEL,
  large: process.env.GEMINI_MODEL_LARGE || COMPANION_MODEL,
}

// On a single reasoning substrate, tiers shift Vertex thinkingLevel gears:
// small (quick factual / line edit) → low; medium (focused synthesis) → medium;
// large (architecture / code / full-draft & fiction review) → high.
export const TIER_REASONING_EFFORT: Record<ModelTier, ReasoningEffort> = {
  small: "low",
  medium: "medium",
  large: "high",
}

export function tierToReasoningEffort(tier: ModelTier): ReasoningEffort {
  return TIER_REASONING_EFFORT[tier] ?? "medium"
}

export const REASONING_PREFERENCES: ReasoningPreference[] = [
  "auto",
  "minimal",
  "low",
  "medium",
  "high",
]

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === "minimal" || value === "low" || value === "medium" || value === "high"
}

export function isReasoningPreference(value: unknown): value is ReasoningPreference {
  return value === "auto" || isReasoningEffort(value)
}

export const DEFAULT_TIER: ModelTier = "medium"

export const MODEL_PREFERENCES: ModelPreference[] = ["auto", "small", "medium", "large"]

// Difficulty verbs that push a message toward harder bands.
const HARD_VERBS = ["explain", "compare", "architect", "prove", "debug", "refactor", "design", "analyze", "derive"]
const MEDIUM_VERBS = ["why", "how", "tradeoff", "review", "outline", "summarize"]

// Band score thresholds. The borderline band straddles the medium/hard line.
const EASY_MAX = 6
const MEDIUM_MAX = 14
const BORDERLINE_LO = 10 // below this → not borderline (clearly easy or medium)
const BORDERLINE_HI = 18 // above this → not borderline (clearly hard)

export function bandToTier(band: DifficultyBand): ModelTier {
  if (band === "easy") return "small"
  if (band === "hard") return "large"
  return "medium"
}

export function classifyDifficulty(message: string): {
  score: number
  band: DifficultyBand
  borderline: boolean
} {
  const text = message.toLowerCase()
  let score = 0

  // Length signal.
  const len = message.length
  if (len > 120) score += 4
  if (len > 400) score += 4
  if (len > 900) score += 4

  // Code blocks / inline code push toward harder.
  if (/```/.test(message)) score += 5
  if (/`[^`]+`/.test(message)) score += 1

  // Multi-step verbs.
  for (const v of HARD_VERBS) if (text.includes(v)) score += 3
  for (const v of MEDIUM_VERBS) if (text.includes(v)) score += 2

  // Multi-part requests ("then", "and then", numbered lists).
  if (/\bthen\b/.test(text)) score += 2
  if (/\b\d+\.\s/.test(text)) score += 2 // numbered steps

  let band: DifficultyBand
  if (score <= EASY_MAX) band = "easy"
  else if (score <= MEDIUM_MAX) band = "medium"
  else band = "hard"

  const borderline = score >= BORDERLINE_LO && score <= BORDERLINE_HI
  return { score, band, borderline }
}

/** Parse a difficulty label out of a small-model response. */
function parseBand(raw: string): DifficultyBand | null {
  const t = raw.toLowerCase()
  if (t.includes("easy")) return "easy"
  if (t.includes("hard")) return "hard"
  if (t.includes("medium")) return "medium"
  return null
}

export async function classifyDifficultyHybrid(message: string): Promise<{
  band: DifficultyBand
  via: "heuristic" | "small-model"
}> {
  const h = classifyDifficulty(message)
  if (!h.borderline) return { band: h.band, via: "heuristic" }
  try {
    const acc = await vertexTurn({
      model: MODEL_TIERS.small,
      messages: [
        {
          role: "system",
          content:
            "You classify the difficulty of a user's request for a chat assistant. Reply with exactly one word: easy, medium, or hard. easy = quick factual/greeting; medium = a focused explanation or single debug; hard = multi-step design, compare, prove, or long code-heavy tasks.",
        },
        { role: "user", content: message.slice(0, 1000) },
      ],
      maxTokens: 8,
      reasoningEffort: "minimal",
    })
    const label = parseBand(acc.content)
    if (label) return { band: label, via: "small-model" }
    return { band: h.band, via: "heuristic" } // unparsable → trust heuristic
  } catch {
    return { band: h.band, via: "heuristic" } // never block the turn
  }
}

export function resolveModel(opts: {
  preference?: ModelPreference | null
  override?: ModelOverride | null
  message: string
}): { tier: ModelTier; modelId: string; reason: string } {
  const override = opts.override ?? null
  if (override && (override === "small" || override === "medium" || override === "large")) {
    return { tier: override, modelId: MODEL_TIERS[override], reason: `override (${override})` }
  }
  if (override && isValidVertexModelId(override)) {
    const h = classifyDifficulty(opts.message)
    const tier = bandToTier(h.band)
    const modelId = remapVertexModel(override).model
    return { tier, modelId, reason: `override (${modelId})` }
  }
  const pref = opts.preference ?? "auto"
  if (pref === "small" || pref === "medium" || pref === "large") {
    return { tier: pref, modelId: MODEL_TIERS[pref], reason: `pinned (${pref})` }
  }
  if (isValidVertexModelId(pref)) {
    const h = classifyDifficulty(opts.message)
    const tier = bandToTier(h.band)
    const modelId = remapVertexModel(pref).model
    return { tier, modelId, reason: `pinned (${modelId})` }
  }
  if (pref === "auto") {
    // Synchronous path is unavailable (the hybrid classifier is async); resolveModel
    // uses the pure heuristic for auto so the resolver stays sync. The route calls
    // classifyDifficultyHybrid directly on the auto path and passes the resolved tier
    // back in via the override mechanism (see route pipeline).
    const h = classifyDifficulty(opts.message)
    const tier = bandToTier(h.band)
    return { tier, modelId: MODEL_TIERS[tier], reason: `auto → ${tier} (heuristic)` }
  }
  // Unknown preference → default.
  return { tier: DEFAULT_TIER, modelId: MODEL_TIERS[DEFAULT_TIER], reason: `default (${DEFAULT_TIER})` }
}