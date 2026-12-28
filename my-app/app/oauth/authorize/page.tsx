import { headers } from "next/headers"
import { redirect } from "next/navigation"
import AdminSignIn from "@/components/AdminSignIn"
import { getCurrentUser, isAdmin, requireAdmin } from "@/lib/auth"
import { consentRedirect, issuer, matchingClient, parseConsent } from "@/lib/proposals/oauth"
import styles from "@/components/proposals/Inbox.module.css"

export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const request = parseConsent(await searchParams)
  const host = (await headers()).get("host")
  if (!request || host !== new URL(issuer()).host) return <Unavailable />

  const user = await getCurrentUser()
  if (!user) return <AdminSignIn resumeOAuth />
  if (!isAdmin(user) || !(await matchingClient(user.id, request))) return <Unavailable />

  async function decide(form: FormData) {
    "use server"
    const admin = await requireAdmin()
    if ((await headers()).get("origin") !== issuer()) throw new Error("Invalid origin")
    const destination = await consentRedirect(admin.id, request, form.get("decision") === "allow")
    redirect(destination)
  }

  return (
    <main className={styles.consent} lang="zh-HK">
      <p className={styles.kicker}>Pingusama · ChatGPT</p>
      <h1>允許 ChatGPT 投稿？</h1>
      <p>你正以 {user.email ?? "Pingu 管理員"} 登入。連接後，ChatGPT 同你嘅 Dot 可以</p>
      <ul>
        <li>將燈工房提示詞同 Blog 文字稿送入私人待批箱</li>
        <li>查詢呢個連接送出嘅稿件狀態</li>
        <li>瀏覽已公開嘅標題同網址代號</li>
      </ul>
      <strong>發佈、改稿同刪稿權限仍然由你保留。</strong>
      <p>你可以喺「待批箱」隨時撤銷連接。確認後會返回 chatgpt.com。</p>
      <form action={decide} className={styles.controls}>
        <button name="decision" value="deny" className={styles.button}>拒絕</button>
        <button name="decision" value="allow" className={styles.primary}>允許投稿</button>
      </form>
    </main>
  )
}

function Unavailable() {
  return (
    <main className={styles.consent} lang="zh-HK">
      <h1>無法確認呢次連接</h1>
      <p>請用建立連接嘅 Pingu 管理員帳戶登入，核對 Client ID、回調網址同 MCP 網址，再由 ChatGPT 重新連接。</p>
    </main>
  )
}
