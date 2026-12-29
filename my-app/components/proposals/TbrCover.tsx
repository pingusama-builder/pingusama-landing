"use client"

import { useState } from "react"
import styles from "./Inbox.module.css"

type Props = {
  version?: string | null
  publishedId?: string | null
  title: string
  onReady?: (ok: boolean) => void
}

export default function TbrCover({ version, publishedId, title, onReady }: Props) {
  const [failed, setFailed] = useState(false)
  const src = publishedId ? "/api/bench/tbr-cover/" + publishedId
    : version ? "/api/threadsave-admin/hero/" + version : null
  return <span className={styles.cover}>
    {src && !failed ? (
      // Keep private previews behind the admin session, outside the image optimizer.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={src} alt={"《" + title + "》封面預覽"} referrerPolicy="no-referrer"
        onLoad={() => onReady?.(true)} onError={() => { setFailed(true); onReady?.(false) }} />
    ) : <span>{failed ? "圖已失效" : "無封面"}</span>}
  </span>
}
