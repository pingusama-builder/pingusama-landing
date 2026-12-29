import { cookies, headers } from "next/headers"
import { redirect } from "next/navigation"
import AdminSignIn from "@/components/AdminSignIn"
import WindowPairing, { type PairState } from "@/components/proposals/WindowPairing"
import { getCurrentUser, isAdmin, requireAdmin } from "@/lib/auth"
import {
  issuer, pairingOrigin, pairingSeconds, proposalOAuth, threadsaveOAuth,
} from "@/lib/proposals/oauth"
import styles from "@/components/proposals/Inbox.module.css"

export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  const library = params.resource === threadsaveOAuth.resource()
  const oauth = library ? threadsaveOAuth : proposalOAuth
  const request = oauth.parseConsent(params)
  const host = (await headers()).get("host")
  if (!request || host !== new URL(issuer()).host) return <Unavailable />

  async function pair(previous: PairState, form: FormData): Promise<PairState> {
    "use server"
    const failed = { error: "未能開始配對。請等五分鐘，再由 ChatGPT 重新連接。" }
    if (!pairingOrigin(await headers())) return failed
    const jar = await cookies()
    const secure = issuer().startsWith("https:")
    const name = (secure ? "__Host-" : "") + (library ? "threadsave-pair" : "pingu-pair")
    const client = library ? threadsaveOAuth : proposalOAuth
    const options = { httpOnly: true, sameSite: "strict", secure, path: "/" } as const
    let destination: string | null
    try {
      if (form.get("step") === "start") {
        const result = await client.startWindowPairing(request)
        if (!result) return failed
        jar.set(name, result.proof, { ...options, maxAge: pairingSeconds })
        return { code: result.code }
      }
      const code = previous?.code
      if (form.get("step") !== "finish" || typeof code !== "string" || !/^(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/.test(code)) return failed
      const proof = jar.get(name)?.value
      if (!proof) return { error: "配對已過期，請重新開始。" }
      destination = await client.finishWindowPairing(request, proof, code)
      if (!destination) return { code, error: "未收到批准。請先喺管理員視窗確認，或重新配對。" }
      jar.set(name, "", { ...options, maxAge: 0 })
    } catch {
      return { error: "暫時未能配對，請重新開始。" }
    }
    redirect(destination)
  }

  const user = await getCurrentUser()
  if (!user) return <AdminSignIn resumeOAuth library={library}><WindowPairing action={pair} library={library} /></AdminSignIn>
  if (!isAdmin(user) || !(await oauth.matchingClient(user.id, request))) return <Unavailable />

  async function decide(form: FormData) {
    "use server"
    const admin = await requireAdmin()
    if (!pairingOrigin(await headers())) throw new Error("Invalid origin")
    const client = library ? threadsaveOAuth : proposalOAuth
    const destination = await client.consentRedirect(admin.id, request, form.get("decision") === "allow")
    redirect(destination)
  }

  return (
    <main className={styles.consent} lang="zh-HK">
      <p className={styles.kicker}>Pingusama · ChatGPT</p>
      <h1>{library ? "允許 ChatGPT 讀取 Threadsave 收藏？" : "允許 ChatGPT 投稿？"}</h1>
      <p>你正以 {user.email ?? "Pingu 管理員"} 登入。連接後，ChatGPT 同你嘅 Dot 可以</p>
      {library ? <>
        <ul>
          <li>按分類、關鍵字同收藏時間搜尋已同步嘅貼文</li>
          <li>取得「書」分類嘅投稿參照，方便你要求 Dots 經 Pingu 提議加入 TBR</li>
          <li>讀取貼文同已保存嘅回覆。問到主圖時，Pingu 會優先將手機已同步嘅縮圖交畀 ChatGPT 同 Dots。未同步或查閱其他圖片時，先會向 Instagram 或 Facebook 圖片原站取圖，唔會分享簽名網址。</li>
        </ul>
        <strong>唔會提供私人筆記、回收筒或手機配對碼，亦唔可以改動任何收藏。</strong>
        <p>你可以喺「Threadsave → Dots 連接」隨時撤銷授權。確認後會返回 chatgpt.com。</p>
      </> : <>
      <ul>
        <li>將燈工房提示詞同 Blog 文字稿送入私人待批箱</li>
        <li>用 Threadsave 提供嘅參照，批量提議書目同主圖。你批准後先會公開到 Bench TBR。</li>
        <li>查詢呢個連接送出嘅稿件狀態</li>
        <li>瀏覽已公開嘅標題同網址代號</li>
      </ul>
      <strong>發佈、改稿同刪稿權限仍然由你保留。</strong>
      <p>你可以喺「待批箱」隨時撤銷連接。確認後會返回 chatgpt.com。</p>
      </>}
      <form action={decide} className={styles.controls}>
        <button name="decision" value="deny" className={styles.button}>拒絕</button>
        <button name="decision" value="allow" className={styles.primary}>{library ? "允許唯讀查詢" : "允許投稿"}</button>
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
