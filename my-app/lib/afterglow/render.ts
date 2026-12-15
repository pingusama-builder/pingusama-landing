import { parseMarkdown } from "@/lib/markdown"

// Render an afterglow entry's markdown body to sanitized HTML at write time
// (same rehype-sanitize pipeline as the blog and 燈工房 來源). The body is
// untrusted external input: if it starts with a `---` line, gray-matter (used
// by parseMarkdown) would interpret it as frontmatter — so we prefix a blank
// line to keep it as ordinary markdown (a thematic break), never frontmatter.
export async function renderAfterglowBodyHtml(bodyMarkdown: string): Promise<string> {
  const md = bodyMarkdown.trim()
  if (!md) return ""
  const safeInput = /^---(\r?\n|$)/.test(md) ? "\n" + md : md
  const { html } = await parseMarkdown(safeInput)
  return html
}
