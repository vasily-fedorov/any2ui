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
  /**
   * Indices of messages the processor rejected.
   *
   * One malformed part must cost one update, not the session. Skipping the
   * offending message by index lets every later turn apply — the reducer's list is
   * append-only, so an index stays valid — while retrying it in place would throw
   * on every render and leave the surface permanently blank.
   */
  const skipped = useRef<ReadonlySet<number>>(new Set());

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
      skipped.current = new Set();
      // The old processor owns surfaces that would collide with the replayed
      // `createSurface`; dropping it hands the whole list to a fresh one.
      processor.dispose();
      setProcessor(new MessageProcessor<ReactCatalogComponent>([appCatalog], onAction));
      return;
    }
    if (messages.length === seen.length) return;

    // Applied one message at a time: a message is the smallest unit the processor
    // can reject, and isolating it is what lets the rest of the list through.
    const nextSeen: ProcessableMessage[] = [...seen];
    const nextSkipped = new Set(skipped.current);
    let rejected: string | null = null;
    for (let index = seen.length; index < messages.length; index += 1) {
      const message = messages[index];
      if (message === undefined) continue;
      if (!nextSkipped.has(index)) {
        try {
          processor.processMessages([message]);
        } catch (error) {
          nextSkipped.add(index);
          rejected = error instanceof Error ? error.message : String(error);
        }
      }
      nextSeen.push(message);
    }
    applied.current = nextSeen;
    skipped.current = nextSkipped;
    // A rejected message must not take the workspace down: the chat stays usable,
    // the reason stays visible, and the next turn still applies.
    setFailure(rejected);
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
