// Thin client over Google Cloud Vertex AI Gemini (REST, zero SDK).
// https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/inference
//
// The chat, companion, and helper call sites share ONE provider seam. The
// exported surface (vertexTurn / vertexStream + the message/tool types) keeps
// the same "messages in, accumulated assistant message out" contract the chat
// pipeline was built around, so the agent loop, the tool dispatcher allowlist,
// and the security boundary stay unchanged. Internally every call is translated
// into a Vertex `generateContent` / `streamGenerateContent?alt=sse` request:
//
//   • Auth is a 3-tier chain: GOOGLE_SERVICE_ACCOUNT_JSON (Vercel) →
//     GOOGLE_APPLICATION_CREDENTIALS (SA or authorized_user file) → OS
//     user-level `gcloud` ADC (local dev, zero keys in .env.local).
//   • Messages are converted to Vertex `contents[]` (system → systemInstruction,
//     assistant tool_calls → functionCall parts, tool rows → functionResponse
//     parts). The thought signature Gemini attaches to a functionCall part is
//     preserved across the tool loop (and persisted in chat_messages.tool_calls);
//     legacy history without a signature replays with the documented
//     `skip_thought_signature_validator` sentinel.
//   • Tool schemas are converted recursively to Vertex's uppercase Schema shape.
//   • Thinking parts (`part.thought === true`) NEVER reach `content` — they are
//     routed only to the separate `onReasoning` channel (the "Thinking…" panel /
//     debug log). This is the mechanical anti-leak guard.
//   • Generation caps include a thinking headroom (thought tokens count against
//     maxOutputTokens on Gemini 4; a small cap with thinking would otherwise
//     return finishReason=MAX_TOKENS with empty text).
//
// Env:
//   GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT   GCP project id (or SA project_id / ADC quota project / gcloud config)
//   GOOGLE_CLOUD_LOCATION                   Vertex location (default "global")
//   GEMINI_MODEL                            Model alias (default DEFAULT_VERTEX_MODEL)
//   GEMINI_THINKING_LEVEL                   minimal | low | medium | high (default low; minimal for tiny calls)
//   GEMINI_MAX_TOKENS                       Fallback total output budget when a caller omits maxTokens
//   GOOGLE_SERVICE_ACCOUNT_JSON             Service-account JSON (raw or single-line base64) — production
//   GOOGLE_APPLICATION_CREDENTIALS          Path to a credential JSON (CI / explicit override)
//   VERTEX_DISABLE_USER_ADC=1               Disable the OS-user ADC fallback (unit tests)

import { createSign } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_ALT_VERTEX_MODEL,
  clearRetiredVertexModels,
  getConfiguredVertexModels,
  getFallbackVertexModel,
  isModelRetiredHttpError,
  isValidVertexModelId,
  markVertexModelRetired,
  remapVertexModel,
} from "@/lib/chat/model-catalog"

export {
  DEFAULT_ALT_VERTEX_MODEL,
  clearRetiredVertexModels,
  getConfiguredVertexModels,
  isValidVertexModelId,
  remapVertexModel,
}

export interface LLMMessage {
  role: "system" | "user" | "assistant" | "tool"
  content?: string | null
  tool_calls?: LLMToolCall[]
  tool_call_id?: string // for role: "tool"
  name?: string // optional tool name for role: "tool" (Vertex functionResponse)
}

export interface LLMToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
  /** Opaque Gemini thought signature attached to the functionCall part.
   *  MUST be replayed verbatim on the model turn in later turns of the tool
   *  loop (stripping it makes Vertex reject turn 2+ with HTTP 400). */
  thoughtSignature?: string
}

export interface LLMTool {
  type: "function"
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export type ToolChoice =
  | "auto"
  | "none"
  | { type: "function"; function: { name: string } }

export interface AccumulatedMessage {
  role: "assistant"
  content: string
  tool_calls: LLMToolCall[]
  finish_reason: string | null
  response_model?: string
  fallback_from?: string
  content_chunk_types?: string[]
  reasoning_chars?: number
  text_chars?: number
  reasoning_effort_sent?: string | null
}

export const DEFAULT_VERTEX_MODEL = "gemini-4-hydrogen"
export const DEFAULT_VERTEX_LOCATION = "global"

// ── Auth (3-tier credential chain) ──────────────────────────────────────────

export type VertexCredential =
  | {
      kind: "service_account"
      source: "inline_sa_env" | "explicit_cred_file" | "os_user_adc"
      clientEmail: string
      privateKey: string
      projectId?: string
      tokenUrl: string
    }
  | {
      kind: "authorized_user"
      source: "inline_sa_env" | "explicit_cred_file" | "os_user_adc"
      clientId: string
      clientSecret: string
      refreshToken: string
      quotaProjectId?: string
      tokenUrl: string
    }

export type VertexThinkingLevel = "minimal" | "low" | "medium" | "high"

export interface VertexConfig {
  credential: VertexCredential | null
  project: string
  location: string
  model: string
  thinkingLevel: VertexThinkingLevel
  maxTokens: number
  timeoutMs: number
}

export class VertexProviderError extends Error {
  readonly status: number | null
  readonly retryable: boolean
  readonly kind?: string
  constructor(
    message: string,
    opts: { status?: number | null; retryable?: boolean; kind?: string } = {}
  ) {
    super(message)
    this.name = "VertexProviderError"
    this.status = opts.status ?? null
    this.retryable = opts.retryable ?? false
    this.kind = opts.kind
  }
}

const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token"
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform"

function intEnv(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const n = Number.parseInt(env[key] ?? "", 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function defaultGcloudDir(env: Record<string, string | undefined> = process.env): string {
  if (process.platform === "win32") {
    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
    return path.join(appData, "gcloud")
  }
  return path.join(os.homedir(), ".config", "gcloud")
}

export function readGcloudDefaultProject(
  env: Record<string, string | undefined> = process.env
): string {
  const cfgPath = path.join(defaultGcloudDir(env), "configurations", "config_default")
  if (!existsSync(cfgPath)) return ""
  try {
    const ini = readFileSync(cfgPath, "utf8")
    const m = ini.match(/^\s*project\s*=\s*([^\s#;]+)/m)
    return m ? m[1].trim() : ""
  } catch {
    return ""
  }
}

export function parseCredentialRaw(
  raw: string,
  source: VertexCredential["source"]
): VertexCredential | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const candidates = [trimmed]
  if (!trimmed.startsWith("{")) {
    try {
      candidates.push(Buffer.from(trimmed, "base64").toString("utf8"))
    } catch {
      // ignore invalid base64
    }
  }
  for (const candidate of candidates) {
    try {
      const p = JSON.parse(candidate) as Record<string, unknown>
      if (
        typeof p.client_email === "string" &&
        p.client_email.trim() &&
        typeof p.private_key === "string" &&
        p.private_key.includes("BEGIN")
      ) {
        return {
          kind: "service_account",
          source,
          clientEmail: p.client_email.trim(),
          privateKey: p.private_key,
          projectId: typeof p.project_id === "string" ? p.project_id.trim() : undefined,
          tokenUrl:
            typeof p.token_uri === "string" && p.token_uri.trim()
              ? p.token_uri.trim()
              : DEFAULT_TOKEN_URL,
        }
      }
      if (
        p.type === "authorized_user" &&
        typeof p.client_id === "string" &&
        typeof p.client_secret === "string" &&
        typeof p.refresh_token === "string"
      ) {
        return {
          kind: "authorized_user",
          source,
          clientId: p.client_id.trim(),
          clientSecret: p.client_secret.trim(),
          refreshToken: p.refresh_token.trim(),
          quotaProjectId:
            typeof p.quota_project_id === "string" ? p.quota_project_id.trim() : undefined,
          tokenUrl:
            typeof p.token_uri === "string" && p.token_uri.trim()
              ? p.token_uri.trim()
              : DEFAULT_TOKEN_URL,
        }
      }
    } catch {
      // try next form
    }
  }
  return null
}

export function resolveVertexCredential(
  env: Record<string, string | undefined> = process.env,
  opts: { allowUserAdc?: boolean } = {}
): VertexCredential | null {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const inline = parseCredentialRaw(env.GOOGLE_SERVICE_ACCOUNT_JSON, "inline_sa_env")
    if (inline) return inline
  }
  const credPath = env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (credPath) {
    try {
      return parseCredentialRaw(readFileSync(credPath, "utf8"), "explicit_cred_file")
    } catch {
      return null
    }
  }
  // Tier 3: OS user-level ADC (gcloud auth application-default login).
  if (opts.allowUserAdc !== false && env.VERTEX_DISABLE_USER_ADC !== "1") {
    const adcPath = path.join(defaultGcloudDir(env), "application_default_credentials.json")
    if (existsSync(adcPath)) {
      try {
        return parseCredentialRaw(readFileSync(adcPath, "utf8"), "os_user_adc")
      } catch {
        return null
      }
    }
  }
  return null
}

export function normalizeThinkingLevel(raw: string | undefined | null): VertexThinkingLevel | null {
  const t = (raw ?? "").trim().toLowerCase()
  if (!t) return null
  if (t === "minimal" || t === "none" || t === "off") return "minimal"
  if (t === "low") return "low"
  if (t === "medium" || t === "med") return "medium"
  if (t === "high") return "high"
  return null
}

export function vertexConfig(env: Record<string, string | undefined> = process.env): VertexConfig {
  const credential = resolveVertexCredential(env)
  const credProject =
    credential?.kind === "service_account" ? credential.projectId : credential?.quotaProjectId
  const project = (
    env.GOOGLE_CLOUD_PROJECT ??
    env.GCLOUD_PROJECT ??
    credProject ??
    (credential?.source === "os_user_adc" ? readGcloudDefaultProject(env) : "")
  ).trim()
  const location = (env.GOOGLE_CLOUD_LOCATION ?? DEFAULT_VERTEX_LOCATION).trim() || "global"
  const model = (env.GEMINI_MODEL ?? DEFAULT_VERTEX_MODEL).trim() || DEFAULT_VERTEX_MODEL
  const thinkingLevel =
    normalizeThinkingLevel(env.GEMINI_THINKING_LEVEL) ?? "low"
  const maxTokens = intEnv(env, "GEMINI_MAX_TOKENS", 24576)
  const timeoutMs = intEnv(env, "GEMINI_TIMEOUT_MS", 220000)
  return { credential, project, location, model, thinkingLevel, maxTokens, timeoutMs }
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "")
}

export function signServiceAccountJwt(
  sa: Extract<VertexCredential, { kind: "service_account" }>,
  nowSec = Math.floor(Date.now() / 1000)
): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const payload = base64Url(
    JSON.stringify({
      iss: sa.clientEmail,
      sub: sa.clientEmail,
      scope: CLOUD_PLATFORM_SCOPE,
      aud: sa.tokenUrl,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  )
  const signingInput = `${header}.${payload}`
  const signer = createSign("RSA-SHA256")
  signer.update(signingInput)
  signer.end()
  return `${signingInput}.${base64Url(signer.sign(sa.privateKey))}`
}

const tokenCache = new Map<string, { token: string; expiresAtMs: number }>()

/** Test seam: clear the in-process OAuth token cache. */
export function clearVertexTokenCache(): void {
  tokenCache.clear()
}

function requestDeadline(ms: number, parent?: AbortSignal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  const onAbort = () => controller.abort()
  if (parent) {
    if (parent.aborted) controller.abort()
    else parent.addEventListener("abort", onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer)
      parent?.removeEventListener("abort", onAbort)
    },
  }
}

export async function obtainVertexAccessToken(cfg: VertexConfig): Promise<string> {
  const cred = cfg.credential
  if (!cred) {
    throw new VertexProviderError("vertex gemini unavailable: credentials not configured", {
      retryable: false,
    })
  }
  const identityKey =
    cred.kind === "service_account"
      ? `sa::${cred.clientEmail}::${cred.tokenUrl}`
      : `user::${cred.clientId}::${cred.refreshToken.slice(-10)}::${cred.tokenUrl}`
  const now = Date.now()
  const cached = tokenCache.get(identityKey)
  if (cached && cached.expiresAtMs > now) return cached.token

  let body: URLSearchParams
  try {
    body =
      cred.kind === "service_account"
        ? new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion: signServiceAccountJwt(cred),
          })
        : new URLSearchParams({
            grant_type: "refresh_token",
            client_id: cred.clientId,
            client_secret: cred.clientSecret,
            refresh_token: cred.refreshToken,
          })
  } catch (e) {
    throw new VertexProviderError(`vertex auth signing failed: ${(e as Error).name}`, {
      retryable: false,
    })
  }

  const deadline = requestDeadline(10000)
  try {
    const res = await fetch(cred.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: deadline.signal,
    })
    if (!res.ok) {
      throw new VertexProviderError(`vertex oauth HTTP ${res.status}`, {
        status: res.status,
        retryable: res.status === 429 || res.status >= 500,
      })
    }
    const data = (await res.json()) as { access_token?: unknown; expires_in?: unknown }
    const token = typeof data.access_token === "string" ? data.access_token : ""
    if (!token) {
      throw new VertexProviderError("vertex oauth missing access_token", { retryable: false })
    }
    const ttlSec =
      typeof data.expires_in === "number" && data.expires_in > 120 ? data.expires_in : 3600
    tokenCache.set(identityKey, { token, expiresAtMs: now + (ttlSec - 60) * 1000 })
    return token
  } catch (e) {
    if (e instanceof VertexProviderError) throw e
    const aborted = deadline.signal.aborted || (e as Error).name === "AbortError"
    throw new VertexProviderError(
      aborted ? "vertex oauth timeout" : `vertex oauth network error: ${(e as Error).name}`,
      { retryable: true }
    )
  } finally {
    deadline.clear()
  }
}

export function vertexHeaders(cfg: VertexConfig, accessToken: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  }
  if (cfg.credential?.kind === "authorized_user") {
    const quotaProject = cfg.credential.quotaProjectId || cfg.project
    if (quotaProject) headers["x-goog-user-project"] = quotaProject
  }
  return headers
}

export function vertexEndpointUrl(
  project: string,
  location: string,
  model: string,
  stream = false
): string {
  const loc = location.trim() || DEFAULT_VERTEX_LOCATION
  const host = loc === "global" ? "aiplatform.googleapis.com" : `${loc}-aiplatform.googleapis.com`
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent"
  return `https://${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(loc)}/publishers/google/models/${encodeURIComponent(model)}:${action}`
}

// ── Schema + message conversion ─────────────────────────────────────────────

const VERTEX_TYPE_MAP: Record<string, string> = {
  object: "OBJECT",
  array: "ARRAY",
  string: "STRING",
  boolean: "BOOLEAN",
  integer: "INTEGER",
  number: "NUMBER",
}

/** Recursively convert standard JSON Schema into Vertex REST `Schema`.
 *  Uppercase type names; `type: ["string","null"]` + null enum values become
 *  `{ type: "STRING", nullable: true }`; unsupported meta-keys are dropped. */
export function toVertexSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return {}
  const src = schema as Record<string, unknown>
  const out: Record<string, unknown> = {}

  let nullable = src.nullable === true
  let rawType = src.type
  if (Array.isArray(rawType)) {
    const nonNull = rawType.filter((t) => t !== "null")
    if (nonNull.length !== rawType.length) nullable = true
    rawType = nonNull[0] ?? "string"
  }
  if (typeof rawType === "string") {
    out.type = VERTEX_TYPE_MAP[rawType.toLowerCase()] ?? rawType.toUpperCase()
  }
  if (nullable) out.nullable = true
  if (typeof src.description === "string") out.description = src.description
  if (Array.isArray(src.enum)) {
    const filtered = src.enum.filter((v) => v !== null)
    if (filtered.length !== src.enum.length) out.nullable = true
    out.enum = filtered
  }
  if (Array.isArray(src.required)) out.required = [...src.required]
  if (typeof src.minItems === "number") out.minItems = src.minItems
  if (typeof src.maxItems === "number") out.maxItems = src.maxItems
  if (src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)) {
    const props: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(src.properties as Record<string, unknown>)) {
      props[key] = toVertexSchema(val)
    }
    out.properties = props
  }
  if (src.items !== undefined) out.items = toVertexSchema(src.items)
  return out
}

export interface VertexPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  functionCall?: { name: string; args: Record<string, unknown>; id?: string }
  functionResponse?: { name: string; response: Record<string, unknown> }
}

export interface VertexContent {
  role: "user" | "model"
  parts: VertexPart[]
}

/** Sentinel accepted by Vertex when replaying legacy functionCall history that
 *  predates thought-signature capture (e.g. rows persisted before the Vertex
 *  migration). Preserves the tool-loop contract without a 400. */
export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator"

function parseToolArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || "{}")
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** Convert the provider-neutral message list into Vertex `contents[]` +
 *  system instruction text. Exported for unit tests. */
export function messagesToVertex(messages: LLMMessage[]): {
  system: string
  contents: VertexContent[]
} {
  const systemParts: string[] = []
  const contents: VertexContent[] = []
  const toolNamesById = new Map<string, string>()
  let pendingToolParts: VertexPart[] = []

  const flushToolParts = () => {
    if (pendingToolParts.length === 0) return
    contents.push({ role: "user", parts: pendingToolParts })
    pendingToolParts = []
  }

  for (const m of messages) {
    if (!m) continue
    if (m.role === "system") {
      if (m.content) systemParts.push(m.content)
      continue
    }
    if (m.role === "tool") {
      const name = m.name || toolNamesById.get(m.tool_call_id ?? "") || "tool"
      pendingToolParts.push({
        functionResponse: {
          name,
          response: { content: m.content ?? "" },
        },
      })
      continue
    }
    flushToolParts()

    if (m.role === "user") {
      contents.push({ role: "user", parts: [{ text: m.content ?? "" }] })
      continue
    }

    // assistant → model
    const parts: VertexPart[] = []
    if (m.content) parts.push({ text: m.content })
    for (const tc of m.tool_calls ?? []) {
      if (!tc?.function?.name) continue
      toolNamesById.set(tc.id, tc.function.name)
      parts.push({
        functionCall: {
          name: tc.function.name,
          args: parseToolArgs(tc.function.arguments),
        },
        thoughtSignature: tc.thoughtSignature || SKIP_THOUGHT_SIGNATURE,
      })
    }
    if (parts.length === 0) continue
    contents.push({ role: "model", parts })
  }
  flushToolParts()

  return { system: systemParts.join("\n\n"), contents }
}

function toVertexTools(tools?: LLMTool[]): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined
  return [
    {
      functionDeclarations: tools
        .filter((t) => t?.function?.name)
        .map((t) => ({
          name: t.function.name,
          description: t.function.description,
          parameters: toVertexSchema(t.function.parameters),
        })),
    },
  ]
}

function toToolConfig(choice?: ToolChoice): unknown {
  if (!choice) return undefined
  if (choice === "auto") return { functionCallingConfig: { mode: "AUTO" } }
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } }
  if (typeof choice === "object" && choice.function?.name) {
    return {
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: [choice.function.name],
      },
    }
  }
  return undefined
}

// ── Response parsing ────────────────────────────────────────────────────────

const FINISH_REASON_MAP: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  IMAGE_SAFETY: "content_filter",
  MALFORMED_FUNCTION_CALL: "error",
  UNEXPECTED_TOOL_CALL: "error",
}

/** Normalize Vertex's uppercase finishReason to the OpenAI-style lowercase
 *  values the rest of the app already speaks ("stop" / "length" / ...). */
export function normalizeFinishReason(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null
  const u = raw.trim().toUpperCase()
  return FINISH_REASON_MAP[u] ?? raw.trim().toLowerCase()
}

export interface ParsedVertexResponse {
  text: string
  thoughts: string
  toolCalls: LLMToolCall[]
  finishReason: string | null
  model: string
  chunkTypes: string[]
}

/** Partition Vertex response parts: thought parts go ONLY to `thoughts`;
 *  functionCall parts become tool calls (with their thoughtSignature kept);
 *  text parts assemble `text`. Pure + env-free. */
export function parseVertexResponse(responseJson: unknown): ParsedVertexResponse {
  const empty: ParsedVertexResponse = {
    text: "",
    thoughts: "",
    toolCalls: [],
    finishReason: null,
    model: "",
    chunkTypes: [],
  }
  if (!responseJson || typeof responseJson !== "object") return empty
  const obj = responseJson as {
    modelVersion?: unknown
    candidates?: Array<{ finishReason?: unknown; content?: { parts?: VertexPart[] } }>
  }
  const model = typeof obj.modelVersion === "string" ? obj.modelVersion : ""
  const cand = Array.isArray(obj.candidates) ? obj.candidates[0] : undefined
  const finishReason = normalizeFinishReason(cand?.finishReason)
  const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : []

  let text = ""
  let thoughts = ""
  const toolCalls: LLMToolCall[] = []
  const chunkTypes = new Set<string>()
  let toolIndex = 0

  for (const part of parts) {
    if (!part) continue
    if (part.thought === true) {
      chunkTypes.add("thinking")
      if (typeof part.text === "string") thoughts += part.text
      continue
    }
    if (part.functionCall && typeof part.functionCall.name === "string") {
      const fc = part.functionCall
      const id = typeof fc.id === "string" && fc.id ? fc.id : `call_gen_${toolIndex}`
      toolIndex += 1
      toolCalls.push({
        id,
        type: "function",
        function: {
          name: fc.name,
          arguments: JSON.stringify(fc.args ?? {}),
        },
        ...(typeof part.thoughtSignature === "string" && part.thoughtSignature
          ? { thoughtSignature: part.thoughtSignature }
          : {}),
      })
      continue
    }
    if (typeof part.text === "string") {
      if (part.text) {
        chunkTypes.add("text")
        text += part.text
      }
    }
  }

  return {
    text,
    thoughts,
    toolCalls,
    finishReason,
    model,
    chunkTypes: [...chunkTypes],
  }
}

// ── Request execution ───────────────────────────────────────────────────────

interface CallOptions {
  messages: LLMMessage[]
  tools?: LLMTool[]
  toolChoice?: ToolChoice
  maxTokens?: number
  model?: string
  /** Per-call thinking level override (e.g. the web-turn co-adaptive effort
   *  "low" | "medium" | "high"). Falls back to GEMINI_THINKING_LEVEL. */
  reasoningEffort?: string
  signal?: AbortSignal
  onContent?: (chunk: string) => void
  onReasoning?: (chunk: string) => void
}

// Thinking tokens count against maxOutputTokens on Gemini 4. Add a headroom
// so the visible answer is not starved into an empty finishReason=MAX_TOKENS.
const THINKING_HEADROOM: Record<VertexThinkingLevel, number> = {
  minimal: 512,
  low: 1024,
  medium: 4096,
  high: 8192,
}

function resolveThinkingLevel(opts: CallOptions, cfg: VertexConfig): VertexThinkingLevel {
  const perCall = normalizeThinkingLevel(opts.reasoningEffort)
  if (perCall) return perCall
  // Tiny helper calls (1-word classifiers / query rewrite, <= 256 tokens) always
  // stay on minimal thinking unless explicitly overridden per-call — even when
  // GEMINI_THINKING_LEVEL is raised for main synthesis turns.
  if ((opts.maxTokens ?? cfg.maxTokens) <= 256) return "minimal"
  const configured = normalizeThinkingLevel(process.env.GEMINI_THINKING_LEVEL)
  if (configured) return configured
  return cfg.thinkingLevel
}

function sanitizeErrorDetail(raw: string): string {
  try {
    const j = JSON.parse(raw) as { error?: { message?: unknown; status?: unknown } }
    const status = typeof j.error?.status === "string" ? j.error.status : ""
    const msg = typeof j.error?.message === "string" ? j.error.message : ""
    const combined = [status, msg].filter(Boolean).join(": ")
    return combined.slice(0, 240)
  } catch {
    return ""
  }
}

async function executeVertexAttempt(
  opts: CallOptions,
  stream: boolean,
  cfg: VertexConfig,
  token: string,
  body: Record<string, unknown>,
  rawRequested: string,
  model: string,
  fallbackFrom: string | undefined,
  thinkingLevel: VertexThinkingLevel,
  hasRetried: boolean
): Promise<AccumulatedMessage> {
  const url = vertexEndpointUrl(cfg.project, cfg.location, model, stream)
  const headers = vertexHeaders(cfg, token)
  if (stream) headers.Accept = "text/event-stream"

  const deadline = requestDeadline(cfg.timeoutMs, opts.signal)
  let retryWithFallback: string | null = null
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: deadline.signal,
    })

    if (!res.ok) {
      let raw = ""
      try {
        raw = await res.text()
      } catch {
        /* ignore */
      }
      if (isModelRetiredHttpError(res.status, raw) && !hasRetried) {
        const fallbackModel = getFallbackVertexModel(model)
        if (fallbackModel && fallbackModel !== model) {
          markVertexModelRetired(model)
          console.warn(
            "[vertex_model_fallback]",
            JSON.stringify({
              requested: rawRequested,
              retired: model,
              fallback: fallbackModel,
              status: res.status,
            })
          )
          retryWithFallback = fallbackModel
        }
      }
      if (!retryWithFallback) {
        const detail = sanitizeErrorDetail(raw)
        throw new VertexProviderError(
          `Vertex API error ${res.status}${detail ? `: ${detail}` : ""}`,
          {
            status: res.status,
            retryable: res.status === 429 || res.status >= 500,
            kind: res.status === 400 && /MAX_TOKENS|maxOutputTokens/i.test(raw) ? "length_cap" : undefined,
          }
        )
      }
    }

    if (!retryWithFallback) {
      if (!stream) {
        const json = (await res.json()) as unknown
        const parsed = parseVertexResponse(json)
        if (!parsed.text && parsed.toolCalls.length === 0 && parsed.finishReason === "length") {
          throw new VertexProviderError(
            "vertex finishReason=MAX_TOKENS (raise maxOutputTokens or lower thinking level)",
            { retryable: false, kind: "length_cap" }
          )
        }
        if (parsed.thoughts) opts.onReasoning?.(parsed.thoughts)
        if (parsed.text) opts.onContent?.(parsed.text)
        return {
          role: "assistant",
          content: parsed.text,
          tool_calls: parsed.toolCalls,
          finish_reason: parsed.finishReason,
          response_model: parsed.model || model || undefined,
          ...(fallbackFrom ? { fallback_from: fallbackFrom } : {}),
          content_chunk_types: parsed.chunkTypes.length ? parsed.chunkTypes : undefined,
          reasoning_chars: parsed.thoughts.length || undefined,
          text_chars: parsed.text.length || undefined,
          reasoning_effort_sent: thinkingLevel,
        }
      }

      if (!res.body) throw new VertexProviderError("Vertex stream had no body", { retryable: true })
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let content = ""
      let reasoningChars = 0
      const toolCalls: LLMToolCall[] = []
      let finishReason: string | null = null
      let responseModel = ""
      const chunkTypes = new Set<string>()
      const seenToolIds = new Map<string, LLMToolCall>()
      let toolIndex = 0

      const processLine = (line: string) => {
        if (!line.startsWith("data:")) return
        const payload = line.slice(5).trim()
        if (!payload || payload === "[DONE]") return
        let evt: unknown
        try {
          evt = JSON.parse(payload)
        } catch {
          return
        }
        const parsed = parseVertexResponse(evt)
        if (parsed.model && !responseModel) responseModel = parsed.model
        for (const t of parsed.chunkTypes) chunkTypes.add(t)
        if (parsed.finishReason) finishReason = parsed.finishReason
        if (parsed.thoughts) {
          reasoningChars += parsed.thoughts.length
          opts.onReasoning?.(parsed.thoughts)
        }
        if (parsed.text) {
          content += parsed.text
          opts.onContent?.(parsed.text)
        }
        for (const tc of parsed.toolCalls) {
          const key = tc.function.name + "::" + (tc.id || toolIndex)
          const existing = seenToolIds.get(key)
          if (existing) {
            // Defensive: merge a fragment if a provider splits a functionCall.
            existing.function.arguments = tc.function.arguments || existing.function.arguments
            if (tc.thoughtSignature) existing.thoughtSignature = tc.thoughtSignature
          } else {
            if (!tc.id || tc.id.startsWith("call_gen_")) {
              // Re-key generated ids uniquely across streamed chunks; real
              // Vertex functionCall ids are preserved verbatim.
              tc.id = `call_${toolIndex}`
            }
            toolIndex += 1
            seenToolIds.set(key, tc)
            toolCalls.push(tc)
          }
        }
      }

      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let nl: number
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          if (line) processLine(line)
        }
      }
      if (buffer.trim()) processLine(buffer.trim())

      if (!content && toolCalls.length === 0 && finishReason === "length") {
        throw new VertexProviderError(
          "vertex finishReason=MAX_TOKENS (raise maxOutputTokens or lower thinking level)",
          { retryable: false, kind: "length_cap" }
        )
      }

      return {
        role: "assistant",
        content,
        tool_calls: toolCalls.filter((tc) => tc.function.name),
        finish_reason: finishReason,
        response_model: responseModel || model || undefined,
        ...(fallbackFrom ? { fallback_from: fallbackFrom } : {}),
        content_chunk_types: chunkTypes.size ? [...chunkTypes] : undefined,
        reasoning_chars: reasoningChars || undefined,
        text_chars: content.length || undefined,
        reasoning_effort_sent: thinkingLevel,
      }
    }
  } catch (e) {
    if (e instanceof VertexProviderError) throw e
    const aborted = deadline.signal.aborted || (e as Error).name === "AbortError"
    throw new VertexProviderError(
      aborted ? "Vertex request timed out or was aborted" : `Vertex network error: ${(e as Error).name}`,
      { retryable: true }
    )
  } finally {
    deadline.clear()
  }

  return executeVertexAttempt(
    opts,
    stream,
    cfg,
    token,
    body,
    rawRequested,
    retryWithFallback,
    rawRequested,
    thinkingLevel,
    true
  )
}

async function callVertex(opts: CallOptions, stream: boolean): Promise<AccumulatedMessage> {
  const cfg = vertexConfig()
  if (!cfg.credential || !cfg.project) {
    throw new VertexProviderError("vertex gemini unavailable: credentials or project not set", {
      retryable: false,
    })
  }
  const rawRequested = (opts.model ?? "").trim() || cfg.model
  const remapped = remapVertexModel(rawRequested)
  const model = remapped.model
  const thinkingLevel = resolveThinkingLevel(opts, cfg)
  const callerMax = opts.maxTokens ?? cfg.maxTokens
  const maxOutputTokens = callerMax + THINKING_HEADROOM[thinkingLevel]

  const { system, contents } = messagesToVertex(opts.messages)
  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      maxOutputTokens,
      temperature: 0.4,
      thinkingConfig: { thinkingLevel: thinkingLevel.toUpperCase() },
    },
  }
  if (system) body.systemInstruction = { parts: [{ text: system }] }
  const tools = toVertexTools(opts.tools)
  if (tools) {
    body.tools = tools
    const toolConfig = toToolConfig(opts.toolChoice)
    if (toolConfig) body.toolConfig = toolConfig
  }

  const token = await obtainVertexAccessToken(cfg)
  return executeVertexAttempt(
    opts,
    stream,
    cfg,
    token,
    body,
    rawRequested,
    model,
    remapped.remappedFrom,
    thinkingLevel,
    false
  )
}

/** Non-streaming call (used for tool-call turns and one-shot helper calls). */
export function vertexTurn(opts: CallOptions): Promise<AccumulatedMessage> {
  return callVertex(opts, false)
}

/** Streaming call — emits content chunks via onContent, returns the full message. */
export function vertexStream(opts: CallOptions): Promise<AccumulatedMessage> {
  return callVertex(opts, true)
}

// ── Reasoning-level helper used by the chat turn ────────────────────────────

/** Every Gemini 4 model on Vertex supports thinking levels, so the web-turn
 *  co-adaptive effort is always available. Returns the default level (truthy)
 *  so callers that gate on `!!reasoningEffortForModel(model)` pass their
 *  per-turn effort through. */
export function reasoningEffortForModel(_model: string): string | undefined {
  return process.env.GEMINI_THINKING_LEVEL || "low"
}

/** Kept for compatibility with the model-control telemetry surface. */
export function getReasoningModel(): string {
  return process.env.GEMINI_MODEL || DEFAULT_VERTEX_MODEL
}
