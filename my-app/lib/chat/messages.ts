import type { ChatMessageRow } from "@/lib/db/chat"
import type { LLMMessage, LLMToolCall } from "@/lib/chat/vertex"

/** Map a persisted chat message row to the provider-neutral LLM message format.
 *
 * Defensive: assistant rows that have neither content nor tool_calls carry
 * nothing for Vertex to replay (and would produce an empty model turn). They
 * are dropped (return null) so they are filtered out of the history sent to
 * the model. This guards against degenerate rows from prior turns, e.g. an
 * assistant turn that streamed no content and received no tool calls.
 *
 * Tool rows keep their `tool_call_id` and `name` — Vertex's functionResponse
 * needs the function name to pair the result with the model's functionCall.
 */
export function rowToLLM(row: ChatMessageRow): LLMMessage | null {
  if (row.role === "user") return { role: "user", content: row.content ?? "" }

  if (row.role === "assistant") {
    const tc = row.tool_calls as LLMToolCall[] | null
    const hasToolCalls = tc && tc.length > 0
    const content = row.content && row.content.length > 0 ? row.content : null

    // Drop assistant rows with no content and no tool_calls (empty model turn).
    if (!content && !hasToolCalls) return null

    const msg: LLMMessage = { role: "assistant", content }
    if (hasToolCalls) msg.tool_calls = tc
    return msg
  }

  if (row.role === "tool") {
    const meta = row.tool_calls as { tool_call_id?: string; name?: string } | null
    return {
      role: "tool",
      content: row.content ?? "",
      tool_call_id: meta?.tool_call_id ?? "",
      ...(meta?.name ? { name: meta.name } : {}),
    }
  }

  return null
}
