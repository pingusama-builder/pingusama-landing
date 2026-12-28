import { Suspense } from "react"
import Link from "next/link"
import { logout } from "@/app/admin/blog/actions"
import { requireAdmin } from "@/lib/auth"
import { unreadCount } from "@/lib/proposals/store"
import styles from "./proposals/Inbox.module.css"

async function Unread() {
  const admin = await requireAdmin()
  // An installation still waiting for the migration can use existing admin pages.
  const count = await unreadCount(admin.id).catch(() => null)
  return count ? <span className={styles.badge} aria-label={count + " 份未讀"}>{count}</span> : null
}

export default function AdminHeader() {
  return (
    <header className={"top wrap " + styles.adminHeader}>
      <Link href="/admin/blog" className="brand">
        Pingusama<span className="dot">.</span> Admin
      </Link>
      <nav aria-label="Admin">
        <Link href="/admin/proposals" prefetch={false}>
          待批箱<Suspense fallback={null}><Unread /></Suspense>
        </Link>
        <Link href="/admin/blog">blog</Link>
        <Link href="/admin/bench">bench</Link>
        <Link href="/admin/chat">chat</Link>
        <Link href="/admin/tinker">燈工房</Link>
        <Link href="/admin/afterglow">返景</Link>
        <Link href="/admin/threadsave">Threadsave</Link>
        <Link href="/">site</Link>
        <form action={logout}>
          <button type="submit" className="open-link cursor-pointer">sign out</button>
        </form>
      </nav>
    </header>
  )
}
