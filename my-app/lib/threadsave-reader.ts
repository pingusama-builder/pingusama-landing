import { z } from "zod"
import type { HeroIndex, SavedThread, Snapshot } from "./threadsave-sync"
import { heroVersion } from "./threadsave-library"

export const archiveCode = z.string().regex(/^[A-Za-z0-9_-]{3,100}$/)
  .describe("Use the archive_code returned by search_threadsave, never a URL.")
const offset = z.number().int().min(0).max(100000).optional()
  .describe("Start at zero or pass next_offset from the previous page with the same filters.")
export const categoriesInput = z.strictObject({
  offset, limit: z.number().int().min(1).max(100).optional(),
})
export const searchInput = z.strictObject({
  category: z.string().trim().min(1).max(80).optional()
    .describe("Exact name of a saved category. This filter is independent of keyword search."),
  query: z.string().trim().min(1).max(180).optional()
    .describe("Search for words in saved post text, author names and replies. Leave blank by omitting for recent saves."),
  saved_from: z.iso.date().optional().describe("Inclusive Hong Kong date of saving, YYYY-MM-DD."),
  saved_through: z.iso.date().optional().describe("Inclusive Hong Kong date of saving, YYYY-MM-DD."),
  starred_only: z.boolean().optional(),
  offset, limit: z.number().int().min(1).max(10).optional().describe("Most recent matches first. Default 5."),
})
export const readInput = z.strictObject({
  archive_code: archiveCode,
  include_replies: z.boolean().optional().describe("Include saved replies when needed. Default false."),
  offset, limit: z.number().int().min(1).max(5).optional().describe("Number of text sections to read, default 4."),
})

const dateFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit",
})
function localDay(ms: number) { return ms > 0 ? dateFormat.format(ms) : null }
function root(a: SavedThread) { return a.posts.find(p => p.code === a.code) }
function original(a: SavedThread) { return root(a)?.text?.trim() || a.preview.trim() }
function permalink(url: string) {
  const u = new URL(url)
  return u.origin + u.pathname
}

export function rootImages(a: SavedThread) {
  return root(a)?.media.filter(m => m.kind === "image") ?? []
}

export function isImageOrigin(u: URL) {
  return u.protocol === "https:" && !u.port && !u.username && !u.password &&
    /(?:^|\.)(?:cdninstagram\.com|fbcdn\.net)$/.test(u.hostname)
}

function imageInfo(a: SavedThread, heroes?: HeroIndex | null) {
  const images = rootImages(a)
  if (!images.length) return { image_links: 0, hero_image: "no_saved_link" }
  if (heroVersion(heroes, a.code)) return { image_links: images.length, hero_image: "synced_thumbnail" }
  if (heroes === null) return { image_links: images.length, hero_image: "thumbnail_status_unavailable" }
  // An expiry parameter can only give a hint. Never send the signed URL,
  // request an image or claim to have inspected pixels during a text query.
  const u = new URL(images[0].url)
  const hint = u.searchParams.get("oe")
  const past = isImageOrigin(u)
    && !!hint && /^[a-f0-9]{8}$/i.test(hint) && Number.parseInt(hint, 16) * 1000 <= Date.now()
  return { image_links: images.length, hero_image: past ? "link_only_expiry_hint_passed" : "link_only" }
}

export type ReaderIndex = HeroIndex & { bookRefs?: Record<string, string> }
// Project only the fields covered by the read consent. No raw archive, notes,
// tracking parameters, device identifiers or media URLs go to the client.
function summary(a: SavedThread, heroes?: ReaderIndex | null) {
  return {
    archive_code: a.code, category: a.category, starred: a.starred, url: permalink(a.url),
    ...(a.category === "書" && heroes?.bookRefs && Object.hasOwn(heroes.bookRefs, a.code)
      ? { book_ref: heroes.bookRefs[a.code] } : {}),
    author: root(a)?.username || null, saved_at: a.savedAt ? new Date(a.savedAt).toISOString() : null,
    saved_date_hk: localDay(a.savedAt), saved_replies: a.posts.length - (root(a) ? 1 : 0),
    ...imageInfo(a, heroes), text_source: root(a)?.text?.trim() ? "post" : a.preview.trim() ? "preview" : "link_only",
  }
}

function page<T>(items: T[], start: number, size: number) {
  return { total: items.length, items: items.slice(start, start + size),
    next_offset: start + size < items.length ? start + size : null }
}

export function categories(snapshot: Snapshot, { offset = 0, limit = 50 }: z.infer<typeof categoriesInput>) {
  const counts = new Map<string, number>()
  for (const a of snapshot.archives) {
    if (a.deletedAt === 0) counts.set(a.category, (counts.get(a.category) ?? 0) + 1)
  }
  return page(snapshot.categories.map(category => ({ category, count: counts.get(category) ?? 0 })), offset, limit)
}

const normalize = (s: string) => s.trim().normalize("NFKC").toLowerCase()
function excerpt(s: string) {
  const letters = Array.from(s.replace(/\s+/gu, " ").trim())
  return letters.length > 480 ? letters.slice(0, 480).join("") + "…" : letters.join("")
}

export function search(snapshot: Snapshot, input: z.infer<typeof searchInput>, heroes?: HeroIndex | null) {
  const { category, query, saved_from, saved_through, starred_only, offset = 0, limit = 5 } = input
  if (saved_from && saved_through && saved_from > saved_through) return { error: "invalid_date_range" }
  const exact = category && (snapshot.categories.find(c => c === category)
    ?? snapshot.categories.find(c => normalize(c) === normalize(category)))
  if (category && !exact) return { error: "unknown_category", hint: "Use list_threadsave_categories to check the name." }
  const terms = query ? normalize(query).split(/\s+/u) : []
  const matches = snapshot.archives.filter(a => {
    if (a.deletedAt !== 0 || (exact && a.category !== exact) || (starred_only && !a.starred)) return false
    if (saved_from || saved_through) {
      const day = localDay(a.savedAt)
      if (!day || (saved_from && day < saved_from) || (saved_through && day > saved_through)) return false
    }
    if (!terms.length) return true
    const fields = [original(a), ...a.posts.flatMap(p => [p.username, p.text])].map(normalize)
    return terms.every(t => fields.some(f => f.includes(t)))
  }).sort((a, b) => b.savedAt - a.savedAt || a.code.localeCompare(b.code))
  const results = page(matches, offset, limit)
  return { ...results, category: exact ?? null, order: "saved_at_desc", items: results.items.map(a => {
    const reply = terms.length ? a.posts.find(p => p.code !== a.code &&
      terms.some(t => normalize(p.text).includes(t) || normalize(p.username).includes(t))) : undefined
    return { ...summary(a, heroes), excerpt: excerpt(original(a)),
      ...(reply && { matching_reply: { author: reply.username, excerpt: excerpt(reply.text) } }) }
  }) }
}

export function activeArchive(snapshot: Snapshot, code: string) {
  return snapshot.archives.find(a => a.code === code && a.deletedAt === 0)
}

export function readSaved(snapshot: Snapshot, input: z.infer<typeof readInput>, heroes?: HeroIndex | null) {
  const { archive_code, include_replies = false, offset = 0, limit = 4 } = input
  const a = activeArchive(snapshot, archive_code)
  if (!a) return { error: "not_found" }
  const posts = [
    { role: "original", code: a.code, author: root(a)?.username || null, text: original(a), url: permalink(a.url) },
    ...(include_replies ? a.posts.filter(p => p.code !== a.code).map(p => ({
      role: "reply", code: p.code, author: p.username || null, text: p.text, url: permalink(p.url),
    })) : []),
  ]
  // Keep long posts readable without truncation or splitting Unicode pairs.
  const sections = posts.flatMap(({ text, ...meta }) => {
    const chars = Array.from(text)
    const count = Math.max(1, Math.ceil(chars.length / 3000))
    return Array.from({ length: count }, (_, i) => ({
      ...meta, part: i + 1, parts: count, text: chars.slice(i * 3000, (i + 1) * 3000).join(""),
    }))
  })
  return { ...summary(a, heroes), includes_replies: include_replies, ...page(sections, offset, limit) }
}
