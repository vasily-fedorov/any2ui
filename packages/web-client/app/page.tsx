"use client";

import { DefaultChatTransport, isDataUIPart, readUIMessageStream } from "ai";
import { useChat } from "@ai-sdk/react";
import type { ActionPayload, ProcessableMessage } from "@a2ui/web_core";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { DataHealthPart } from "@a2ui/shared-protocol";
import { ChatPanel } from "@/components/ChatPanel";
import { Composer } from "@/components/Composer";
import { Rail } from "@/components/Rail";
import { SurfacePane } from "@/components/SurfacePane";
import { API_BASE, executeProposal, fetchSession, type ActionEnvelope, type SessionSnapshot } from "@/lib/api";
import { getOrCreateSessionId } from "@/lib/session";
import type { ServerDataPart, ServerUIMessage } from "@/lib/stream-types";
import { initialWorkspaceState, workspaceReducer } from "@/lib/workspace-state";
import type { WidgetRuntime } from "@/a2ui/runtime";

type MobilePane = "surface" | "chat";

/**
 * The workspace shell.
 *
 * One reducer owns every data part, fed by both `onData` (live) and
 * `message.parts` (the history the hook re-renders). Actions drain through the
 * same AI SDK transport and the same reducer, so a row selection and a chat turn
 * cannot produce two different surface states.
 */
export default function Page() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [pane, setPane] = useState<MobilePane>("surface");
  const [state, dispatch] = useReducer(workspaceReducer, initialWorkspaceState);

  useEffect(() => {
    const id = getOrCreateSessionId();
    sessionRef.current = id;
    setSessionId(id);
  }, []);

  const transport = useMemo(
    () =>
      new DefaultChatTransport<ServerUIMessage>({
        api: `${API_BASE}/api/chat`,
        body: () => ({ sessionId: sessionRef.current ?? "" }),
      }),
    [],
  );

  const onData = useCallback((part: ServerDataPart) => {
    dispatch({ type: "part", part });
  }, []);

  const chat = useChat<ServerUIMessage>({ transport, onData });
  const { messages, status, error } = chat;

  // The history path. `onData` fires only for live traffic, so every part is
  // also replayed from `message.parts`; the reducer's identity keys make the
  // second delivery a no-op rather than a second `createSurface`.
  useEffect(() => {
    for (const message of messages) {
      for (const part of message.parts) {
        if (isDataUIPart(part)) dispatch({ type: "part", part, replay: true });
      }
    }
  }, [messages]);

  const refreshSession = useCallback(async () => {
    const id = sessionRef.current;
    if (id === null) return;
    const next = await fetchSession(id);
    if (next !== null) setSnapshot(next);
  }, []);

  useEffect(() => {
    if (sessionId === null) return;
    void refreshSession();
  }, [sessionId, refreshSession]);

  // A turn can create the session (and its health/title), so a finished turn is
  // the first moment GET /api/session can answer.
  useEffect(() => {
    if (status !== "ready" || messages.length === 0) return;
    void refreshSession();
  }, [status, messages.length, refreshSession]);

  const applyActionStream = useCallback(async (action: ActionEnvelope) => {
    const id = sessionRef.current;
    if (id === null) return;
    try {
      const transport = new DefaultChatTransport<ServerUIMessage>({
        api: `${API_BASE}/api/action`,
        body: { sessionId: id, action },
      });
      const stream = await transport.sendMessages({
        trigger: "submit-message",
        chatId: `action-${action.timestamp}`,
        messageId: undefined,
        messages: [],
        abortSignal: undefined,
      });
      for await (const message of readUIMessageStream<ServerUIMessage>({ stream })) {
        for (const part of message.parts) {
          // This is live delivery, not a history replay: the parts of an action
          // stream never enter `chat.messages`, so this loop is their only path to
          // the reducer. Marking it `replay` would let an earlier dismissal swallow
          // a genuine action failure; the per-part content keys already stop the
          // growing stream snapshots from applying twice.
          if (isDataUIPart(part)) dispatch({ type: "part", part });
        }
      }
    } catch (failure) {
      dispatch({
        type: "part",
        part: {
          type: "data-notice",
          id: "notice",
          data: {
            kind: "error",
            message: failure instanceof Error ? failure.message : "The action failed.",
          },
        },
      });
    }
  }, []);

  const onAction = useCallback(
    (payload: ActionPayload) => {
      void applyActionStream({
        version: "1.0",
        name: payload.name,
        surfaceId: payload.surfaceId,
        sourceComponentId: payload.sourceComponentId,
        timestamp: payload.timestamp,
        context: payload.context,
      });
    },
    [applyActionStream],
  );

  const selectGoal = useCallback(
    (goalId: string) => {
      void applyActionStream({
        version: "1.0",
        name: "select_goal",
        surfaceId: "main",
        sourceComponentId: "rail",
        timestamp: new Date().toISOString(),
        context: { goalId },
      });
    },
    [applyActionStream],
  );

  const runtime = useMemo<WidgetRuntime | null>(
    () =>
      sessionId === null
        ? null
        : {
            sessionId,
            execute: (proposalId, values) => executeProposal(sessionId, proposalId, values),
          },
    [sessionId],
  );

  const send = (text: string) => {
    if (status === "submitted" || status === "streaming") return;
    setPane("chat");
    void chat.sendMessage({ text });
  };

  const busy = status === "submitted" || status === "streaming";
  const health: DataHealthPart["data"] | null = state.health ?? snapshot?.health ?? null;
  const surfaceMessages: readonly ProcessableMessage[] = state.surfaces["main"] ?? [];

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-canvas text-ink">
      <header className="shrink-0 border-b border-line px-4 py-3 lg:hidden">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[0.65rem] font-semibold uppercase tracking-[0.12em] text-muted">Target</p>
            <h1 className="truncate text-base font-semibold tracking-tight">{snapshot?.title ?? "Workspace"}</h1>
          </div>
          <div className="flex rounded-control border border-line p-0.5" role="tablist" aria-label="Workspace panes">
            <button
              type="button"
              role="tab"
              aria-selected={pane === "surface"}
              onClick={() => setPane("surface")}
              className={`rounded-control px-3 py-1.5 text-xs font-medium ${
                pane === "surface" ? "bg-accent text-accent-ink" : "text-muted"
              }`}
            >
              Surface
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={pane === "chat"}
              onClick={() => setPane("chat")}
              className={`rounded-control px-3 py-1.5 text-xs font-medium ${
                pane === "chat" ? "bg-accent text-accent-ink" : "text-muted"
              }`}
            >
              Chat
            </button>
          </div>
        </div>
      </header>

      <details className="shrink-0 border-b border-line px-4 py-2 lg:hidden">
        <summary className="cursor-pointer select-none text-xs font-semibold uppercase tracking-[0.12em] text-muted">
          Goals and steps
        </summary>
        <Rail
          title={snapshot?.title ?? null}
          pills={state.goals?.goals ?? []}
          steps={state.goals?.steps ?? []}
          activeGoal={state.goals !== null ? state.goals.activeGoal : (snapshot?.activeGoal ?? null)}
          rules={[]}
          goalsKnown={state.goals !== null}
          onSelectGoal={selectGoal}
        />
      </details>

      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-[220px] shrink-0 flex-col border-r border-line lg:flex">
          <Rail
            title={snapshot?.title ?? null}
            pills={state.goals?.goals ?? []}
            steps={state.goals?.steps ?? []}
            activeGoal={state.goals !== null ? state.goals.activeGoal : (snapshot?.activeGoal ?? null)}
            rules={[]}
            goalsKnown={state.goals !== null}
            onSelectGoal={selectGoal}
          />
        </aside>

        <main className={`min-h-0 min-w-0 flex-1 flex-col ${pane === "surface" ? "flex" : "hidden"} lg:flex`}>
          <SurfacePane messages={surfaceMessages} health={health} onAction={onAction} runtime={runtime} />
        </main>

        <section className="hidden w-[380px] shrink-0 flex-col border-l border-line lg:flex">
          <ChatPanel messages={messages} status={status} />
          <Composer
            onSend={send}
            busy={busy}
            notice={state.notice?.message ?? null}
            transportError={error?.message ?? null}
            onDismiss={() => {
              dispatch({ type: "dismiss-notice" });
              // `transportError` is the hook's own state, not a data part, so the
              // reducer cannot clear it.
              chat.clearError();
            }}
          />
        </section>

        <main className={`min-h-0 min-w-0 flex-1 flex-col lg:hidden ${pane === "chat" ? "flex" : "hidden"}`}>
          <ChatPanel messages={messages} status={status} />
        </main>
      </div>

      <div className="shrink-0 border-t border-line lg:hidden">
        <Composer
          onSend={send}
          busy={busy}
          notice={state.notice?.message ?? null}
          transportError={error?.message ?? null}
          onDismiss={() => {
            dispatch({ type: "dismiss-notice" });
            // `transportError` is the hook's own state, not a data part, so the
            // reducer cannot clear it.
            chat.clearError();
          }}
        />
      </div>
    </div>
  );
}
