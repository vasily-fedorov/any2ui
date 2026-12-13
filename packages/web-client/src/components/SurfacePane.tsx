"use client";

import type { ActionPayload, ProcessableMessage } from "@a2ui/web_core";
import { SurfaceView } from "../a2ui/surface";
import type { WidgetRuntime } from "../a2ui/runtime";
import { HealthCardBody } from "../a2ui/widgets/HealthCard";
import type { DataHealthPart } from "@a2ui/shared-protocol";

interface SurfacePaneProps {
  messages: readonly ProcessableMessage[];
  health: DataHealthPart["data"] | null;
  onAction: (action: ActionPayload) => void;
  runtime: WidgetRuntime | null;
}

export function SurfacePane({ messages, health, onAction, runtime }: SurfacePaneProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="shrink-0 border-b border-line px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold tracking-tight text-ink">Surface</h2>
          <span className="text-[0.7rem] uppercase tracking-[0.12em] text-muted">A2UI</span>
        </div>
        {health !== null && (
          <div className="mt-3">
            <HealthCardBody {...health} />
          </div>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <div className="rounded-panel border border-dashed border-line px-5 py-10 text-center">
            <p className="text-sm font-medium text-ink">Nothing on the surface yet.</p>
            <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-muted">
              Ask a question in the composer. The answer arrives as live components, not a screenshot.
            </p>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-[56rem] flex-col gap-4">
            <SurfaceView messages={messages} onAction={onAction} runtime={runtime} />
          </div>
        )}
      </div>
    </div>
  );
}
