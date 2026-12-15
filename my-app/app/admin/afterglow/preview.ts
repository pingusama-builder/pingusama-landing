"use server"

import { requireAdmin } from "@/lib/auth"
import { renderAfterglowBodyHtml } from "@/lib/afterglow/render"

// Live preview for the 返景 body markdown textarea — same rehype-sanitize
// pipeline the public room renders from `body_html`.
export async function previewAfterglowBodyMarkdown(markdown: string): Promise<string> {
  await requireAdmin()
  return renderAfterglowBodyHtml(markdown)
}
