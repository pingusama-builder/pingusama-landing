"use server"

import { revalidatePath } from "next/cache"
import { headers } from "next/headers"
import { z } from "zod"
import { requireAdmin } from "@/lib/auth"
import { approveWindowPairing, disconnectClient, pairingOrigin, registerClient, threadsaveOAuth } from "@/lib/proposals/oauth"
import { InvalidDraft } from "@/lib/proposals/prepare"
import { reviewInput, tbrApprovals, type ReviewInput, type TbrApproval } from "@/lib/proposals/schema"
import { approveTbr, markOpened, reviewProposal } from "@/lib/proposals/store"

const inbox = "/admin/proposals"

function reviewError(code: string | undefined) {
  switch (code) {
    case "stale": return "呢份提案已經更新，請重新載入再確認。"
    case "on_shelf": return "Reading 或 TBR 已有呢本書，原有書目同備註會保留。"
    case "source_changed": return "來源已經唔喺 Threadsave「書」分類，請重新核對收藏。"
    case "cover_changed": return "原本嘅封面已失效。請編輯選擇唔用封面，或者重新投稿。"
    case "shelf_full": return "書架已達 100 本，請先整理書架。"
    case "shelf_unavailable": return "未能讀取書架，請稍後再試。"
    default: return "未能完成操作，請確認提案狀態。"
  }
}

function refreshShelf() {
  revalidatePath("/")
  revalidatePath("/admin/bench")
}

export async function approveTbrAction(items: TbrApproval[]) {
  const admin = await requireAdmin()
  const parsed = tbrApprovals.safeParse(items)
  if (!parsed.success) return { ok: false, error: "請選擇 1 至 20 本待批書目。" } as const
  try {
    const results = await approveTbr(admin.id, parsed.data)
    const approved = results.filter(item => "status" in item)
    revalidatePath(inbox)
    for (const { id } of results) revalidatePath(inbox + "/" + id)
    if (approved.length) refreshShelf()
    return { ok: true, items: results.map(item => ({
      id: item.id, error: "error" in item ? reviewError(item.error) : null,
    })) } as const
  } catch {
    return { ok: false, error: "未能確認批核結果，請重新載入待批箱核對。" } as const
  }
}

export async function markReadAction(id: string) {
  const admin = await requireAdmin()
  if (!z.uuid().safeParse(id).success) return false
  try {
    await markOpened(admin.id, id)
    revalidatePath(inbox + "/" + id)
    return true
  } catch {
    return false
  }
}

export async function reviewAction(input: ReviewInput) {
  const admin = await requireAdmin()
  const parsed = reviewInput.safeParse(input)
  if (!parsed.success) return { ok: false, error: "請檢查稿件同操作。" } as const
  try {
    const result = await reviewProposal(admin.id, parsed.data)
    if ("error" in result) {
      const stale = result.error === "stale"
      return { ok: false, stale, error: reviewError(result.error) } as const
    }
    revalidatePath(inbox)
    revalidatePath(inbox + "/" + parsed.data.id)
    if (result.status === "published") {
      if (result.kind === "tbr") {
        refreshShelf()
      } else if (result.kind === "blog") {
        revalidatePath("/")
        revalidatePath("/blog")
        revalidatePath("/blog/" + result.slug)
        revalidatePath("/admin/blog")
      } else {
        revalidatePath("/portrait/tinker")
        revalidatePath("/api/tinker-entries")
        revalidatePath("/admin/tinker")
      }
    }
    return { ok: true } as const
  } catch (error) {
    return { ok: false, error: error instanceof InvalidDraft ? error.message : "未能完成操作，請重新載入確認狀態。" } as const
  }
}

const libraryPath = "/admin/threadsave/dots"

export async function connectAction(redirectUri: string, library = false) {
  const admin = await requireAdmin()
  try {
    if (!pairingOrigin(await headers())) throw new Error("Invalid origin")
    const register = library === true ? threadsaveOAuth.registerClient : registerClient
    const credentials = await register(admin.id, redirectUri)
    revalidatePath(library === true ? libraryPath : inbox)
    return { ok: true, ...credentials } as const
  } catch {
    return { ok: false, error: "未能建立連接。請核對 ChatGPT 回調網址同現有連接。" } as const
  }
}

export async function approvePairAction(id: string, code: string, library = false) {
  const admin = await requireAdmin()
  if (!pairingOrigin(await headers())) return false
  try {
    const approve = library === true ? threadsaveOAuth.approveWindowPairing : approveWindowPairing
    return await approve(admin.id, id, code)
  } catch {
    return false
  }
}

export async function disconnectAction(id: string, library = false) {
  const admin = await requireAdmin()
  try {
    if (!pairingOrigin(await headers())) throw new Error("Invalid origin")
    const disconnect = library === true ? threadsaveOAuth.disconnectClient : disconnectClient
    await disconnect(admin.id, id)
    revalidatePath(library === true ? libraryPath : inbox)
    return { ok: true } as const
  } catch {
    return { ok: false, error: "未能撤銷連接，請重新載入再試。" } as const
  }
}
