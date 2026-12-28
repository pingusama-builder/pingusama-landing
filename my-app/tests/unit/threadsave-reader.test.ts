import { describe, expect, it } from "vitest"
import { activeArchive, categories, readInput, readSaved, search, searchInput } from "@/lib/threadsave-reader"
import { validateSnapshot } from "@/lib/threadsave-sync"
import { readImage } from "@/lib/threadsave-image"
import { snapshot } from "../fixtures/threadsave"

function saved() {
  const data = snapshot()
  data.categories.push("書")
  const first = data.archives[0]
  first.category = "書"
  first.url += "?tracking=PRIVATE"
  first.note = "PRIVATE-EDITOR"
  first.captureNote = "PRIVATE-CAPTURE"
  first.sharedText = "PRIVATE-SHARE"
  first.savedAt = Date.parse("2026-12-31T16:00:00Z")
  first.posts[0].text = "一本好書"
  first.posts[0].media[0].url = "https://cdninstagram.com/test.jpg?signature=PRIVATE"
  first.posts.unshift({ ...first.posts[0], code: "reply", username: "reader", text: "呢本係講地質學",
    parentCode: first.code, url: "https://www.threads.com/@reader/post/reply?ref=PRIVATE" })
  for (const [i, code] of ["saved2", "saved3", "deleted"].entries()) {
    data.archives.push({ ...first, code, url: "https://www.threads.net/t/" + code,
      category: i === 1 ? "學習 📚" : "書", starred: false, posts: [], preview: i === 2 ? "PRIVATE-DELETED" : "書評",
      savedAt: first.savedAt + (i === 0 ? -1000 : 1000), capturedAt: first.savedAt + 60000,
      deletedAt: i === 2 ? first.savedAt + 90000 : 0 })
  }
  return validateSnapshot(data)
}

describe("Threadsave private read projection", () => {
  it("distinguishes an exact category from a keyword and orders by save time in Hong Kong", () => {
    const s = saved()
    expect(categories(s, {}).items.find(c => c.category === "書")?.count).toBe(2)
    expect(search(s, { category: "書", limit: 1 })).toMatchObject({
      total: 2, next_offset: 1, items: [{ archive_code: "ROOT123", author: "alice", saved_date_hk: "2027-01-01",
        excerpt: "一本好書", image_links: 1, saved_replies: 1, url: "https://www.threads.com/@alice/post/ROOT123" }],
    })
    expect(search(s, { category: "書", offset: 1 })).toMatchObject({ items: [{ archive_code: "saved2" }], next_offset: null })
    expect(search(s, { query: "書" })).toMatchObject({ total: 3 })
    expect(search(s, { category: "不存在" })).toMatchObject({ error: "unknown_category" })
    expect(search(s, { category: "書", saved_through: "2026-12-31" })).toMatchObject({ items: [{ archive_code: "saved2" }] })
    expect(search(s, { starred_only: true, saved_from: "2027-01-01" })).toMatchObject({ total: 1 })
    expect(search(s, { saved_from: "2027-01-02", saved_through: "2026-12-31" })).toMatchObject({ error: "invalid_date_range" })
    expect(search(s, { query: "READER 地質" })).toMatchObject({ total: 1, items: [{ matching_reply: { author: "reader" } }] })
  })

  it("keeps deleted rows, notes, device data and signed media URLs out of results and filters", () => {
    const s = saved()
    expect(activeArchive(s, "deleted")).toBeUndefined()
    expect(readSaved(s, { archive_code: "deleted" })).toEqual({ error: "not_found" })
    expect(search(s, { query: "PRIVATE" })).toMatchObject({ total: 0 })
    const detail = readSaved(s, { archive_code: "ROOT123", include_replies: true })
    expect(detail).toMatchObject({ total: 2, items: [{ role: "original", text: "一本好書" }, { role: "reply", text: "呢本係講地質學" }] })
    const output = JSON.stringify([detail, search(s, {}), categories(s, {})])
    for (const value of ["PRIVATE", "phone-one", "cdninstagram", "device_id", "deletedAt", "captureNote", "sharedText"]) {
      expect(output).not.toContain(value)
    }
    for (const field of [{ limit: 11 }, { offset: -1 }, { owner_id: "user" }, { include_deleted: true },
      { url: "https://example.test" }, { saved_from: "2025-02-29" }, { note: "PRIVATE" }]) {
      expect(searchInput.safeParse(field).success).toBe(false)
    }
    expect(readInput.safeParse({ archive_code: "https://example.com" }).success).toBe(false)
  })

  it("paginates complete long posts and does not treat link-only saves as captured text", () => {
    const s = saved()
    const root = s.archives[0].posts[1]
    root.text = "一".repeat(2999) + "📕好"
    const a = readSaved(s, { archive_code: "ROOT123", limit: 1 })
    const b = readSaved(s, { archive_code: "ROOT123", offset: 1, limit: 1 })
    expect(a).toMatchObject({ total: 2, next_offset: 1, items: [{ part: 1, parts: 2 }] })
    expect(b).toMatchObject({ next_offset: null, items: [{ part: 2, parts: 2, text: "好" }] })
    if (!("items" in a && "items" in b)) throw Error("Missing saved text")
    expect(a.items[0].text + b.items[0].text).toEqual(root.text)
    s.archives[1].preview = ""
    expect(readSaved(s, { archive_code: "saved2" })).toMatchObject({ text_source: "link_only", items: [{ text: "" }] })
  })

  it("reports only root image counts and expiry hints, never a URL or a claim to see the photo", () => {
    const s = saved()
    const post = s.archives[0].posts.find(p => p.code === "ROOT123")!
    const check = () => readSaved(s, { archive_code: "ROOT123" })
    expect(check()).toMatchObject({ image_links: 1, hero_image: "link_only" })
    post.media = [{ kind: "image", url: "https://img.fbcdn.net/f.jpg?oe=60000000&oh=PRIVATE" }]
    expect(check()).toMatchObject({ image_links: 1, hero_image: "link_only_expiry_hint_passed" })
    expect(JSON.stringify(check())).not.toContain("PRIVATE")
    post.media = []
    expect(check()).toMatchObject({ image_links: 0, hero_image: "no_saved_link" })
  })

  it("refuses deleted archives, replies, video, credentials, non-CDN origins and replacement URLs", async () => {
    const data = saved()
    expect(await readImage(data, { archive_code: "deleted" })).toEqual({ error: "not_found" })
    const media = data.archives[0].posts[1].media
    const read = () => readImage(data, { archive_code: "ROOT123" })
    for (const url of ["http://img.fbcdn.net/a", "https://untrusted-cdninstagram.com/a", "https://fbcdn.net.test/a",
      "https://www.threads.com/a", "https://cdninstagram.com:2020/a", "https://other@cdninstagram.com/a"]) {
      media[0].url = url
      expect(await read()).toMatchObject({ status: "unsupported_origin" })
    }
    media[0].kind = "video"
    expect(await read()).toMatchObject({ status: "no_saved_image" })
  })
})
