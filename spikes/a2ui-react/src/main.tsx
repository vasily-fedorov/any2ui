import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { A2uiSurface, MarkdownContext } from "@a2ui/react";
import { MessageProcessor, type ActionPayload, type SurfaceModel } from "@a2ui/web_core";
import { injectBasicCatalogStyles } from "@a2ui/web_core/catalogs/basic/v1";
import type { ReactCatalogComponent } from "@a2ui/react";
import { spikeCatalog } from "./catalog";
import { spikeMessages } from "./messages";
import "./styles.css";

type SpikeSurface = SurfaceModel<ReactCatalogComponent>;

/**
 * Escape and wrap in a <span>: enough markdown for the spike, and it avoids
 * @a2ui/markdown-it. A `MarkdownRenderer` returns `Promise<string>` of HTML and
 * is responsible for sanitizing it.
 */
const plainMarkdown = async (text: string): Promise<string> =>
  `<span>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</span>`;

injectBasicCatalogStyles();

function App() {
  // One processor for the app's lifetime; it owns the surfaces.
  const [processor] = useState(
    () =>
      new MessageProcessor<ReactCatalogComponent>([spikeCatalog], (action) => {
        // The single global action handler: every surface's event actions land here.
        handleAction(action);
      }),
  );

  const [surfaces, setSurfaces] = useState<SpikeSurface[]>([]);
  const [log, setLog] = useState<string[]>([]);

  function handleAction(action: ActionPayload): void {
    // `action.name` is the event name from the payload; sourceComponentId is
    // the component that emitted it; context holds resolved values.
    const line = `action "${action.name}" from ${action.sourceComponentId}: ${JSON.stringify(action.context)}`;
    const entry = `[${action.timestamp}] ${line}`;
    console.log("[spike] ActionPayload", action);
    setLog((previous) => [entry, ...previous].slice(0, 8));
    (window as unknown as { __spikeActions?: ActionPayload[] }).__spikeActions ??= [];
    (window as unknown as { __spikeActions?: ActionPayload[] }).__spikeActions?.push(action);
  }

  useEffect(() => {
    // Messages are processed exactly once, in the same effect that subscribes,
    // so surfaces created by them arrive through onSurfaceCreated.
    const sync = (): void => setSurfaces(Array.from(processor.model.surfacesMap.values()));
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    processor.processMessages(spikeMessages);
    sync();
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
    };
  }, [processor]);

  const header = useMemo(
    () => (
      <header className="spike-header">
        <h1>A2UI React spike</h1>
        <p>
          Catalog <code>{spikeCatalog.id}</code> · {spikeCatalog.components.size} components
        </p>
      </header>
    ),
    [],
  );

  return (
    <main className="spike-layout">
      {header}
      <section className="spike-surface">
        <MarkdownContext.Provider value={plainMarkdown}>
          {surfaces.map((surface) => (
            <A2uiSurface key={surface.id} surface={surface} />
          ))}
        </MarkdownContext.Provider>
        {surfaces.length === 0 && <p className="spike-empty">No surface yet.</p>}
      </section>
      <aside className="spike-log">
        <h2>Actions</h2>
        {log.length === 0 ? <p>Click the button.</p> : <ul>{log.map((line) => <li key={line}>{line}</li>)}</ul>}
      </aside>
    </main>
  );
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("index.html is missing <div id=\"root\">");
}
createRoot(container).render(<App />);
