import { notFound } from "next/navigation"
import { requireAdmin } from "@/lib/auth"
import { getAdminAfterglowEntryBySlug } from "../../actions"
import AdminHeader from "@/components/AdminHeader"
import AfterglowEditor from "@/components/AfterglowEditor"
import Footer from "@/components/Footer"

export default async function EditAfterglowEntryPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  await requireAdmin()
  const { slug } = await params
  const entry = await getAdminAfterglowEntryBySlug(slug)

  if (!entry) {
    notFound()
  }

  return (
    <>
      <AdminHeader />
      <main className="editor-wrap py-8">
        <div className="mb-6">
          <p className="eyebrow">afterglow admin</p>
          <h1
            style={{
              fontFamily: "var(--font-display)",
              fontWeight: 800,
              fontSize: "clamp(28px, 4vw, 40px)",
              color: "var(--walnut)",
            }}
          >
            Edit 返景 entry
          </h1>
        </div>
        {/* key={entry.slug} forces a remount when navigating between slugs so
            form state doesn't leak from the previous entry (dynamic-route trap). */}
        <AfterglowEditor key={entry.slug} entry={entry} />
      </main>
      <Footer />
    </>
  )
}
