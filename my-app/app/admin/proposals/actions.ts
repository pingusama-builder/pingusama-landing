"use server"

import { revalidatePath } from "next/cache"
import { headers } from "next/headers"
import { z } from "zod"
import { requireAdmin } from "@/lib/auth"
import { approveWindowPairing, disconnectClient, pairingOrigin, registerClient, threadsaveOAuth } from "@/lib/proposals/oauth"
import { InvalidDraft } from "@/lib/proposals/prepare"
import { reviewInput, type ReviewInput } from "@/lib/proposals/schema"
import { markOpened, reviewProposal } from "@/lib/proposals/store"

const inbox = "/admin/proposals"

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
      return { ok: false, stale, error: stale
        ? "呢份稿已經喺另一頁更新，請重新載入再確認。"
        : "未能完成操作，請確認稿件狀態。" } as const
    }
    revalidatePath(inbox)
    revalidatePath(inbox + "/" + parsed.data.id)
    if (result.status === "published") {
      if (result.kind === "blog") {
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
