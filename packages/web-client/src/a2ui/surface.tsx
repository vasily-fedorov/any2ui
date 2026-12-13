"use client";

import { A2uiSurface, MarkdownContext, type ReactCatalogComponent } from "@a2ui/react";
import {
  MessageProcessor,
  type ActionPayload,
  type ProcessableMessage,
  type SurfaceModel,
} from "@a2ui/web_core";
import { injectBasicCatalogStyles } from "@a2ui/web_core/catalogs/basic/v1";
import { useEffect, useRef, useState } from "react";
import { appCatalog } from "./catalog";
import { markdownRenderer } from "./markdown";
import { WidgetRuntimeContext, type WidgetRuntime } from "./runtime";

interface SurfaceViewProps {
  messages: readonly ProcessableMessage[];
  onAction: (action: ActionPayload) => void;
  runtime: WidgetRuntime | null;
}

/**
 * Mounts the A2UI surface for one message list.
 *
 * The processor is stateful and must outlive renders, so it lives in a lazy
 * `useState`. `processMessages` is not idempotent — replaying `createSurface`
 * throws `A2uiIntegrityError: Surface main already exists` — so only messages
 * this processor has not seen are applied, and a list that is not an extension
 * of the previous one (a different conversation) starts a fresh processor whose
 * subscriptions and surfaces are rebuilt. Older subscriptions are unsubscribed
 * by the effect cleanup when the processor changes.
 */
export function SurfaceView({ messages, onAction, runtime }: SurfaceViewProps) {
  const [processor, setProcessor] = useState(
    () => new MessageProcessor<ReactCatalogComponent>([appCatalog], onAction),
  );
  const [surfaces, setSurfaces] = useState<SurfaceModel<ReactCatalogComponent>[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const applied = useRef<readonly ProcessableMessage[]>([]);

  useEffect(() => {
    injectBasicCatalogStyles();
    const sync = () => setSurfaces(Array.from(processor.model.surfacesMap.values()));
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    sync();
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
    };
  }, [processor]);

  useEffect(() => {
    const seen = applied.current;
    const isExtension =
      messages.length >= seen.length && seen.every((message, index) => message === messages[index]);
    if (!isExtension) {
      applied.current = [];
      // The old processor owns surfaces that would collide with the replayed
      // `createSurface`; dropping it hands the whole list to a fresh one.
      processor.dispose();
      setProcessor(new MessageProcessor<ReactCatalogComponent>([appCatalog], onAction));
      return;
    }
    const pending = messages.slice(seen.length);
    if (pending.length === 0) return;
    try {
      processor.processMessages(pending);
      applied.current = messages;
      setFailure(null);
    } catch (error) {
      // A rejected message must not take the whole workspace down: the chat
      // stays usable and the reason stays visible.
      applied.current = [];
      setFailure(error instanceof Error ? error.message : String(error));
    }
  }, [processor, messages, onAction]);

  return (
    <WidgetRuntimeContext.Provider value={runtime}>
      {failure !== null && (
        <div role="alert" className="rounded-panel border border-danger/40 bg-panel px-4 py-3 text-sm text-danger">
          The surface could not be rendered: {failure}
        </div>
      )}
      <MarkdownContext.Provider value={markdownRenderer}>
        {surfaces.map((surface) => (
          <A2uiSurface key={surface.id} surface={surface} />
        ))}
      </MarkdownContext.Provider>
    </WidgetRuntimeContext.Provider>
  );
}
