import Link from "next/link"
import { z } from "zod"
import InboxRows from "@/components/proposals/InboxRows"
import AdminHeader from "@/components/AdminHeader"
import Footer from "@/components/Footer"
import Connection from "@/components/proposals/Connection"
import styles from "@/components/proposals/Inbox.module.css"
import { requireAdmin } from "@/lib/auth"
import { chatgptRedirect, currentClient, resource } from "@/lib/proposals/oauth"
import { statusNames, type ProposalStatus } from "@/lib/proposals/schema"
import { listProposals, pageSize } from "@/lib/proposals/store"

type Params = { status?: string; page?: string; batch?: string }

export default async function Inbox({ searchParams }: { searchParams: Promise<Params> }) {
  const admin = await requireAdmin()
  const params = await searchParams
  const status: ProposalStatus = params.status && typeof params.status === "string" && Object.hasOwn(statusNames, params.status)
    ? params.status as ProposalStatus : "pending"
  const page = Math.max(1, Math.min(100000, Number.parseInt(params.page ?? "", 10) || 1))
  const batch = z.uuid().safeParse(params.batch).data
  const filter = batch ? "&batch=" + batch : ""
  const url = (n: number) => "/admin/proposals?status=" + status + "&page=" + n + filter
  let loaded
  try {
    loaded = await Promise.all([listProposals(admin.id, status, page, batch), currentClient(admin.id)])
  } catch (e) {
    return <><AdminHeader /><main className={styles.inbox}>
      <h1>待批箱</h1>
      <p role="alert" className={styles.notice}>{e instanceof Error && e.message === "missing_schema"
        ? "尚未建立待批箱。請先套用 20261228_pingu_proposals.sql。"
        : "暫時無法載入待批箱，請稍後再試。"}</p>
    </main></>
  }
  const [{ rows, count }, client] = loaded
  return (
    <>
      <AdminHeader />
      <main className={styles.inbox} lang="zh-HK">
        <div className={styles.pageHead}>
          <div>
            <p className={styles.kicker}>Workshop · Inbox</p>
            <h1>待批箱</h1>
          </div>
          <Connection client={client} endpoint={resource()} redirectUri={chatgptRedirect} />
        </div>
        {batch && <p className={styles.notice}>只顯示同一批 Bench TBR 書目。 <Link href={"/admin/proposals?status=" + status}>返回全部提案 →</Link></p>}
        <nav className={styles.tabs} aria-label="按狀態篩選">
          {Object.entries(statusNames).map(([key, label]) => (
            <Link key={key} aria-current={key === status ? "page" : undefined}
              prefetch={false} href={"/admin/proposals?status=" + key + filter}>
              {label}{key === status && <span>{count}</span>}
            </Link>
          ))}
        </nav>
        <section className={styles.tray} aria-label={statusNames[status]}>
          <InboxRows key={url(page)} filtered={!!batch} rows={rows.map(row => ({ ...row,
            date: new Date(row.received_at).toLocaleString("zh-HK", {
              month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Hong_Kong",
            }),
          }))}>
            <div className={styles.empty}>
              <svg aria-hidden="true" width="70" height="56" viewBox="0 0 70 56" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                <path d="M7 17 35 2l28 15v34H7z" fill="var(--bg)" />
                <path d="M14 29V10h42v19L35 43Z" fill="var(--paper)" />
                <path d="M22 17h26m-26 6h17M7 18l28 19 28-19M7 51l22-18m34 18L41 33" />
                <circle cx="35" cy="36" r="5" fill="var(--terracotta)" stroke="var(--terracotta-d)" />
              </svg>
              <h2>{page > 1 ? "呢一頁冇稿件" : status === "pending" ? "暫時冇待批稿件" : "暫時冇" + statusNames[status] + "嘅稿件"}</h2>
              {status === "pending" && <p>{batch ? "呢批書已經處理完，可以切換狀態查看結果。"
                : client ? "Dots 提交嘅書目、燈工房同 Blog 稿件會喺呢度等你。" : "由「連接 Dot」開始，設定 Bench TBR、燈工房同 Blog 投稿。"}</p>}
            </div>
          </InboxRows>
        </section>
        {(page > 1 || count > pageSize) && <nav className={styles.pager} aria-label="頁數">
          {page > 1 && <Link href={url(page - 1)}>← 上一頁</Link>}
          <span>第 {page} 頁</span>
          {page * pageSize < count && <Link href={url(page + 1)}>下一頁 →</Link>}
        </nav>}
      </main>
      <Footer />
    </>
  )
}
