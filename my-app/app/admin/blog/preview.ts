"use server"

import { parseMarkdown } from "@/lib/markdown"
import { requireAdmin } from "@/lib/auth"

export async function previewMarkdown(markdown: string): Promise<string> {
  await requireAdmin()
  const { html } = await parseMarkdown(markdown)
  return html
}
