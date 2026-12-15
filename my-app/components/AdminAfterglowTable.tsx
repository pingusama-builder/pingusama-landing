"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useState, useTransition } from "react"
import {
  AfterglowEntry,
  AfterglowHoldType,
  AfterglowStatus,
} from "@/lib/db/afterglow"
import {
  deleteAfterglowEntryAction,
  setAfterglowStatusAction,
  settleAfterglowAction,
} from "@/app/admin/afterglow/actions"

const STATUS_LABELS: Record<AfterglowStatus, string> = {
  pending: "待看",
  published: "入眼",
  archived: "收起",
}

const HOLD_LABELS: Record<AfterglowHoldType, string> = {
  blocked: "受阻",
  steeping: "沉澱",
  settled: "已成",
}

const KIND_LABELS: Record<string, string> = {
  code: "器",
  proposal: "策",
  file: "卷",
  note: "札",
}

function formatDate(iso: string | null): string {
  if (!iso) return "—"
  return new Date(iso).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  })
}

function statusClass(status: AfterglowStatus): string {
  switch (status) {
    case "published":
      return "pill live"
    case "archived":
      return "pill local"
    default:
      return "pill wip"
  }
}

export default function AdminAfterglowTable({
  entries,
}: {
  entries: AfterglowEntry[]
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [statusFilter, setStatusFilter] = useState<AfterglowStatus | "all">("all")
  const [holdFilter, setHoldFilter] = useState<AfterglowHoldType | "all">("all")

  const visible = entries
    .filter((e) => statusFilter === "all" || e.status === statusFilter)
    .filter((e) => holdFilter === "all" || e.hold_type === holdFilter)

  function run(fn: () => Promise<{ success: boolean; error?: string }>) {
    startTransition(async () => {
      const result = await fn()
      if (!result.success) alert(result.error ?? "Action failed")
      router.refresh()
    })
  }

  function handleDelete(entry: AfterglowEntry) {
    if (!confirm(`Delete 返景 entry「${entry.title}」? Unreferenced attachments are removed too.`)) return
    run(() => deleteAfterglowEntryAction(entry.id))
  }

  const chipStyle = (active: boolean) => ({
    fontFamily: "var(--font-mono, monospace)",
    fontSize: "0.78rem",
    padding: "2px 10px",
    borderRadius: 3,
    border: active ? "1px solid var(--terracotta)" : "1px solid var(--line)",
    background: active ? "rgba(0,0,0,0.04)" : "transparent",
    cursor: "pointer",
  })

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <span className="text-xs text-[var(--walnut-soft)] mr-1">狀態</span>
        {(["all", "pending", "published", "archived"] as const).map((s) => (
          <button
            key={s}
            type="button"
            style={chipStyle(statusFilter === s)}
            onClick={() => setStatusFilter(s)}
          >
            {s === "all" ? "全部" : STATUS_LABELS[s]}
          </button>
        ))}
        <span className="text-xs text-[var(--walnut-soft)] ml-4 mr-1">境況</span>
        {(["all", "blocked", "steeping", "settled"] as const).map((h) => (
          <button
            key={h}
            type="button"
            style={chipStyle(holdFilter === h)}
            onClick={() => setHoldFilter(h)}
          >
            {h === "all" ? "全部" : HOLD_LABELS[h]}
          </button>
        ))}
        <span className="text-xs text-[var(--walnut-soft)] ml-auto">
          {visible.length} / {entries.length} 帖
        </span>
      </div>

      {visible.length === 0 ? (
        <div className="detail">
          <p className="detail-desc">無符合篩選的帖。</p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" style={{ minWidth: 820 }}>
            <thead>
              <tr style={{ borderBottom: "1.5px solid var(--line)" }}>
                <th className="text-left py-3 px-2">標題</th>
                <th className="text-left py-3 px-2">諸處</th>
                <th className="text-left py-3 px-2">品類</th>
                <th className="text-left py-3 px-2">境況</th>
                <th className="text-left py-3 px-2">狀態</th>
                <th className="text-left py-3 px-2">日期</th>
                <th className="text-right py-3 px-2">操作</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((entry) => (
                <tr key={entry.id} style={{ borderBottom: "1px dashed var(--line)" }}>
                  <td className="py-3 px-2">
                    <Link href={`/admin/afterglow/edit/${entry.slug}`} className="open-link">
                      {entry.title}
                    </Link>
                    {entry.hold_reason && (
                      <div className="text-xs text-[var(--walnut-soft)] mt-1">
                        {HOLD_LABELS[entry.hold_type]} · {entry.hold_reason}
                      </div>
                    )}
                  </td>
                  <td className="py-3 px-2" style={{ color: "var(--walnut-soft)" }}>
                    {entry.project_name}
                    <div className="text-xs">{entry.git_version}</div>
                  </td>
                  <td className="py-3 px-2">{KIND_LABELS[entry.kind] ?? entry.kind}</td>
                  <td className="py-3 px-2">{HOLD_LABELS[entry.hold_type]}</td>
                  <td className="py-3 px-2">
                    <span className={statusClass(entry.status)}>
                      {STATUS_LABELS[entry.status]}
                    </span>
                  </td>
                  <td className="py-3 px-2" style={{ color: "var(--walnut-soft)" }}>
                    {formatDate(entry.crystallised_at)}
                  </td>
                  <td className="py-3 px-2 text-right whitespace-nowrap">
                    {entry.status !== "published" && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => run(() => setAfterglowStatusAction(entry.id, "published"))}
                        className="open-link mr-3"
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        入眼
                      </button>
                    )}
                    {entry.status === "published" && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => run(() => setAfterglowStatusAction(entry.id, "pending"))}
                        className="open-link mr-3"
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        退回待看
                      </button>
                    )}
                    {entry.hold_type !== "settled" && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => run(() => settleAfterglowAction(entry.id))}
                        className="open-link mr-3"
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        返境續完 → 已成
                      </button>
                    )}
                    {entry.status !== "archived" && (
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => run(() => setAfterglowStatusAction(entry.id, "archived"))}
                        className="open-link mr-3"
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer" }}
                      >
                        收起
                      </button>
                    )}
                    <Link href={`/admin/afterglow/edit/${entry.slug}`} className="open-link mr-3">
                      edit
                    </Link>
                    <Link
                      href="/portrait/afterglow"
                      target="_blank"
                      rel="noopener"
                      className="open-link mr-3"
                    >
                      view
                    </Link>
                    <button
                      type="button"
                      disabled={isPending}
                      onClick={() => handleDelete(entry)}
                      className="open-link"
                      style={{
                        background: "none",
                        border: "none",
                        padding: 0,
                        cursor: "pointer",
                        color: "var(--terracotta-d)",
                      }}
                    >
                      delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
