import Link from "next/link"
import { notFound } from "next/navigation"
import { z } from "zod"
import AdminHeader from "@/components/AdminHeader"
import Footer from "@/components/Footer"
import ProposalReview from "@/components/proposals/ProposalReview"
import styles from "@/components/proposals/Inbox.module.css"
import { requireAdmin } from "@/lib/auth"
import { getProposal } from "@/lib/proposals/store"
import { prepareDraft } from "@/lib/proposals/prepare"

export default async function ReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin()
  const { id } = await params
  if (!z.uuid().safeParse(id).success) notFound()
  const proposal = await getProposal(admin.id, id)
  if (!proposal) notFound()
  const { html, excerpt } = await prepareDraft(proposal.kind, proposal.draft)
  // Node and browsers can use different spaces in localized dates. Format
  // only on the server so opening a direct review URL hydrates identically.
  const received = new Date(proposal.received_at).toLocaleString("zh-HK", {
    timeZone: "Asia/Hong_Kong", hour12: false,
  })
  return (
    <>
      <AdminHeader />
      <main className={styles.inbox} lang="zh-HK">
        <Link className={styles.back} prefetch={false} href={"/admin/proposals?status=" + proposal.status}>← 返回待批箱</Link>
        <ProposalReview key={id + ":" + proposal.revision} row={proposal} html={html} excerpt={excerpt} received={received} />
      </main>
      <Footer />
    </>
  )
}
