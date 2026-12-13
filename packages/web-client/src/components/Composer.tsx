"use client";

import { useId, useState, type FormEvent, type KeyboardEvent } from "react";

interface ComposerProps {
  onSend: (text: string) => void;
  busy: boolean;
  notice: string | null;
  transportError: string | null;
  /**
   * Dismisses whatever the banner is currently showing.
   *
   * The banner has two sources — a `data-notice` part and the hook's own transport
   * error — and a single "Dismiss the notice" action only clears the first, which
   * would leave the button inert exactly on a transport failure.
   */
  onDismiss: () => void;
}

export function Composer({ onSend, busy, notice, transportError, onDismiss }: ComposerProps) {
  const [text, setText] = useState("");
  // Two composers exist at once (desktop rail and small-screen bar); a constant
  // id would duplicate in the DOM and break label targeting.
  const inputId = useId();

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = text.trim();
    if (trimmed === "" || busy) return;
    onSend(trimmed);
    setText("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const banner = notice ?? transportError;

  return (
    <div className="shrink-0 border-t border-line bg-canvas px-3 py-3">
      {banner !== null && (
        <div role="alert" className="mb-2 flex items-start justify-between gap-3 rounded-control border border-danger/40 px-3 py-2">
          <p className="text-xs leading-relaxed text-danger">{banner}</p>
          <button
            type="button"
            onClick={onDismiss}
            className="shrink-0 rounded-control px-1.5 text-xs text-muted hover:text-ink"
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </div>
      )}
      <form onSubmit={submit} className="flex items-end gap-2">
        <label htmlFor={inputId} className="sr-only">
          Message
        </label>
        <textarea
          id={inputId}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
          rows={2}
          placeholder="Ask about the API…"
          className="min-h-[2.75rem] w-full resize-none rounded-control border border-line bg-panel px-3 py-2 text-sm text-ink placeholder:text-muted"
        />
        <button
          type="submit"
          disabled={busy || text.trim() === ""}
          className="shrink-0 rounded-control bg-accent px-3 py-2 text-sm font-semibold text-accent-ink disabled:cursor-not-allowed disabled:opacity-60"
        >
          {busy ? "Wait" : "Send"}
        </button>
      </form>
      <p className="mt-1 text-[0.65rem] text-muted">Enter sends, Shift+Enter adds a line.</p>
    </div>
  );
}
