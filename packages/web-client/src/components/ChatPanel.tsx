"use client";

import type { ServerUIMessage } from "../lib/stream-types";
import { useEffect, useRef } from "react";

interface ChatPanelProps {
  messages: readonly ServerUIMessage[];
  status: "submitted" | "streaming" | "ready" | "error";
}

function textOf(message: ServerUIMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function ChatPanel({ messages, status }: ChatPanelProps) {
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = scroller.current;
    if (element === null) return;
    element.scrollTop = element.scrollHeight;
  }, [messages]);

  const streaming = status === "submitted" || status === "streaming";

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-line px-4 py-3">
        <h2 className="text-sm font-semibold tracking-tight text-ink">Conversation</h2>
      </header>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <p className="text-sm text-muted">
            Ask about the target API. A table, record, form or confirmation appears on the surface.
          </p>
        ) : (
          <ol className="space-y-4">
            {messages.map((message) => {
              const text = textOf(message);
              if (text === "") return null;
              return (
                <li
                  key={message.id}
                  className={
                    message.role === "user"
                      ? "ml-auto max-w-[85%] rounded-panel bg-raised px-3 py-2 text-sm text-ink"
                      : "max-w-[92%] whitespace-pre-wrap text-sm leading-relaxed text-ink"
                  }
                >
                  {text}
                </li>
              );
            })}
          </ol>
        )}
        {streaming && (
          <p className="mt-3 text-xs text-muted" role="status">
            {status === "submitted" ? "Sending…" : "Streaming…"}
          </p>
        )}
      </div>
    </section>
  );
}
