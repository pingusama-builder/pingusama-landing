"use client";

import { useState, useRef, useCallback, useEffect, useTransition } from "react";
import {
  listThreadsAction,
  getThreadAction,
  getAvailableModelsAction,
  setThreadModelPreferenceAction,
  inferFromThreadAction,
  getThreadDebugLogAction,
  deleteThreadAction,
  type ThreadSummary,
} from "@/app/admin/chat/actions";
import type { ModelPreference } from "@/lib/chat/models";
import {
  DEFAULT_CLIENT_VERTEX_MODELS,
  isValidVertexModelId,
} from "@/lib/chat/model-catalog";
import { appendAssistantDelta } from "@/lib/chat/stream-updater";
import { MarkdownText } from "@/components/MarkdownText";
import type { WebSource } from "@/lib/chat/tavily-search";
import { debugLogToMarkdown } from "@/lib/chat/debug-log";

interface UIMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
  streaming?: boolean;
  model?: string | null;
}

function filenameStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function useLockBodyScroll(lock: boolean) {
  useEffect(() => {
    if (!lock) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [lock]);
}

function useEscapeKey(onClose: () => void, isOpen: boolean) {
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [isOpen, onClose]);
}

function useFocusTrap(
  containerRef: React.RefObject<HTMLDivElement | null>,
  isOpen: boolean
) {
  useEffect(() => {
    if (!isOpen || !containerRef.current) return;
    const container = containerRef.current;
    const focusable = Array.from(
      container.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      )
    ) as HTMLElement[];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    first.focus();
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [isOpen, containerRef]);
}

export default function ChatUI({ initialThreads }: { initialThreads: ThreadSummary[] }) {
  const [threads, setThreads] = useState<ThreadSummary[]>(initialThreads);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toolLog, setToolLog] = useState<string[]>([]);
  const [modelPref, setModelPref] = useState<ModelPreference>("auto");
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>([...DEFAULT_CLIENT_VERTEX_MODELS]);
  const [liveModel, setLiveModel] = useState<string | null>(null); // tier shown while streaming
  const [liveModelId, setLiveModelId] = useState<string | null>(null); // resolved Vertex model id
  const [reasoningPref, setReasoningPref] = useState<"auto" | "minimal" | "low" | "medium" | "high">("auto");
  const [reasoningMenuOpen, setReasoningMenuOpen] = useState(false);
  const [liveEffort, setLiveEffort] = useState<string | null>(null);
  const [inferPending, startInferTransition] = useTransition();
  const [inferStatus, setInferStatus] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [webMode, setWebMode] = useState<"auto" | "on" | "off">("auto");
  const [webSources, setWebSources] = useState<WebSource[]>([]);
  const [webQuery, setWebQuery] = useState<string | null>(null);
  const [webStatus, setWebStatus] = useState<{
    status: "empty" | "unavailable" | "subject_absent";
    reason?: string;
    subject?: string;
    query?: string;
  } | null>(null);
  const [webPhase, setWebPhase] = useState<string | null>(null);
  const [webQueries, setWebQueries] = useState<string[]>([]);
  // External-verification suggestion (round-7 pivot): when the detector
  // PROPOSES, the route returns {pendingChoice} JSON instead of a stream.
  // We render an inline, non-blocking [Search public sources] / [Stay on this
  // site] choice; the click is a resume POST (read as a normal SSE stream).
  const [pendingChoice, setPendingChoice] = useState<{
    id: string;
    reason: string;
    subject: string | null;
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const idCounter = useRef(0);
  const nextId = () => `m${++idCounter.current}`;

  const [deleteTarget, setDeleteTarget] = useState<ThreadSummary | null>(null);
  const [alsoDeleteMemories, setAlsoDeleteMemories] = useState(false);
  const [deletePending, startDeleteTransition] = useTransition();
  const deleteModalRef = useRef<HTMLDivElement>(null);

  const cancelDelete = () => {
    setDeleteTarget(null);
    setAlsoDeleteMemories(false);
  };

  const confirmDelete = () => {
    if (!deleteTarget || deletePending) return;
    startDeleteTransition(async () => {
      const targetId = deleteTarget.id;
      const wasActive = targetId === activeId;
      const res = await deleteThreadAction(targetId, { alsoDeleteMemories });
      if (!res.success) {
        setError(res.error); // keep the modal open so the user can retry/cancel
        return;
      }
      setDeleteTarget(null);
      setAlsoDeleteMemories(false);
      setError(null);
      setThreads(await listThreadsAction());
      if (wasActive) {
        setActiveId(null);
        setMessages([]);
      }
    });
  };

  useLockBodyScroll(deleteTarget !== null);
  useEscapeKey(cancelDelete, deleteTarget !== null);
  useFocusTrap(deleteModalRef, deleteTarget !== null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, toolLog, pendingChoice]);

  useEffect(() => {
    if (typeof getAvailableModelsAction !== "function") return;
    let active = true;
    getAvailableModelsAction()
      .then((res) => {
        if (active && res && Array.isArray(res.models) && res.models.length > 0) {
          setAvailableModels(res.models);
        }
      })
      .catch(() => {
        /* keep default catalog */
      });
    return () => {
      active = false;
    };
  }, []);

  // Esc on the inline source-choice = Stay on this site (a11y, round-7 §5).
  // Not a modal, so no focus trap — just a key shortcut on the active choice.
  useEffect(() => {
    if (!pendingChoice) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void chooseSource("stay");
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
    // chooseSource is a stable useCallback below; deps covered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingChoice]);

  const openThread = useCallback(
    async (id: string) => {
      setActiveId(id);
      setError(null);
      setToolLog([]);
      setLiveModel(null);
      setLiveModelId(null);
      setLiveEffort(null);
      setWebSources([]);
      setWebQuery(null);
      setWebStatus(null);
      setWebPhase(null);
      setWebQueries([]);
      setPendingChoice(null);
      const { thread, messages: rows } = await getThreadAction(id);
      setModelPref(thread?.model_preference ?? "auto");
      setMessages(
        rows.map((r) => ({
          id: r.id,
          role: (r.role === "tool" ? "tool" : (r.role as "user" | "assistant")) as UIMessage["role"],
          content: r.content ?? "",
          toolName:
            r.role === "tool"
              ? ((r.tool_calls as { name?: string } | null)?.name ?? "tool")
              : undefined,
          model: r.role === "assistant" ? r.model ?? null : null,
        }))
      );
    },
    []
  );

  const newConversation = () => {
    setActiveId(null);
    setMessages([]);
    setToolLog([]);
    setError(null);
    setModelPref("auto");
    setLiveModel(null);
    setLiveModelId(null);
    setLiveEffort(null);
    setWebMode("auto");
    setWebSources([]);
    setWebQuery(null);
    setWebStatus(null);
    setWebPhase(null);
    setWebQueries([]);
    setPendingChoice(null);
  };

  const inferNow = () => {
    if (!activeId || streaming || inferPending) return;
    setInferStatus(null);
    startInferTransition(async () => {
      const res =
        reasoningPref === "auto"
          ? await inferFromThreadAction(activeId)
          : await inferFromThreadAction(activeId, { effort: reasoningPref });
      if (!res.success) {
        setInferStatus(`Error: ${res.error}`);
        return;
      }
      const { saved, dropped, skipped, scanned } = res.summary;
      if (scanned === 0) {
        setInferStatus("No new messages since last save.");
        return;
      }
      if (saved.length === 0) {
        setInferStatus("No new memories worth keeping.");
        return;
      }
      const names = saved.map((s) => s.name).join(", ");
      setInferStatus(
        `Saved ${saved.length} memories: ${names}.${dropped ? ` Dropped ${dropped}.` : ""}${
          skipped ? ` Skipped ${skipped}.` : ""
        }`
      );
    });
  };

  const downloadDebugLog = async (format: "json" | "md") => {
    if (!activeId || downloading) return;
    setDownloading(true);
    try {
      const res = await getThreadDebugLogAction(activeId);
      if (!res.success) {
        setError(res.error);
        return;
      }
      const stamp = filenameStamp();
      const blob =
        format === "json"
          ? new Blob([JSON.stringify(res.log, null, 2)], { type: "application/json" })
          : new Blob([debugLogToMarkdown(res.log)], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `chat-${res.log.thread.id}-${stamp}.${format === "json" ? "json" : "md"}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Download failed");
    } finally {
      setDownloading(false);
    }
  };

  // Consume a chat SSE stream into UI state. Returns the threadId carried by
  // the stream (for post-stream thread activation). Shared by send() (normal
  // turn) and chooseSource() (resume after an external-verification choice).
  const consumeStream = async (res: Response, fallbackThreadId: string | null): Promise<string | null> => {
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`Request failed (${res.status}): ${errText}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let threadId = fallbackThreadId;

    const handleEvent = (payload: string) => {
      if (!payload) return;
      let evt: { type: string; [k: string]: unknown };
      try {
        evt = JSON.parse(payload);
      } catch {
        return;
      }
      switch (evt.type) {
        case "thread":
          threadId = (evt.threadId as string) ?? threadId;
          break;
        case "model": {
          const tier = (evt.tier as string) ?? null;
          setLiveModel(tier);
          setLiveModelId(typeof evt.modelId === "string" ? evt.modelId : null);
          setLiveEffort(typeof evt.effort === "string" ? evt.effort : null);
          setMessages((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (last && last.role === "assistant") {
              last.model = (evt.modelId as string) ?? last.model;
            }
            return next;
          });
          break;
        }
        case "content": {
          const delta = (evt.delta as string) ?? "";
          setMessages((prev) => appendAssistantDelta(prev, "content", delta));
          break;
        }
        case "tool": {
          const name = (evt.name as string) ?? "tool";
          const status = (evt.status as string) ?? "";
          setToolLog((l) => [...l, `${name} · ${status}`]);
          break;
        }
        case "web_phase": {
          setWebPhase((evt.phase as string) ?? null);
          break;
        }
        case "web_sources": {
          setWebQuery((evt.query as string) ?? null);
          setWebSources((evt.sources as WebSource[]) ?? []);
          setWebQueries((evt.queries as string[]) ?? []);
          break;
        }
        case "web_status": {
          setWebStatus({
            status: evt.status as "empty" | "unavailable" | "subject_absent",
            reason: (evt.reason as string) ?? undefined,
            subject: (evt.subject as string) ?? undefined,
            query: (evt.query as string) ?? undefined,
          });
          break;
        }
        case "done":
          setMessages((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (last) last.streaming = false;
            return next;
          });
          break;
        case "error":
          setError((evt.message as string) ?? "Chat error");
          setMessages((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (last && last.role === "assistant" && last.content === "") {
              next.pop();
            } else if (last) {
              last.streaming = false;
            }
            return next;
          });
          break;
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.startsWith("data:")) handleEvent(line.slice(5).trim());
      }
    }
    if (buffer.startsWith("data:")) handleEvent(buffer.slice(5).trim());
    return threadId;
  };

  const send = async () => {
    const text = input.trim();
    if (!text || streaming) return;
    setInput("");
    setError(null);
    setStreaming(true);
    setToolLog([]);
    setWebSources([]);
    setWebQuery(null);
    setWebStatus(null);
    setWebPhase(null);
    setWebQueries([]);
    setPendingChoice(null);

    const userMsg: UIMessage = { id: nextId(), role: "user", content: text };
    const assistantMsg: UIMessage = { id: nextId(), role: "assistant", content: "", streaming: true };
    setMessages((m) => [...m, userMsg, assistantMsg]);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: activeId,
          message: text,
          webMode,
          modelPreference: modelPref,
          reasoningEffort: reasoningPref,
        }),
      });
      // The route returns a plain JSON {threadId, pendingChoice} (not a stream)
      // when the detector PROPOSES external verification — pause-before-
      // synthesize. Render the inline choice; no assistant content yet.
      const ct = res.headers.get("Content-Type") ?? "";
      if (ct.includes("application/json") || !res.body) {
        const json = (await res.json()) as {
          threadId?: string;
          pendingChoice?: { id: string; reason: string; subject: string | null };
          error?: string;
        };
        if (json.error) throw new Error(json.error);
        if (json.pendingChoice) {
          // Drop the optimistic empty assistant bubble — there is no answer
          // yet; the choice block stands in for it until the user resumes.
          setMessages((prev) => {
            const next = [...prev];
            const last = next[next.length - 1];
            if (last && last.role === "assistant" && last.content === "") next.pop();
            return next;
          });
          if (json.threadId && json.threadId !== activeId) setActiveId(json.threadId);
          setPendingChoice({
            id: json.pendingChoice.id,
            reason: json.pendingChoice.reason,
            subject: json.pendingChoice.subject ?? null,
          });
          setThreads(await listThreadsAction());
          return;
        }
        throw new Error("Unexpected response from server");
      }

      const threadId = await consumeStream(res, activeId);
      if (threadId && threadId !== activeId) setActiveId(threadId);
      setThreads(await listThreadsAction());
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Send failed";
      setError(msg);
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.role === "assistant" && last.content === "") next.pop();
        else if (last) last.streaming = false;
        return next;
      });
    } finally {
      setStreaming(false);
    }
  };

  // Resume an external-verification turn: the user picked approve (search) or
  // decline (stay). Sends a resume POST; the route resolves the pending row
  // and streams the synthesis (search → audited pipeline, stay → site-first).
  const chooseSource = async (choice: "search" | "stay") => {
    if (!pendingChoice || streaming) return;
    const pc = pendingChoice;
    setPendingChoice(null);
    setError(null);
    setStreaming(true);
    setToolLog([]);
    setWebSources([]);
    setWebQuery(null);
    setWebStatus(null);
    setWebPhase(null);
    setWebQueries([]);
    // A real assistant answer now streams into a fresh bubble.
    const assistantMsg: UIMessage = { id: nextId(), role: "assistant", content: "", streaming: true };
    setMessages((m) => [...m, assistantMsg]);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: activeId,
          sourceChoice: choice,
          pendingChoiceId: pc.id,
          ...(modelPref !== "auto" ? { modelPreference: modelPref } : {}),
          ...(reasoningPref !== "auto" ? { reasoningEffort: reasoningPref } : {}),
        }),
      });
      const threadId = await consumeStream(res, activeId);
      if (threadId && threadId !== activeId) setActiveId(threadId);
      setThreads(await listThreadsAction());
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Resume failed";
      setError(msg);
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last && last.role === "assistant" && last.content === "") next.pop();
        else if (last) last.streaming = false;
        return next;
      });
    } finally {
      setStreaming(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="chat-shell">
      <aside className="chat-threads">
        <button className="chat-new" onClick={newConversation} disabled={streaming}>
          + New conversation
        </button>
        <ul>
          {threads.length === 0 && (
            <li className="chat-threads-empty">No conversations yet.</li>
          )}
          {threads.map((t) => (
            <li key={t.id} className="chat-thread-row">
              <button
                className={`chat-thread-btn${t.id === activeId ? " active" : ""}`}
                onClick={() => openThread(t.id)}
                disabled={streaming}
              >
                <span className="chat-thread-title">{t.title}</span>
                <span className="chat-thread-meta">{t.messageCount} msgs</span>
              </button>
              <button
                type="button"
                className="chat-thread-delete"
                aria-label={`Delete conversation: ${t.title}`}
                title="Delete this conversation"
                disabled={streaming}
                onClick={() => {
                  setDeleteTarget(t);
                  setAlsoDeleteMemories(false);
                  setError(null);
                }}
              >
                🗑
              </button>
            </li>
          ))}
        </ul>
        <a className="chat-mem-link" href="/admin/chat/memories">
          Manage memories →
        </a>
      </aside>

      <section className="chat-main">
        <div className="chat-head">
          <div className="chat-model-pill-wrap">
            <button
              type="button"
              className="chat-model-pill"
              onClick={() => {
                setReasoningMenuOpen(false);
                setModelMenuOpen((o) => !o);
              }}
              disabled={streaming}
              aria-haspopup="menu"
              aria-expanded={modelMenuOpen}
              title="Change the model or tier for this thread (works before turn 1 too)"
            >
              Model:{" "}
              {modelPref === "auto"
                ? `auto → ${liveModel ?? "medium"}`
                : isValidVertexModelId(modelPref) && liveModelId && liveModelId !== modelPref
                  ? `${modelPref} → ${liveModelId}`
                  : modelPref}
            </button>
            {modelMenuOpen && (() => {
              const menuModels =
                isValidVertexModelId(modelPref) && !availableModels.includes(modelPref)
                  ? [...availableModels, modelPref]
                  : availableModels;
              const selectModelPref = async (p: ModelPreference) => {
                setModelMenuOpen(false);
                const prev = modelPref;
                setModelPref(p);
                setLiveModelId(null);
                if (!activeId) return;
                const res = await setThreadModelPreferenceAction(activeId, p);
                if (!res.success) {
                  setModelPref(prev);
                  setError(res.error);
                }
              };
              return (
                <div className="chat-model-menu" role="menu">
                  <button
                    type="button"
                    className={`chat-model-option${modelPref === "auto" ? " active" : ""}`}
                    role="menuitem"
                    onClick={() => void selectModelPref("auto")}
                  >
                    auto (route by difficulty)
                  </button>
                  {menuModels.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`chat-model-option${m === modelPref ? " active" : ""}`}
                      role="menuitem"
                      onClick={() => void selectModelPref(m as ModelPreference)}
                    >
                      {m}
                    </button>
                  ))}
                  {(["small", "medium", "large"] as ModelPreference[]).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={`chat-model-option${p === modelPref ? " active" : ""}`}
                      role="menuitem"
                      onClick={() => void selectModelPref(p)}
                    >
                      {p}
                      {p === "small"
                        ? " (low thinking)"
                        : p === "medium"
                          ? " (medium thinking)"
                          : " (high thinking)"}
                    </button>
                  ))}
                </div>
              );
            })()}
          </div>
          <div className="chat-model-pill-wrap">
            <button
              type="button"
              className="chat-model-pill chat-thinking-pill"
              onClick={() => {
                setModelMenuOpen(false);
                setReasoningMenuOpen((o) => !o);
              }}
              disabled={streaming}
              aria-haspopup="menu"
              aria-expanded={reasoningMenuOpen}
              title="Override Vertex Gemini thinkingLevel (or leave on auto)"
            >
              Thinking: {reasoningPref === "auto" ? `auto${liveEffort ? ` → ${liveEffort}` : ""}` : reasoningPref}
            </button>
            {reasoningMenuOpen && (
              <div className="chat-model-menu" role="menu">
                {(["auto", "minimal", "low", "medium", "high"] as const).map((eff) => (
                  <button
                    key={eff}
                    type="button"
                    className={`chat-model-option${eff === reasoningPref ? " active" : ""}`}
                    role="menuitem"
                    onClick={() => {
                      setReasoningMenuOpen(false);
                      setReasoningPref(eff);
                    }}
                  >
                    {eff}
                    {eff === "auto" ? " (co-adaptive)" : ""}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            className="chat-infer-btn"
            onClick={inferNow}
            disabled={streaming || !activeId || inferPending}
            title="Read this conversation and save durable memories to the bank"
          >
            {inferPending ? "Inferring…" : "Save memories now"}
          </button>
          <button
            type="button"
            className="chat-debug-btn"
            onClick={() => downloadDebugLog("json")}
            disabled={streaming || !activeId || downloading}
            title="Download this thread's full transcript + the model's reasoning (JSON)"
          >
            {downloading ? "…" : "⬇ JSON"}
          </button>
          <button
            type="button"
            className="chat-debug-btn"
            onClick={() => downloadDebugLog("md")}
            disabled={streaming || !activeId || downloading}
            title="Download this thread's full transcript + the model's reasoning (Markdown)"
          >
            {downloading ? "…" : "⬇ MD"}
          </button>
        </div>

        {inferStatus && <div className="chat-infer-status">{inferStatus}</div>}

        <div className="chat-scroll" ref={scrollRef}>
          {messages.length === 0 && (
            <div className="chat-empty">
              <p className="chat-empty-title">Ask the companion.</p>
              <p className="chat-empty-hint">
                It knows this site — the blog, the shelf, the wheel, the vault, the
                code — and remembers what matters across conversations. Admin-only
                pilot: it can save memories and read the site, but it can&apos;t
                edit anything.
              </p>
            </div>
          )}
          {messages.map((m) =>
            m.role === "tool" ? (
              <div key={m.id} className="chat-tool-line">
                <span className="chat-tool-pin" />
                <span>
                  <strong>{m.toolName}</strong> — {m.content}
                </span>
              </div>
            ) : (
              <div key={m.id} className={`chat-msg ${m.role}`}>
                <div className="chat-msg-role">
                  {m.role === "user" ? "you" : "companion"}
                  {m.role === "assistant" && m.model && (
                    <span className="chat-msg-model"> · {m.model}</span>
                  )}
                </div>
                <div className="chat-msg-body">
                  {m.role === "assistant"
                    ? m.content
                      ? <MarkdownText>{m.content}</MarkdownText>
                      : (m.streaming ? <span className="chat-typing">…</span> : "")
                    : m.content}
                </div>
              </div>
            )
          )}
          {toolLog.length > 0 && (
            <div className="chat-toollog">
              {toolLog.map((t, i) => (
                <div key={i}>{t}</div>
              ))}
            </div>
          )}
          {pendingChoice && (
            <div
              className="chat-source-choice"
              role="group"
              aria-label="External verification choice"
            >
              <p className="chat-source-choice-label">
                This might depend on current public information
                {pendingChoice.subject ? (
                  <>
                    {" "}about <span className="chat-source-choice-subject">{pendingChoice.subject}</span>
                  </>
                ) : null}
                . I can search and cite public sources, or answer from this site
                and my existing context.
              </p>
              <div className="chat-source-choice-actions">
                <button
                  type="button"
                  className="chat-source-choice-btn primary"
                  onClick={() => chooseSource("search")}
                  disabled={streaming}
                  autoFocus
                >
                  Search public sources
                </button>
                <button
                  type="button"
                  className="chat-source-choice-btn"
                  onClick={() => chooseSource("stay")}
                  disabled={streaming}
                >
                  Stay on this site
                </button>
              </div>
            </div>
          )}
        </div>

        {error && <div className="chat-error">{error}</div>}

        {(webSources.length > 0 || webStatus || (webMode !== "off" && webPhase && webPhase !== "done")) && (
          <div className="chat-web-panel" data-web-status={webStatus?.status ?? "ok"}>
            {webPhase && webPhase !== "done" && (
              <div className="chat-web-phase" aria-live="polite">
                {webPhase === "rewriting"
                  ? "Rewriting the search…"
                  : webPhase === "searching"
                    ? "Searching public sources…"
                    : webPhase === "reading"
                      ? "Reading the top sources…"
                      : ""}
              </div>
            )}
            {webSources.length > 0 && (
              <>
                <div className="chat-web-header">
                  Public sources{webQuery ? ` for “${webQuery}”` : ""}
                </div>
                {webQueries.length > 0 && (
                  <div className="chat-web-queries">Queries: {webQueries.join(" · ")}</div>
                )}
                <ul className="chat-web-list">
                  {webSources.map((s, i) => (
                    <li key={`${s.url}-${i}`} className="chat-web-item">
                      <a
                        href={s.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="chat-web-link"
                      >
                        {s.title || s.domain}
                      </a>
                      <span className="chat-web-domain"> · {s.domain}</span>
                      {(s as WebSource & { readFull?: boolean }).readFull && (
                        <span className="chat-web-readfull"> · read in full</span>
                      )}
                      {s.snippet && <p className="chat-web-snippet">{s.snippet}</p>}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {webStatus && (
              <div className={`chat-web-status chat-web-status-${webStatus.status}`}>
                {webStatus.status === "empty"
                  ? "No public web results found."
                  : webStatus.status === "subject_absent"
                    ? `Public sources found, but none mention “${webStatus.subject ?? "the subject"}” — the answer below will say it could not confirm from the web.`
                    : `Web search unavailable${webStatus.reason ? `: ${webStatus.reason}` : "."}`}
              </div>
            )}
          </div>
        )}

        <div className="chat-composer">
          <textarea
            className="chat-input"
            placeholder="Ask anything — about the site, or anything else…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            rows={2}
            disabled={streaming}
          />
          <button
            type="button"
            className={`chat-web-toggle${webMode !== "auto" ? " active" : ""}`}
            onClick={() => setWebMode((m) => (m === "auto" ? "on" : m === "on" ? "off" : "auto"))}
            disabled={streaming}
            aria-pressed={webMode === "on"}
            aria-label={`Web search: ${webMode}`}
            title={`Web search: ${webMode} (auto / on / off)`}
          >
            查公開資料：{webMode}
          </button>
          <button className="chat-send" onClick={send} disabled={streaming || !input.trim()}>
            {streaming ? "…" : "Send"}
          </button>
        </div>
      </section>

      {deleteTarget && (
        <div
          ref={deleteModalRef}
          className="chat-delete-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="chat-delete-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) cancelDelete();
          }}
        >
          <div className="chat-delete-card">
            <h2 id="chat-delete-title" className="chat-delete-heading">
              Delete conversation?
            </h2>
            <p className="chat-delete-thread-title">{deleteTarget.title}</p>
            <p className="chat-delete-count">
              {deleteTarget.messageCount} messages will be deleted.
            </p>
            {deleteTarget.sourcedMemoryCount > 0 && (
              <label className="chat-delete-mem-choice">
                <input
                  type="checkbox"
                  checked={alsoDeleteMemories}
                  onChange={(e) => setAlsoDeleteMemories(e.target.checked)}
                />
                Also delete {deleteTarget.sourcedMemoryCount}{" "}
                {deleteTarget.sourcedMemoryCount === 1 ? "memory" : "memories"}{" "}
                sourced from this conversation
              </label>
            )}
            {error && (
              <p className="chat-delete-error" role="alert">
                {error}
              </p>
            )}
            <div className="chat-delete-actions">
              <button
                type="button"
                className="chat-delete-cancel"
                onClick={cancelDelete}
                disabled={deletePending}
              >
                Cancel
              </button>
              <button
                type="button"
                className="chat-delete-confirm"
                onClick={confirmDelete}
                disabled={deletePending}
              >
                {deletePending ? "Deleting…" : "Delete thread"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
