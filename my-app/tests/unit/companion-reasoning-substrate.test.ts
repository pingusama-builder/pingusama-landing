import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

import {
  parseVertexResponse,
  normalizeFinishReason,
  normalizeThinkingLevel,
  toVertexSchema,
  messagesToVertex,
  vertexEndpointUrl,
  vertexHeaders,
  resolveVertexCredential,
  parseCredentialRaw,
  signServiceAccountJwt,
  SKIP_THOUGHT_SIGNATURE,
  DEFAULT_VERTEX_MODEL,
  type VertexConfig,
} from "@/lib/chat/vertex"
import { generateKeyPairSync } from "node:crypto"

const vertexSrc = readFileSync(
  fileURLToPath(new URL("../../lib/chat/vertex.ts", import.meta.url)),
  "utf8"
)
const modelsSrc = readFileSync(
  fileURLToPath(new URL("../../lib/chat/models.ts", import.meta.url)),
  "utf8"
)

describe("Vertex Gemini — thought-leak guard (safety-critical)", () => {
  it("routes part.thought === true to thoughts ONLY, never into content", () => {
    const parsed = parseVertexResponse({
      modelVersion: "gemini-4-hydrogen",
      candidates: [
        {
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              { thought: true, text: "SECRET INTERNAL REASONING" },
              { text: "answer to author" },
            ],
          },
        },
      ],
    })
    expect(parsed.text).toBe("answer to author")
    expect(parsed.thoughts).toBe("SECRET INTERNAL REASONING")
    expect(parsed.text).not.toContain("SECRET")
    expect(parsed.chunkTypes).toEqual(["thinking", "text"])
  })

  it("emits ONLY text when thought and text parts interleave", () => {
    const parsed = parseVertexResponse({
      candidates: [
        {
          content: {
            parts: [
              { text: "Finding 1: " },
              { thought: true, text: "LEAKED THINKING" },
              { text: "voice is intentional." },
            ],
          },
        },
      ],
    })
    expect(parsed.text).toBe("Finding 1: voice is intentional.")
    expect(parsed.thoughts).toBe("LEAKED THINKING")
  })

  it("ignores unknown part shapes rather than stringifying them", () => {
    const parsed = parseVertexResponse({
      candidates: [{ content: { parts: [{}, { text: null } as never] } }],
    })
    expect(parsed.text).toBe("")
    expect(parsed.thoughts).toBe("")
  })

  it("extracts functionCall parts with their thoughtSignature preserved", () => {
    const parsed = parseVertexResponse({
      candidates: [
        {
          finishReason: "STOP",
          content: {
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
    expect(parsed.text).toBe("")
    expect(parsed.toolCalls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
        thoughtSignature: "sig-abc",
      },
    ])
  })

  it("the streaming/non-streaming parser guards on part.thought === true", () => {
    expect(vertexSrc).toContain("part.thought === true")
    expect(vertexSrc).toContain("onReasoning")
    // No raw concat path that could include thought text in content.
    expect(vertexSrc).not.toMatch(/content \+= part\.text/)
  })
})

describe("Vertex Gemini — finish reason + thinking level normalization", () => {
  it("normalizes uppercase Vertex finishReason to lowercase app values", () => {
    expect(normalizeFinishReason("STOP")).toBe("stop")
    expect(normalizeFinishReason("MAX_TOKENS")).toBe("length")
    expect(normalizeFinishReason("SAFETY")).toBe("content_filter")
    expect(normalizeFinishReason(null)).toBeNull()
  })

  it("maps reasoning efforts to thinking levels and folds none/off to minimal", () => {
    expect(normalizeThinkingLevel("low")).toBe("low")
    expect(normalizeThinkingLevel("HIGH")).toBe("high")
    expect(normalizeThinkingLevel("medium")).toBe("medium")
    expect(normalizeThinkingLevel("none")).toBe("minimal")
    expect(normalizeThinkingLevel("off")).toBe("minimal")
    expect(normalizeThinkingLevel("bogus")).toBeNull()
    expect(normalizeThinkingLevel(undefined)).toBeNull()
  })
})

describe("Vertex Gemini — message + schema conversion", () => {
  it("converts nullable unions and strips unsupported meta-keys", () => {
    const out = toVertexSchema({
      type: "object",
      additionalProperties: false,
      $schema: "x",
      properties: {
        secondary: { type: ["string", "null"], enum: ["Blue", "Green", null] },
        tags: { type: "array", items: { type: "string" } },
      },
    })
    expect(out).toEqual({
      type: "OBJECT",
      properties: {
        secondary: { type: "STRING", nullable: true, enum: ["Blue", "Green"] },
        tags: { type: "ARRAY", items: { type: "STRING" } },
      },
    })
  })

  it("lifts system messages to systemInstruction text and converts assistant tool calls", () => {
    const { system, contents } = messagesToVertex([
      { role: "system", content: "be brief" },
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
      { role: "assistant", content: "It is sunny.", tool_calls: [] },
    ])
    expect(system).toBe("be brief")
    expect(contents).toEqual([
      { role: "user", parts: [{ text: "weather?" }] },
      {
        role: "model",
        parts: [
          {
            functionCall: { name: "get_weather", args: { city: "Tokyo" } },
            thoughtSignature: "sig-abc",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "get_weather",
              response: { content: "Sunny 22C" },
            },
          },
        ],
      },
      { role: "model", parts: [{ text: "It is sunny." }] },
    ])
  })

  it("replays legacy functionCall history without a signature using the skip sentinel", () => {
    const { contents } = messagesToVertex([
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "read_post", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "post body" },
    ])
    const modelTurn = contents[1]
    expect(modelTurn.parts[0].thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE)
    // Tool name resolved from the preceding assistant tool_call when the tool
    // row itself has no name.
    expect(contents[2].parts[0].functionResponse?.name).toBe("read_post")
  })

  it("groups consecutive tool results into one user turn", () => {
    const { contents } = messagesToVertex([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "a", type: "function", function: { name: "one", arguments: "{}" } },
          { id: "b", type: "function", function: { name: "two", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "a", name: "one", content: "r1" },
      { role: "tool", tool_call_id: "b", name: "two", content: "r2" },
    ])
    expect(contents).toHaveLength(3)
    expect(contents[2].role).toBe("user")
    expect(contents[2].parts).toHaveLength(2)
  })
})

describe("Vertex Gemini — auth chain, endpoint hostname, headers", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })

  it("builds the global host without the global- prefix and regional hosts with it", () => {
    expect(vertexEndpointUrl("p1", "global", "gemini-4-hydrogen")).toBe(
      "https://aiplatform.googleapis.com/v1/projects/p1/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent"
    )
    expect(vertexEndpointUrl("p1", "asia-east1", "gemini-4-hydrogen", true)).toBe(
      "https://asia-east1-aiplatform.googleapis.com/v1/projects/p1/locations/asia-east1/publishers/google/models/gemini-4-hydrogen:streamGenerateContent?alt=sse"
    )
  })

  it("attaches x-goog-user-project for authorized_user ADC and omits it for service accounts", () => {
    const base: Omit<VertexConfig, "credential"> = {
      project: "proj-1",
      location: "global",
      model: DEFAULT_VERTEX_MODEL,
      thinkingLevel: "low",
      maxTokens: 1000,
      timeoutMs: 1000,
    }
    const userCfg: VertexConfig = {
      ...base,
      credential: {
        kind: "authorized_user",
        source: "os_user_adc",
        clientId: "cid",
        clientSecret: "csec",
        refreshToken: "rtok-1234567890",
        quotaProjectId: "quota-proj",
        tokenUrl: "https://oauth2.test.local/token",
      },
    }
    expect(vertexHeaders(userCfg, "tok")["x-goog-user-project"]).toBe("quota-proj")

    const saCfg: VertexConfig = {
      ...base,
      credential: {
        kind: "service_account",
        source: "inline_sa_env",
        clientEmail: "sa@proj.iam.gserviceaccount.com",
        privateKey,
        projectId: "proj-1",
        tokenUrl: "https://oauth2.test.local/token",
      },
    }
    expect(vertexHeaders(saCfg, "tok")["x-goog-user-project"]).toBeUndefined()
  })

  it("parses a base64-encoded service account from GOOGLE_SERVICE_ACCOUNT_JSON", () => {
    const sa = {
      type: "service_account",
      client_email: "sa@p.iam.gserviceaccount.com",
      private_key: privateKey,
      project_id: "p",
    }
    const b64 = Buffer.from(JSON.stringify(sa)).toString("base64")
    const cred = resolveVertexCredential(
      { GOOGLE_SERVICE_ACCOUNT_JSON: b64, VERTEX_DISABLE_USER_ADC: "1" },
      { allowUserAdc: false }
    )
    expect(cred?.kind).toBe("service_account")
    expect(cred?.kind === "service_account" && cred.projectId).toBe("p")
  })

  it("signs a well-formed RS256 service-account JWT assertion", () => {
    const sa = parseCredentialRaw(
      JSON.stringify({
        type: "service_account",
        client_email: "sa@p.iam.gserviceaccount.com",
        private_key: privateKey,
        project_id: "p",
      }),
      "inline_sa_env"
    )
    expect(sa?.kind).toBe("service_account")
    if (sa?.kind !== "service_account") return
    const jwt = signServiceAccountJwt(sa, 1700000000)
    const [header, payload, sig] = jwt.split(".")
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
    })
    const body = JSON.parse(Buffer.from(payload, "base64url").toString())
    expect(body.iss).toBe("sa@p.iam.gserviceaccount.com")
    expect(body.scope).toContain("cloud-platform")
    expect(sig.length).toBeGreaterThan(100)
  })

  it("returns null credentials when ADC is disabled and no env credential exists", () => {
    expect(resolveVertexCredential({ VERTEX_DISABLE_USER_ADC: "1" }, { allowUserAdc: false })).toBeNull()
  })
})

describe("Vertex Gemini — model pin wiring (source guards)", () => {
  it("pins every tier to the Vertex default model (no Mistral model references)", () => {
    expect(DEFAULT_VERTEX_MODEL).toBe("gemini-4-hydrogen")
    expect(modelsSrc).toContain("DEFAULT_VERTEX_MODEL")
    expect(modelsSrc).toContain("GEMINI_MODEL")
    expect(modelsSrc).not.toContain("ministral-14b-latest")
    expect(modelsSrc).not.toContain("mistral-medium-3-5")
    expect(modelsSrc).not.toMatch(/mistral-(small|medium|large)-latest/)
  })

  it("the Vertex client sends thinkingConfig and includes thinking headroom", () => {
    expect(vertexSrc).toContain("thinkingConfig")
    expect(vertexSrc).toContain("THINKING_HEADROOM")
    expect(vertexSrc).toContain("thinkingLevel")
  })
})
