// Live Vertex AI Gemini smoke — EXPLICIT, OPT-IN.
//
// Skipped unless RUN_LIVE_VERTEX=1:
//
//   RUN_LIVE_VERTEX=1 npx vitest run tests/live/vertex-smoke.live.test.ts
//
// Exercises the REAL shipped client (lib/chat/vertex.ts) end-to-end with
// keyless local user ADC (or GOOGLE_SERVICE_ACCOUNT_JSON in CI): a real OAuth
// exchange, a real tool-calling turn, a real thoughtSignature-replaying second
// turn, and a real SSE stream. Verifies the seven Vertex seams against the
// live API (global endpoint, schema conversion, tool signature preservation,
// thought filtering, SSE parsing).

import { describe, it, expect } from "vitest"
import {
  vertexTurn,
  vertexStream,
  clearVertexTokenCache,
  DEFAULT_VERTEX_MODEL,
  type LLMTool,
} from "@/lib/chat/vertex"

const itLive = process.env.RUN_LIVE_VERTEX === "1" ? it : it.skip
const model = process.env.GEMINI_MODEL || DEFAULT_VERTEX_MODEL

const WEATHER_TOOLS: LLMTool[] = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Get the current weather for a city.",
      parameters: {
        type: "object",
        properties: {
          city: { type: "string", description: "City name" },
          unit: { type: ["string", "null"], enum: ["C", "F", null] },
        },
        required: ["city"],
      },
    },
  },
]

describe("live Vertex Gemini smoke", () => {
  itLive("completes a tool-calling turn and replays its thoughtSignature on turn 2", async () => {
    clearVertexTokenCache()
    const userMsg = "What is the weather in Tokyo? You must call get_weather."
    const first = await vertexTurn({
      model,
      messages: [{ role: "user", content: userMsg }],
      tools: WEATHER_TOOLS,
      maxTokens: 1024,
    })
    expect(first.response_model).toBeTruthy()
    expect(first.tool_calls.length).toBeGreaterThan(0)
    const call = first.tool_calls[0]
    expect(call.function.name).toBe("get_weather")
    expect(JSON.parse(call.function.arguments)).toMatchObject({ city: "Tokyo" })
    expect(call.thoughtSignature).toBeTruthy()

    const second = await vertexTurn({
      model,
      messages: [
        { role: "user", content: userMsg },
        { role: "assistant", content: first.content || null, tool_calls: first.tool_calls },
        {
          role: "tool",
          tool_call_id: call.id,
          name: call.function.name,
          content: "Sunny, 22°C",
        },
      ],
      tools: WEATHER_TOOLS,
      maxTokens: 1024,
    })
    expect(second.finish_reason).toBe("stop")
    expect(second.content.toLowerCase()).toContain("22")
  }, 120_000)

  itLive("streams text deltas through the SSE endpoint", async () => {
    const deltas: string[] = []
    const acc = await vertexStream({
      model,
      messages: [{ role: "user", content: "Count from 1 to 5 in one short line." }],
      maxTokens: 1024,
      onContent: (d) => deltas.push(d),
    })
    expect(deltas.length).toBeGreaterThan(0)
    expect(acc.content).toMatch(/1/)
    expect(acc.finish_reason).toBe("stop")
    expect(acc.response_model).toBeTruthy()
  }, 120_000)

  itLive("replays legacy functionCall history without a signature (skip sentinel)", async () => {
    const userMsg = "Read the latest post summary. You must call read_post now."
    const tools: LLMTool[] = [
      {
        type: "function",
        function: {
          name: "read_post",
          description: "Read the newest published post.",
          parameters: { type: "object", properties: {} },
        },
      },
    ]
    const acc = await vertexTurn({
      model,
      messages: [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: null,
          // Legitimate legacy row: no thoughtSignature (pre-Vertex migration).
          tool_calls: [
            { id: "call_legacy", type: "function", function: { name: "read_post", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_legacy", name: "read_post", content: "Post body text." },
        { role: "user", content: userMsg },
      ],
      tools,
      maxTokens: 1024,
    })
    expect(acc.finish_reason).toBe("stop")
    expect(acc.tool_calls.length).toBeGreaterThan(0)
  }, 120_000)
})
