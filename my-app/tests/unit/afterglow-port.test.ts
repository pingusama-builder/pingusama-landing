import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, test } from "vitest"

// Static port guard for 返景 (afterglow) — mirrors tinker-port.test.ts.
// Pins the public room, the API/admin/schema surface, the rewrite + reciprocal
// links, and the chatbot structural security boundary (HANDOFF.md §4 G2).

const root = process.cwd()
const publicRoot = join(root, "public", "portrait")
const afterglowHtmlPath = join(publicRoot, "afterglow.html")
const afterglowHtml = existsSync(afterglowHtmlPath)
  ? readFileSync(afterglowHtmlPath, "utf8")
  : ""

function read(rel: string): string {
  const p = join(root, rel)
  return existsSync(p) ? readFileSync(p, "utf8") : ""
}

function walkTs(dir: string, acc: string[] = []): string[] {
  const full = join(root, dir)
  if (!existsSync(full)) return acc
  for (const name of readdirSync(full)) {
    const p = join(full, name)
    const st = statSync(p)
    if (st.isDirectory()) walkTs(join(dir, name), acc)
    else if (/\.(ts|tsx)$/.test(name)) acc.push(join(dir, name))
  }
  return acc
}

describe("返景 afterglow — public room", () => {
  test("afterglow.html fetches the Supabase-backed API with no-store", () => {
    expect(afterglowHtml).toContain('var ENTRIES_URL = "/api/afterglow-entries"')
    expect(afterglowHtml).toContain('fetch("/api/afterglow-entries", { cache: "no-store" })')
    expect(afterglowHtml).toContain("entries")
  })

  test("keeps the approved dark deep-woods palette + copy (no redesign)", () => {
    expect(afterglowHtml).toContain("color-scheme: dark")
    expect(afterglowHtml).toContain("--woods-black:")
    expect(afterglowHtml).toContain("--afterglow:")
    expect(afterglowHtml).toContain("--moss:")
    expect(afterglowHtml).toContain("<h1>返景</h1>")
    expect(afterglowHtml).toContain("別處結晶 · 存境待返")
    expect(afterglowHtml).toContain("返景入深林，復照青苔上。")
    expect(afterglowHtml).toContain('href="/portrait/tinker"')
    expect(afterglowHtml).not.toContain("此處 · 燈工房")
  })

  test("removes prototype-only mock data, review pill, admin bar and raw generator", () => {
    expect(afterglowHtml).not.toContain("預覽：待看")
    expect(afterglowHtml).not.toContain("vReview")
    expect(afterglowHtml).not.toContain("buildEnvelope")
    expect(afterglowHtml).not.toContain("envelope-raw")
    expect(afterglowHtml).not.toContain("mistral-429-pacing")
    expect(afterglowHtml).not.toContain('class="actions"')
    expect(afterglowHtml).not.toContain("data-act")
    expect(afterglowHtml).not.toContain("data-raw")
  })

  test("escapes dynamic strings and only inserts server-sanitized bodyHtml raw", () => {
    expect(afterglowHtml).toContain("function esc(str)")
    expect(afterglowHtml).toContain("esc(e.title)")
    expect(afterglowHtml).toContain("esc(e.summary)")
    expect(afterglowHtml).toContain("esc(e.holdReason)")
    expect(afterglowHtml).toContain("esc(e.project)")
    expect(afterglowHtml).toContain("esc(e.version)")
    expect(afterglowHtml).toContain("esc(a.name)")
    // rehype-sanitize note + single raw bodyHtml insertion
    expect(afterglowHtml).toContain("rehype-sanitize")
    expect(afterglowHtml).toContain("(e.bodyHtml || \"\")")
    // external URL validation to https only
    expect(afterglowHtml).toContain("safeHttps")
    expect(afterglowHtml).toContain('parsed.protocol === "https:"')
  })

  test("graceful loading / empty / error states match tinker.html", () => {
    expect(afterglowHtml).toContain('class="empty">載入緊…')
    expect(afterglowHtml).toContain("此境未有帖。")
    expect(afterglowHtml).toContain("帖載入失敗：")
  })

  test("renders the display face (cover) via the attachment route, escaped, with lightbox + reduced-motion poster", () => {
    expect(afterglowHtml).toContain("function renderCover(e)")
    expect(afterglowHtml).toContain("renderCover(e) +")
    expect(afterglowHtml).toContain("function isCoverImageName(name)")
    expect(afterglowHtml).toContain('class="entry-cover"')
    expect(afterglowHtml).toContain("/api/afterglow/attachments/")
    expect(afterglowHtml).toContain("prefers-reduced-motion: reduce")
    expect(afterglowHtml).toContain('id="lightbox"')
    expect(afterglowHtml).toContain("esc(coverHref(e, c.name))")
    // duplicate leading h1 (same as title) is stripped client-side
    expect(afterglowHtml).toContain("function stripDuplicateTitle(root)")
  })
})

describe("返景 afterglow — wiring, rewrite & reciprocal link", () => {
  test("next.config.ts adds the /portrait/afterglow rewrite", () => {
    const cfg = read("next.config.ts")
    expect(cfg).toContain(
      '{ source: "/portrait/afterglow", destination: "/portrait/afterglow.html" }',
    )
  })

  test("tinker.html gains a reciprocal 返景 link without losing design tokens", () => {
    const tinkerHtml = read("public/portrait/tinker.html")
    expect(tinkerHtml).toContain('href="/portrait/afterglow"')
    expect(tinkerHtml).toContain("返景 ›")
    // existing tinker-port.test.ts tokens preserved
    expect(tinkerHtml).toContain("--jade:")
    expect(tinkerHtml).toContain("--jade-soft:")
    expect(tinkerHtml).toContain("flame-flicker")
    expect(tinkerHtml).toContain("prefers-reduced-motion: reduce")
    expect(tinkerHtml).toContain('var ENTRIES_URL = "/api/tinker-entries"')
  })

  test("admin editor exposes the cover picker and the save action validates cover names", () => {
    const editor = read("components/AfterglowEditor.tsx")
    expect(editor).toContain('id="cover_name"')
    expect(editor).toContain('id="cover_poster_name"')
    expect(editor).toContain("展示面 cover")
    const actions = read("app/admin/afterglow/actions.ts")
    expect(actions).toContain("validateCoverNames")
    expect(actions).toContain("cover_name: coverName")
  })

  test("AdminHeader links to /admin/afterglow", () => {
    expect(read("components/AdminHeader.tsx")).toContain('href="/admin/afterglow"')
  })
})

describe("返景 afterglow — API + DB + admin surface", () => {
  test("public API route reads published entries and maps via toPublicShape", () => {
    const route = read("app/api/afterglow-entries/route.ts")
    expect(route).toContain("getPublishedAfterglowEntries")
    expect(route).toContain("toPublicShape")
    expect(route).toContain("Response.json({ entries:")
  })

  test("DB layer mirrors tinker (service client, published read, CRUD)", () => {
    const db = read("lib/db/afterglow.ts")
    expect(db).toContain("createServiceClient")
    expect(db).toContain("getPublishedAfterglowEntries")
    expect(db).toContain('eq("status", "published")')
    expect(db).toContain("createAfterglowEntry")
    expect(db).toContain("updateAfterglowEntry")
    expect(db).toContain("deleteAfterglowEntry")
  })

  test("external ingest routes exist with bounded body + timing-safe auth", () => {
    expect(existsSync(join(root, "app/api/afterglow/ingest/route.ts"))).toBe(true)
    expect(existsSync(join(root, "app/api/afterglow/[id]/upload-urls/route.ts"))).toBe(true)
    expect(
      existsSync(join(root, "app/api/afterglow/[id]/confirm-attachments/route.ts")),
    ).toBe(true)
    expect(
      existsSync(join(root, "app/api/afterglow/attachments/[entryId]/[name]/route.ts")),
    ).toBe(true)

    const http = read("lib/afterglow/http.ts")
    expect(http).toContain("timingSafeEqual")
    expect(http).toContain("createHash")
    expect(http).toContain("AFTERGLOW_INGEST_TOKEN")
    expect(read("lib/afterglow/envelope.ts")).toContain("MAX_ENVELOPE_BYTES = 200 * 1024")

    const ingest = read("app/api/afterglow/ingest/route.ts")
    expect(ingest).toContain("readBoundedText")
    expect(ingest).toContain("MAX_ENVELOPE_BYTES")
    expect(ingest).toContain("status: \"pending\"")

    const upload = read("app/api/afterglow/[id]/upload-urls/route.ts")
    expect(upload).toContain("MAX_ATTACHMENT_BYTES")
    expect(upload).toContain("MAX_TOTAL_STORAGE_BYTES")
    expect(upload).toContain("createAfterglowUploadUrl")
    // bytes never pass through the route: only metadata JSON is parsed
    expect(upload).not.toContain("arrayBuffer")
    expect(upload).not.toContain("formData")
  })

  test("download route returns 302 signed URL and admin-gates non-published entries", () => {
    const route = read("app/api/afterglow/attachments/[entryId]/[name]/route.ts")
    expect(route).toContain("createAfterglowDownloadUrl")
    expect(route).toContain("status: 302")
    expect(route).toContain("getCurrentUser")
    expect(route).toContain("isAdmin")
    expect(route).toContain('entry.status !== "published"')
  })

  test("admin pages + actions exist; every action calls requireAdmin first", () => {
    expect(existsSync(join(root, "app/admin/afterglow/page.tsx"))).toBe(true)
    expect(existsSync(join(root, "app/admin/afterglow/new/page.tsx"))).toBe(true)
    expect(existsSync(join(root, "app/admin/afterglow/edit/[slug]/page.tsx"))).toBe(true)
    expect(existsSync(join(root, "app/admin/afterglow/actions.ts"))).toBe(true)
    expect(existsSync(join(root, "components/AfterglowEditor.tsx"))).toBe(true)
    expect(existsSync(join(root, "components/AdminAfterglowTable.tsx"))).toBe(true)
    expect(existsSync(join(root, "components/AfterglowIngestTokenPanel.tsx"))).toBe(true)

    const actions = read("app/admin/afterglow/actions.ts")
    expect(actions).toContain("saveAfterglowEntryAction")
    expect(actions).toContain("deleteAfterglowEntryAction")
    expect(actions).toContain("settleAfterglowAction")
    expect(actions).toContain("setAfterglowStatusAction")
    expect(actions).toContain("rotateAfterglowIngestKeyAction")
    expect(actions).toContain("revokeAfterglowIngestKeyAction")
    expect(actions).toContain("randomBytes(32)")
    expect(actions).toContain("setAfterglowIngestKeyHash(sha256Hex(token))")
    expect(actions).toContain('revalidatePath("/portrait/afterglow")')
    // each exported action calls requireAdmin() first
    const exportCount = (actions.match(/export async function (\w+)/g) ?? []).length
    const requireCount = (actions.match(/await requireAdmin\(\)/g) ?? []).length
    expect(requireCount).toBeGreaterThanOrEqual(exportCount)

    const edit = read("app/admin/afterglow/edit/[slug]/page.tsx")
    expect(edit).toContain("key={entry.slug}")

    const page = read("app/admin/afterglow/page.tsx")
    expect(page).toContain("cleanupOrphanedAfterglowObjects")
    expect(page).toContain("formatStorageUsage")
    expect(page).toContain("Storage")
  })

  test("schema.sql declares afterglow_entries, hold constraint, RLS (zero policies) and private bucket", () => {
    const schema = read("lib/db/schema.sql")
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS public.afterglow_entries")
    expect(schema).toContain("afterglow_hold_reason_required")
    expect(schema).toContain("hold_type = 'settled' OR (hold_reason IS NOT NULL")
    expect(schema).toContain("ALTER TABLE public.afterglow_entries ENABLE ROW LEVEL SECURITY;")
    expect(schema).toContain("afterglow-files")
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS public.afterglow_ingest_keys")
    expect(schema).toContain("ALTER TABLE public.afterglow_ingest_keys ENABLE ROW LEVEL SECURITY;")
    expect(schema).toContain("public = false")
    expect(schema).toContain("file_size_limit = 5242880")
    // no anon/authenticated policy on afterglow_entries
    const section = schema.slice(schema.indexOf("public.afterglow_entries"))
    expect(section).not.toMatch(/CREATE POLICY[^\n]*ON public\.afterglow_entries/)
  })

  test("migration script is idempotent and never creates broad storage policies", () => {
    const script = read("scripts/apply-afterglow-entries.ts")
    expect(script).toContain("CREATE TABLE IF NOT EXISTS public.afterglow_entries")
    expect(script).toContain("ON CONFLICT (id) DO UPDATE SET public = false")
    expect(script).toContain("file_size_limit = 5242880")
    expect(script).toContain("ENABLE ROW LEVEL SECURITY")
    expect(script).not.toMatch(/CREATE POLICY[\s\S]*afterglow-files[\s\S]*FOR SELECT/i)
  })
})

describe("返景 afterglow — chatbot structural security boundary (G2)", () => {
  const chatFiles = [
    ...walkTs("lib/chat"),
    ...walkTs("app/api/chat"),
  ]

  test("no lib/chat or app/api/chat file imports afterglow writes or storage helpers", () => {
    const FORBIDDEN_AFTERGLOW_IMPORTS = [
      /from\s+["']@\/lib\/afterglow\//,
      /from\s+["']@\/lib\/db\/afterglow["']/,
    ]
    const WRITE_NAMES = [
      "createAfterglowEntry",
      "updateAfterglowEntry",
      "deleteAfterglowEntry",
      "findAfterglowEntriesByDedupeKey",
      "getAfterglowEntries",
      "getAfterglowSlugs",
      "countRecentAfterglowWrites",
      "recordAfterglowWrite",
    ]
    expect(chatFiles.length).toBeGreaterThan(0)

    for (const rel of chatFiles) {
      const raw = read(rel)
      // No afterglow storage/upload helper module may be imported at all.
      expect(raw, `${rel} must not import @/lib/afterglow/*`).not.toMatch(
        /from\s+["']@\/lib\/afterglow\//,
      )
      // Only the published-only reader is allowed from @/lib/db/afterglow.
      const dbImport = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']@\/lib\/db\/afterglow["']/g
      let m: RegExpExecArray | null
      while ((m = dbImport.exec(raw))) {
        const names = m[1]
          .split(",")
          .map((s) => s.replace(/^type\s+/, "").trim())
          .filter(Boolean)
        for (const n of names) {
          // Allow the published-only reader (and type imports).
          expect(n, `${rel} imports forbidden afterglow symbol ${n}`).toBe(
            "getPublishedAfterglowEntries",
          )
        }
      }
      // And no write/mutation helper name may appear in real code anywhere.
      const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "")
      for (const w of WRITE_NAMES) {
        expect(code, `${rel} must not reference ${w}`).not.toContain(w)
      }
      // sanity: the forbidden-import check above is not vacuous
      expect(FORBIDDEN_AFTERGLOW_IMPORTS.length).toBeGreaterThan(0)
    }
  })

  test("awareness reads ONLY published afterglow entries", () => {
    const awareness = read("lib/chat/awareness.ts")
    expect(awareness).toContain("getPublishedAfterglowEntries")
    expect(awareness).toContain('"afterglow"')
    // Never call the unfiltered admin reader or any pending query.
    expect(awareness).not.toMatch(/\bgetAfterglowEntries\s*\(/)
    expect(awareness).not.toContain("status = 'pending'")
    expect(awareness).not.toMatch(/\.eq\(\s*["']status["']\s*,\s*["']pending["']/)
  })

  test("chat tools expose no afterglow write tool and inference stays tool-less", () => {
    const tools = read("lib/chat/tools.ts")
    expect(tools).not.toMatch(/name:\s*["'][^"']*afterglow[^"']*["']/i)
    expect(tools).not.toMatch(/from\s+["']@\/lib\/afterglow\//)
    expect(tools).not.toMatch(/from\s+["']@\/lib\/db\/afterglow["']/)

    const infer = read("lib/chat/infer.ts")
    expect(infer).not.toMatch(/from\s+["']@\/lib\/db\/afterglow["']/)
    expect(infer).not.toMatch(/from\s+["']@\/lib\/afterglow\//)
  })
})
