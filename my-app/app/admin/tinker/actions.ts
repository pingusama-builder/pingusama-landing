"use server"

import { revalidatePath } from "next/cache"
import {
  createTinkerEntry,
  updateTinkerEntry,
  deleteTinkerEntry,
  getTinkerEntries,
  getTinkerEntryBySlug,
  type TinkerEntry,
  type TinkerStatus,
  type TinkerSource,
} from "@/lib/db/tinker"
import { sanitizeSlug } from "@/lib/slug"
import { parseMarkdown } from "@/lib/markdown"
import { requireAdmin } from "@/lib/auth"

export async function getAdminTinkerEntries(
  options: { status?: TinkerStatus; limit?: number } = {},
): Promise<TinkerEntry[]> {
  await requireAdmin()
  return getTinkerEntries({ ...options, limit: options.limit ?? 100 })
}

export async function getAdminTinkerEntryBySlug(
  slug: string,
): Promise<TinkerEntry | null> {
  await requireAdmin()
  return getTinkerEntryBySlug(slug)
}

export type TinkerEntryFormData = {
  slug: string
  topic: string
  project: string
  harness: string
  prompt: string
  source: TinkerSource
  status: TinkerStatus
  sort_order: string
}

function resolveSlug(topic: string, slug: string): string {
  let next = sanitizeSlug(slug.trim() || topic.trim())
  if (!next) {
    // Chinese/non-ASCII topics sanitize to empty — fall back to a short
    // timestamp slug so the UNIQUE constraint never forces a manual slug.
    next = `entry-${Date.now().toString(36)}`
  }
  return next
}

export async function saveTinkerEntryAction(
  formData: TinkerEntryFormData,
  existingId?: string,
): Promise<
  { success: true; entry: TinkerEntry } | { success: false; error: string }
> {
  await requireAdmin()
  try {
    const slug = resolveSlug(formData.topic, formData.slug)

    // Build a clean source object — drop empty keys so the jsonb stays tidy.
    const src = formData.source
    const source: TinkerSource = {}
    if (src.label?.trim()) source.label = src.label.trim()
    if (src.url?.trim()) source.url = src.url.trim()
    if (src.path?.trim()) source.path = src.path.trim()
    if (src.note?.trim()) source.note = src.note.trim()
    // Pasted markdown transcript → render to sanitized HTML at save time,
    // mirroring the blog (rehype-sanitize via parseMarkdown). The raw markdown
    // is kept as the source of truth so the editor can re-edit it; markdown_html
    // is a render cache the public API exposes. Clearing the textarea drops
    // both keys because `source` is rebuilt from scratch each save.
    if (src.markdown?.trim()) {
      source.markdown = src.markdown.trim()
      const { html } = await parseMarkdown(src.markdown.trim())
      source.markdown_html = html
    }
    const sourceValue = Object.keys(source).length > 0 ? source : null

    const payload = {
      slug,
      topic: formData.topic.trim(),
      project: formData.project.trim() || null,
      harness: formData.harness.trim() || null,
      prompt: formData.prompt,
      source: sourceValue,
      status: formData.status,
      sort_order: Number.parseInt(formData.sort_order, 10) || 0,
    }

    let entry: TinkerEntry
    if (existingId) {
      entry = await updateTinkerEntry(existingId, payload)
    } else {
      entry = await createTinkerEntry(payload)
    }

    revalidatePath("/portrait/tinker")
    revalidatePath("/api/tinker-entries")
    revalidatePath("/admin/tinker")

    return { success: true, entry }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save tinker entry"
    return { success: false, error: message }
  }
}

export async function deleteTinkerEntryAction(
  id: string,
): Promise<{ success: true } | { success: false; error: string }> {
  await requireAdmin()
  try {
    await deleteTinkerEntry(id)
    revalidatePath("/portrait/tinker")
    revalidatePath("/api/tinker-entries")
    revalidatePath("/admin/tinker")
    return { success: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to delete tinker entry"
    return { success: false, error: message }
  }
}
