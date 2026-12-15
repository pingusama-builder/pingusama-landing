import Link from "next/link"
import { requireAdmin } from "@/lib/auth"
import { getAdminAfterglowEntries, getAdminAfterglowIngestKeyMeta } from "./actions"
import AdminHeader from "@/components/AdminHeader"
import AdminAfterglowTable from "@/components/AdminAfterglowTable"
import AfterglowIngestTokenPanel from "@/components/AfterglowIngestTokenPanel"
import Footer from "@/components/Footer"
import {
  cleanupOrphanedAfterglowObjects,
  formatStorageUsage,
} from "@/lib/afterglow/cleanup"
import { getAfterglowStorageUsage } from "@/lib/db/afterglow"

export default async function AdminAfterglowPage() {
  await requireAdmin()

  let entries: Awaited<ReturnType<typeof getAdminAfterglowEntries>> = []
  let tableMissing = false
  try {
    entries = await getAdminAfterglowEntries({ limit: 500 })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("afterglow_entries")) {
      tableMissing = true
    } else {
      throw err
    }
  }

  // No-cron piggyback (Vercel Hobby): sweep unconfirmed/orphaned storage
  // objects older than 14 days on mount, then show storage usage.
  let storageText = "—"
  let ingestKeyMeta: { active: boolean; rotated_at: string | null } = {
    active: false,
    rotated_at: null,
  }
  if (!tableMissing) {
    try {
      await cleanupOrphanedAfterglowObjects()
    } catch {
      // best-effort
    }
    try {
      const usage = await getAfterglowStorageUsage()
      storageText = formatStorageUsage(usage.totalBytes)
    } catch {
      storageText = "—"
    }
    try {
      ingestKeyMeta = await getAdminAfterglowIngestKeyMeta()
    } catch {
      ingestKeyMeta = { active: false, rotated_at: null }
    }
  }

  return (
    <>
      <AdminHeader />
      <main className="wrap py-8">
        <div className="flex items-center justify-between mb-6">
          <div>
            <p className="eyebrow">afterglow admin</p>
            <h1
              style={{
                fontFamily: "var(--font-display)",
                fontWeight: 800,
                fontSize: "clamp(28px, 4vw, 40px)",
                color: "var(--walnut)",
              }}
            >
              返景
            </h1>
            <p className="text-sm text-[var(--walnut-soft)] mt-1">
              別處結晶 · 存境待返 · Storage：{storageText}
            </p>
          </div>
          <Link href="/admin/afterglow/new" className="pill live">
            New entry
          </Link>
        </div>

        {!tableMissing && (
          <AfterglowIngestTokenPanel
            active={ingestKeyMeta.active}
            rotatedAt={ingestKeyMeta.rotated_at}
          />
        )}

        {tableMissing ? (
          <div className="detail">
            <p className="detail-desc">
              <code>afterglow_entries</code> table 未喺 Supabase 建立。
              Run <code>npx tsx scripts/apply-afterglow-entries.ts</code>{" "}
              去 apply migration（needs explicit go-ahead for prod）。
            </p>
          </div>
        ) : entries.length === 0 ? (
          <div className="detail">
            <p className="detail-desc">
              No entries yet.{" "}
              <Link href="/admin/afterglow/new" className="open-link">
                Create the first 返景 entry
              </Link>{" "}
              or send one via the{" "}
              <code>pingu-afterglow</code> skill.
            </p>
          </div>
        ) : (
          <AdminAfterglowTable entries={entries} />
        )}
      </main>
      <Footer />
    </>
  )
}
