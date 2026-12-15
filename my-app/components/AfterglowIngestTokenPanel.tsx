"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import {
  revokeAfterglowIngestKeyAction,
  rotateAfterglowIngestKeyAction,
} from "@/app/admin/afterglow/actions"

// Skill 連線碼 panel — mirrors Threadsave's 手機配對 flow: admin generates or
// rotates a random token here, the plaintext is shown ONCE, DB stores only the
// sha256 hash. Revoke disables external ingest (fail closed).
export default function AfterglowIngestTokenPanel({
  active,
  rotatedAt,
}: {
  active: boolean
  rotatedAt: string | null
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [hasKey, setHasKey] = useState(active)
  const [token, setToken] = useState("")
  const [message, setMessage] = useState("")

  function rotate() {
    if (hasKey && !confirm("產生新 skill 連線碼？舊碼會即刻失效。")) return
    startTransition(async () => {
      const result = await rotateAfterglowIngestKeyAction()
      if (!result.success) {
        setMessage(result.error)
        return
      }
      setToken(result.token)
      setHasKey(true)
      setMessage("連線碼只顯示今次，請貼入本機 skill 嘅 AFTERGLOW_INGEST_TOKEN env（唔好 commit）。")
      router.refresh()
    })
  }

  function revoke() {
    if (!confirm("撤銷 skill 連線碼？撤銷後外部 ingest 會 fail closed（503）。")) return
    startTransition(async () => {
      const result = await revokeAfterglowIngestKeyAction()
      if (!result.success) {
        setMessage(result.error)
        return
      }
      setToken("")
      setHasKey(false)
      setMessage("已撤銷 skill 連線碼；外部 ingest 現時會回 503。")
      router.refresh()
    })
  }

  return (
    <div className="detail mb-6">
      <p className="detail-eyebrow">Skill 連線碼（外部 ingest）</p>
      <p className="text-sm text-[var(--walnut-soft)] mt-1 mb-2">
        狀態：{hasKey ? "已設定" : "未設定"}
        {rotatedAt ? ` · 上次更換 ${new Date(rotatedAt).toLocaleString()}` : ""}
        。Pingu admin 產生／更換／撤銷；DB 只存 sha256 hash，明文只顯示一次。
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={isPending}
          onClick={rotate}
          className="pill cursor-pointer"
        >
          {isPending ? "處理中…" : hasKey ? "產生／更換連線碼" : "產生連線碼"}
        </button>
        {hasKey && (
          <button
            type="button"
            disabled={isPending}
            onClick={revoke}
            className="pill cursor-pointer"
          >
            撤銷
          </button>
        )}
      </div>
      {message && (
        <p className="text-xs text-[var(--walnut-soft)] mt-2">{message}</p>
      )}
      {token && (
        <div className="mt-2">
          <p className="text-xs font-semibold mb-1">
            新連線碼（只顯示今次）：
          </p>
          <code className="text-xs break-all select-all">{token}</code>
        </div>
      )}
    </div>
  )
}
