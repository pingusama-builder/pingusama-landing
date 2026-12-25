import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { generateKeyPairSync } from "node:crypto"
import {
  vertexTurn,
  vertexStream,
  clearVertexTokenCache,
  clearRetiredVertexModels,
  getConfiguredVertexModels,
  VertexProviderError,
  type LLMTool,
} from "@/lib/chat/vertex"

const { privateKey: TEST_PRIVATE_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
})

const TEST_SA = JSON.stringify({
  type: "service_account",
  client_email: "test@p.iam.gserviceaccount.com",
  private_key: TEST_PRIVATE_KEY,
  project_id: "test-proj",
})

const TOKEN_URL = "https://oauth2.googleapis.com/token"

describe("vertex client — request shape, thinking config, parsing", () => {
  const originalFetch = globalThis.fetch
  const originalEnv = { ...process.env }
  let calls: { url: string; init: RequestInit }[]
  let respondToGeneration: (url: string, init: RequestInit) => Response | Promise<Response>

  function jsonResponse(obj: unknown, status = 200): Response {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  }

  function lastGenerationCall() {
    const found = [...calls].reverse().find((c) => c.url !== TOKEN_URL)
    if (!found) throw new Error("no Vertex generation call recorded")
    return {
      url: found.url,
      init: found.init,
      body: JSON.parse(found.init.body as string) as Record<string, unknown>,
    }
  }

  beforeEach(() => {
    calls = []
    respondToGeneration = () =>
      jsonResponse({
        modelVersion: "gemini-4-hydrogen",
        candidates: [
          { finishReason: "STOP", content: { role: "model", parts: [{ text: "ok" }] } },
        ],
      })
    globalThis.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const requestInit = init ?? {}
      calls.push({ url, init: requestInit })
      if (url === TOKEN_URL) {
        return jsonResponse({ access_token: "tok", expires_in: 3600 })
      }
      return respondToGeneration(url, requestInit)
    }) as unknown as typeof fetch

    clearVertexTokenCache()
    clearRetiredVertexModels()
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS
    delete process.env.GOOGLE_CLOUD_PROJECT
    delete process.env.GCLOUD_PROJECT
    delete process.env.GOOGLE_CLOUD_LOCATION
    delete process.env.GEMINI_MODEL
    delete process.env.GEMINI_ALT_MODEL
    delete process.env.GEMINI_MODELS
    delete process.env.GEMINI_MODEL_ALIASES
    delete process.env.GEMINI_THINKING_LEVEL
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = TEST_SA
    process.env.VERTEX_DISABLE_USER_ADC = "1"
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k]
    }
    for (const [k, v] of Object.entries(originalEnv)) process.env[k] = v as string
    vi.clearAllMocks()
    clearVertexTokenCache()
    clearRetiredVertexModels()
  })

  it("calls Vertex global endpoint with service-account auth and the per-call model", async () => {
    await vertexTurn({
      model: "gemini-4-argon",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
    })
    const call = lastGenerationCall()
    expect(call.url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/test-proj/locations/global/publishers/google/models/gemini-4-argon:generateContent"
    )
    const headers = call.init.headers as Record<string, string>
    expect(headers.Authorization).toBe("Bearer tok")
    expect(headers["x-goog-user-project"]).toBeUndefined()
    expect(call.body.contents).toEqual([{ role: "user", parts: [{ text: "hi" }] }])
  })

  it("maps reasoningEffort to thinkingConfig.thinkingLevel and falls back to LOW", async () => {
    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
      reasoningEffort: "high",
    })
    expect(
      (lastGenerationCall().body.generationConfig as Record<string, unknown>).thinkingConfig
    ).toEqual({ thinkingLevel: "HIGH" })

    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
    })
    expect(
      (lastGenerationCall().body.generationConfig as Record<string, unknown>).thinkingConfig
    ).toEqual({ thinkingLevel: "LOW" })
  })

  it("uses MINIMAL thinking for tiny helper calls and adds thinking headroom to maxOutputTokens", async () => {
    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "classify" }],
      maxTokens: 8,
    })
    const gen = lastGenerationCall().body.generationConfig as {
      thinkingConfig: { thinkingLevel: string }
      maxOutputTokens: number
    }
    expect(gen.thinkingConfig.thinkingLevel).toBe("MINIMAL")
    expect(gen.maxOutputTokens).toBeGreaterThan(8)

    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1200,
      reasoningEffort: "medium",
    })
    const gen2 = lastGenerationCall().body.generationConfig as {
      thinkingConfig: { thinkingLevel: string }
      maxOutputTokens: number
    }
    expect(gen2.thinkingConfig.thinkingLevel).toBe("MEDIUM")
    expect(gen2.maxOutputTokens).toBeGreaterThan(1200)
  })

  it("honors GEMINI_THINKING_LEVEL as the default level while keeping tiny <=256 helper calls on MINIMAL", async () => {
    process.env.GEMINI_THINKING_LEVEL = "minimal"
    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
    })
    expect(
      (lastGenerationCall().body.generationConfig as Record<string, unknown>).thinkingConfig
    ).toEqual({ thinkingLevel: "MINIMAL" })

    // Even when GEMINI_THINKING_LEVEL is raised to "high", a tiny 8-token
    // 1-word classifier call stays on MINIMAL unless overridden per-call.
    process.env.GEMINI_THINKING_LEVEL = "high"
    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "classify" }],
      maxTokens: 8,
    })
    expect(
      (lastGenerationCall().body.generationConfig as Record<string, unknown>).thinkingConfig
    ).toEqual({ thinkingLevel: "MINIMAL" })
  })

  it("routes thought parts to onReasoning only — never into content", async () => {
    respondToGeneration = () =>
      jsonResponse({
        modelVersion: "gemini-4-hydrogen",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                { thought: true, text: "SECRET REASONING" },
                { text: "visible answer" },
              ],
            },
          },
        ],
      })
    const reasoning: string[] = []
    const content: string[] = []
    const acc = await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
      onContent: (c) => content.push(c),
      onReasoning: (r) => reasoning.push(r),
    })
    expect(acc.content).toBe("visible answer")
    expect(acc.content).not.toContain("SECRET")
    expect(content.join("")).toBe("visible answer")
    expect(reasoning.join("")).toBe("SECRET REASONING")
    expect(acc.finish_reason).toBe("stop")
    expect(acc.response_model).toBe("gemini-4-hydrogen")
  })

  it("converts tool definitions to Vertex functionDeclarations (uppercase schema)", async () => {
    const tools: LLMTool[] = [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get weather for a city",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      },
    ]
    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "weather?" }],
      tools,
      maxTokens: 1000,
    })
    const body = lastGenerationCall().body as {
      tools: { functionDeclarations: { name: string; parameters: { type: string } }[] }[]
    }
    expect(body.tools[0].functionDeclarations[0].name).toBe("get_weather")
    expect(body.tools[0].functionDeclarations[0].parameters.type).toBe("OBJECT")
  })

  it("returns functionCall tool_calls with their thoughtSignature + normalized finish_reason", async () => {
    respondToGeneration = () =>
      jsonResponse({
        modelVersion: "gemini-4-hydrogen",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                {
                  functionCall: { name: "get_weather", args: { city: "Tokyo" }, id: "call_1" },
                  thoughtSignature: "sig-abc",
                },
              ],
            },
          },
        ],
      })
    const acc = await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "weather?" }],
      maxTokens: 1000,
    })
    expect(acc.tool_calls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
        thoughtSignature: "sig-abc",
      },
    ])
    expect(acc.finish_reason).toBe("stop")
  })

  it("replays tool history preserving the thoughtSignature and pairing functionResponse by name", async () => {
    respondToGeneration = () =>
      jsonResponse({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Sunny." }] } }],
      })
    await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
              thoughtSignature: "sig-abc",
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "Sunny 22C" },
      ],
      maxTokens: 1000,
    })
    const body = lastGenerationCall().body as {
      systemInstruction: { parts: { text: string }[] }
      contents: { role: string; parts: Record<string, unknown>[] }[]
    }
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] })
    expect(body.contents[1]).toEqual({
      role: "model",
      parts: [
        {
          functionCall: { name: "get_weather", args: { city: "Tokyo" } },
          thoughtSignature: "sig-abc",
        },
      ],
    })
    expect(body.contents[2]).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            name: "get_weather",
            response: { content: "Sunny 22C" },
          },
        },
      ],
    })
  })

  it("streams SSE content deltas and filters thought parts", async () => {
    respondToGeneration = () => {
      const sse = [
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hel"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"role":"model","parts":[{"thought":true,"text":"SECRET"},{"text":"lo"}]},"finishReason":"STOP"}],"modelVersion":"gemini-4-hydrogen"}\n\n',
      ].join("")
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    const deltas: string[] = []
    const thoughts: string[] = []
    const acc = await vertexStream({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
      onContent: (c) => deltas.push(c),
      onReasoning: (r) => thoughts.push(r),
    })
    expect(deltas).toEqual(["Hel", "lo"])
    expect(acc.content).toBe("Hello")
    expect(acc.content).not.toContain("SECRET")
    expect(thoughts.join("")).toBe("SECRET")
    expect(acc.finish_reason).toBe("stop")
    expect(acc.response_model).toBe("gemini-4-hydrogen")
  })

  it("streams and accumulates functionCall parts with thoughtSignature", async () => {
    respondToGeneration = () => {
      const sse = [
        'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"get_weather","args":{"city":"Tokyo"},"id":"call_9"},"thoughtSignature":"sig-stream"}]}}]}\n\n',
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":""}]},"finishReason":"STOP"}],"modelVersion":"gemini-4-hydrogen"}\n\n',
      ].join("")
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
    const acc = await vertexStream({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "weather?" }],
      maxTokens: 1000,
    })
    expect(acc.tool_calls).toHaveLength(1)
    expect(acc.tool_calls[0].id).toBe("call_9")
    expect(acc.tool_calls[0].function.name).toBe("get_weather")
    expect(acc.tool_calls[0].thoughtSignature).toBe("sig-stream")
    expect(acc.finish_reason).toBe("stop")
  })

  it("classifies an empty MAX_TOKENS response as a non-retryable length_cap error", async () => {
    respondToGeneration = () =>
      jsonResponse({ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }] })
    await expect(
      vertexTurn({
        model: "gemini-4-hydrogen",
        messages: [{ role: "user", content: "long task" }],
        maxTokens: 100,
      })
    ).rejects.toMatchObject({ name: "VertexProviderError", retryable: false, kind: "length_cap" })
  })

  it("wraps upstream failures in a typed sanitized error (retryable on 5xx, not on 400)", async () => {
    respondToGeneration = () =>
      jsonResponse({ error: { status: "INTERNAL", message: "upstream exploded" } }, 500)
    await expect(
      vertexTurn({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] })
    ).rejects.toMatchObject({ name: "VertexProviderError", status: 500, retryable: true })

    respondToGeneration = () =>
      jsonResponse({ error: { status: "INVALID_ARGUMENT", message: "bad request" } }, 400)
    const err = await vertexTurn({
      model: "gemini-4-hydrogen",
      messages: [{ role: "user", content: "hi" }],
    }).catch((e) => e)
    expect(err).toBeInstanceOf(VertexProviderError)
    expect(err.status).toBe(400)
    expect(err.retryable).toBe(false)
  })

  it("fails closed with a clear error when no credential/project is available", async () => {
    delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    process.env.VERTEX_DISABLE_USER_ADC = "1"
    await expect(
      vertexTurn({ model: "gemini-4-hydrogen", messages: [{ role: "user", content: "hi" }] })
    ).rejects.toThrow(/credentials or project not set|credentials not configured/)
  })

  it("remaps retired aliases via GEMINI_MODEL_ALIASES without code changes", async () => {
    process.env.GEMINI_MODEL_ALIASES = "gemini-4-argon:gemini-4-neon"
    respondToGeneration = () =>
      jsonResponse({
        modelVersion: "gemini-4-neon",
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "neon ok" }] } }],
      })
    const acc = await vertexTurn({
      model: "gemini-4-argon",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1000,
    })
    expect(lastGenerationCall().url).toContain("/models/gemini-4-neon:generateContent")
    expect(acc.content).toBe("neon ok")
    expect(acc.fallback_from).toBe("gemini-4-argon")
  })

  it("falls back transparently on HTTP 404 retired model and caches the retirement (turn + stream)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      respondToGeneration = (url) => {
        if (url.includes("/models/gemini-4-argon:")) {
          return jsonResponse(
            { error: { status: "NOT_FOUND", message: "Publisher Model gemini-4-argon was not found" } },
            404
          )
        }
        if (url.includes(":streamGenerateContent")) {
          const sse =
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"stream ok"}]},"finishReason":"STOP"}],"modelVersion":"gemini-4-hydrogen"}\n\n'
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
        }
        return jsonResponse({
          modelVersion: "gemini-4-hydrogen",
          candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "fallback ok" }] } }],
        })
      }

      const acc1 = await vertexTurn({
        model: "gemini-4-argon",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 1000,
      })
      expect(acc1.content).toBe("fallback ok")
      expect(acc1.fallback_from).toBe("gemini-4-argon")
      const genUrls1 = calls.filter((c) => c.url !== TOKEN_URL).map((c) => c.url)
      expect(genUrls1).toHaveLength(2)
      expect(genUrls1[0]).toContain("/models/gemini-4-argon:generateContent")
      expect(genUrls1[1]).toContain("/models/gemini-4-hydrogen:generateContent")
      expect(warnSpy).toHaveBeenCalled()

      // Second call skips the 404 round-trip and hits gemini-4-hydrogen directly.
      calls = []
      const acc2 = await vertexStream({
        model: "gemini-4-argon",
        messages: [{ role: "user", content: "hi again" }],
        maxTokens: 1000,
      })
      expect(acc2.content).toBe("stream ok")
      expect(acc2.fallback_from).toBe("gemini-4-argon")
      const genUrls2 = calls.filter((c) => c.url !== TOKEN_URL).map((c) => c.url)
      expect(genUrls2).toHaveLength(1)
      expect(genUrls2[0]).toContain("/models/gemini-4-hydrogen:streamGenerateContent")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("also triggers fallback on stream 404 before any SSE bytes are emitted", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      respondToGeneration = (url) => {
        if (url.includes("/models/gemini-4-argon:")) {
          return jsonResponse(
            { error: { status: "NOT_FOUND", message: "Publisher Model gemini-4-argon was not found" } },
            404
          )
        }
        const sse =
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"recovered stream"}]},"finishReason":"STOP"}],"modelVersion":"gemini-4-hydrogen"}\n\n'
        return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
      }
      const chunks: string[] = []
      const acc = await vertexStream({
        model: "gemini-4-argon",
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 1000,
        onContent: (c) => chunks.push(c),
      })
      expect(chunks.join("")).toBe("recovered stream")
      expect(acc.fallback_from).toBe("gemini-4-argon")
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("builds the configured model catalog with defaults and GEMINI_MODEL_ALIASES rotation", () => {
    expect(getConfiguredVertexModels({})).toEqual(["gemini-4-hydrogen", "gemini-4-argon"])
    expect(
      getConfiguredVertexModels({
        GEMINI_MODELS: "gemini-4-hydrogen,gemini-4-argon,gemini-4-neon",
        GEMINI_MODEL_ALIASES: "gemini-4-argon:gemini-4-neon",
      })
    ).toEqual(["gemini-4-hydrogen", "gemini-4-neon"])
  })
})
