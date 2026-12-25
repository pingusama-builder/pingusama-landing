import { describe, it, expect, vi, beforeEach } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Module mock for @/lib/chat/vertex: spread the real module (so models.ts can
// read DEFAULT_VERTEX_MODEL) but drive vertexTurn with a mock in the
// classifyDifficultyHybrid tests below.
const vertexMock = vi.hoisted(() => ({ vertexTurn: vi.fn() }))

vi.mock("@/lib/chat/vertex", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/chat/vertex")
  return {
    ...actual,
    vertexTurn: vertexMock.vertexTurn,
  }
})

import {
  resolveModel,
  classifyDifficulty,
  classifyDifficultyHybrid,
  bandToTier,
  tierToReasoningEffort,
  MODEL_TIERS,
  DEFAULT_TIER,
  MODEL_PREFERENCES,
  REASONING_PREFERENCES,
} from "@/lib/chat/models"
import { DEFAULT_VERTEX_MODEL } from "@/lib/chat/vertex"

describe("bandToTier", () => {
  it("maps easy→small, medium→medium, hard→large", () => {
    expect(bandToTier("easy")).toBe("small")
    expect(bandToTier("medium")).toBe("medium")
    expect(bandToTier("hard")).toBe("large")
  })
})

describe("classifyDifficulty (heuristic)", () => {
  it("scores a short greeting as easy and not borderline", () => {
    const r = classifyDifficulty("hi")
    expect(r.band).toBe("easy")
    expect(r.borderline).toBe(false)
  })
  it("scores a long code-heavy request as hard", () => {
    const msg = "Please explain in detail and compare the tradeoffs of these five architectures, then prove correctness:\n```\ncode\n```"
    const r = classifyDifficulty(msg)
    expect(r.band).toBe("hard")
  })
  it("flags borderline messages near the medium/hard threshold", () => {
    const r = classifyDifficulty("Can you debug this small snippet for me?")
    expect(typeof r.borderline).toBe("boolean")
  })
})

describe("classifyDifficultyHybrid", () => {
  beforeEach(() => {
    vertexMock.vertexTurn.mockReset()
    delete process.env.GEMINI_MODEL
  })

  it("uses the heuristic band and skips the model when not borderline", async () => {
    const r = await classifyDifficultyHybrid("hi")
    expect(r.via).toBe("heuristic")
    expect(vertexMock.vertexTurn).not.toHaveBeenCalled()
  })

  it("calls the small tier to break ties when borderline, and uses its label", async () => {
    const msg = "debug and explain this snippet, then refactor it:\n```\nconst x = 1\n```"
    const heur = classifyDifficulty(msg)
    expect(heur.borderline).toBe(true)
    vertexMock.vertexTurn.mockResolvedValue({
      role: "assistant",
      content: "hard",
      tool_calls: [],
      finish_reason: "stop",
    })
    const r = await classifyDifficultyHybrid(msg)
    expect(r.via).toBe("small-model")
    expect(r.band).toBe("hard")
    expect(vertexMock.vertexTurn).toHaveBeenCalledTimes(1)
    // The classifier call uses the small tier, which resolves to the pinned
    // Vertex Gemini model.
    const opts = vertexMock.vertexTurn.mock.calls[0][0] as { model?: string; reasoningEffort?: string }
    expect(opts.model).toBe(MODEL_TIERS.small)
    expect(opts.model).toBe(DEFAULT_VERTEX_MODEL)
    expect(opts.reasoningEffort).toBe("minimal")
  })

  it("falls back to the heuristic band when the small-model call fails", async () => {
    const msg = "debug and explain this snippet, then refactor it:\n```\nconst x = 1\n```"
    // mockRejectedValueOnce (not persistent) — vitest 4.x flags a persistent
    // mockRejectedValue as an unhandled rejection when mockReset() runs in
    // beforeEach; the mock is called exactly once here, so Once is equivalent.
    vertexMock.vertexTurn.mockRejectedValueOnce(new Error("network down"))
    const r = await classifyDifficultyHybrid(msg)
    expect(r.via).toBe("heuristic")
  })
})

describe("resolveModel priority chain", () => {
  it("override wins over a pinned preference", () => {
    const r = resolveModel({ preference: "small", override: "large", message: "hi" })
    expect(r.tier).toBe("large")
    expect(r.modelId).toBe(MODEL_TIERS.large)
    expect(r.reason).toContain("override")
  })
  it("pinned preference wins when no override", () => {
    const r = resolveModel({ preference: "medium", override: null, message: "hi" })
    expect(r.tier).toBe("medium")
    expect(r.reason).toContain("pinned")
  })
  it("auto → classifies by difficulty", () => {
    const r = resolveModel({ preference: "auto", override: null, message: "hi" })
    expect(r.tier).toBe("small") // easy → small
    expect(r.reason).toContain("auto")
  })
  it("null preference is treated as auto", () => {
    const r = resolveModel({ preference: null, override: null, message: "hi" })
    expect(r.tier).toBe("small")
  })
  it("falls back to DEFAULT_TIER on an unknown preference", () => {
    const r = resolveModel({ preference: "bogus" as any, override: null, message: "hi" })
    expect(r.tier).toBe(DEFAULT_TIER)
  })
})

describe("MODEL_PREFERENCES & REASONING_PREFERENCES", () => {
  it("lists auto + the three tiers", () => {
    expect(MODEL_PREFERENCES).toEqual(["auto", "small", "medium", "large"])
  })

  it("maps tiers to distinct reasoning effort gears and exposes manual thinking levels", () => {
    expect(tierToReasoningEffort("small")).toBe("low")
    expect(tierToReasoningEffort("medium")).toBe("medium")
    expect(tierToReasoningEffort("large")).toBe("high")
    expect(REASONING_PREFERENCES).toEqual(["auto", "minimal", "low", "medium", "high"])
  })
})

// ── Vertex Gemini model pin (2026-12-23) ───────────────────────────────────
// Every in-site LLM call now runs on Vertex AI Gemini. MODEL_TIERS is
// module-evaluated once at import time from GEMINI_MODEL (default
// gemini-4-hydrogen); the tier names stay for the UI + routing layer.
describe("MODEL_TIERS — Vertex Gemini pin", () => {
  const modelsSrc = readFileSync(
    fileURLToPath(new URL("../../lib/chat/models.ts", import.meta.url)),
    "utf8"
  )

  it("pins every tier to the Vertex default model", () => {
    expect(MODEL_TIERS.small).toBe(DEFAULT_VERTEX_MODEL)
    expect(MODEL_TIERS.medium).toBe(DEFAULT_VERTEX_MODEL)
    expect(MODEL_TIERS.large).toBe(DEFAULT_VERTEX_MODEL)
    expect(DEFAULT_VERTEX_MODEL).toBe("gemini-4-hydrogen")
  })

  it("keeps the GEMINI_MODEL env override and references no Mistral model ids", () => {
    const code = modelsSrc
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n")
    expect(code).toContain("GEMINI_MODEL")
    expect(code).toContain("DEFAULT_VERTEX_MODEL")
    expect(code).not.toMatch(/ministral-14b-latest/)
    expect(code).not.toMatch(/mistral-(small|medium|large)-latest/)
    expect(code).not.toMatch(/mistral-medium-3-5/)
  })
})
