import Link from "next/link"
import { requireAdmin } from "@/lib/auth"
import { chatgptRedirect, threadsaveOAuth } from "@/lib/proposals/oauth"
import AdminHeader from "@/components/AdminHeader"
import Connection from "@/components/proposals/Connection"
import styles from "@/components/proposals/Inbox.module.css"

export const metadata = { title: "Threadsave · Dots 連接", robots: { index: false, follow: false } }

export default async function ThreadsaveDotsPage() {
  const admin = await requireAdmin()
  const client = await threadsaveOAuth.currentClient(admin.id)
  return <>
    <AdminHeader />
    <main className={styles.consent} lang="zh-HK">
      <p className={styles.kicker}>Threadsave · Dots</p>
      <h1>用 Dots 查閱私人收藏</h1>
      <p>用語音或文字問「我最近收藏咗邊啲書分類貼文？」Dots 會查你上次從手機同步到 Pingu 嘅內容。</p>
      <p>呢個唯讀連接獨立於手機同步同 Pingu 投稿。你可以隨時撤銷，收藏唔會被刪除。</p>
      <Connection library client={client} endpoint={threadsaveOAuth.resource()} redirectUri={chatgptRedirect} />
      <p><Link href="/admin/threadsave" className={styles.back}>返回 Threadsave 私人收藏庫</Link></p>
    </main>
  </>
}
