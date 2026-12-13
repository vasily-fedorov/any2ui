import { createComponentImplementation } from "@a2ui/react";
import { useState } from "react";
import { z } from "zod";
import { displayValue } from "./logic";
import { useWidgetRuntime } from "../runtime";

const DiffEntrySchema = z.object({
  field: z.string(),
  from: z.unknown().optional(),
  to: z.unknown(),
  sensitive: z.boolean().optional(),
});

const ConfirmCardApi = {
  name: "ConfirmCard",
  schema: z.object({
    proposalId: z.string(),
    title: z.string(),
    summary: z.string().optional(),
    operation: z.string().optional(),
    method: z.string().optional(),
    path: z.string().optional(),
    diff: z.array(DiffEntrySchema).optional(),
    destructive: z.boolean().optional(),
    confirmAction: z.object({
      event: z.string(),
      proposalId: z.string(),
    }),
    cancelLabel: z.string().optional(),
  }),
};

function shown(entry: z.infer<typeof DiffEntrySchema>, side: "from" | "to"): string {
  if (entry.sensitive === true) return "•••";
  return displayValue(side === "from" ? entry.from : entry.to);
}

export const ConfirmCard = createComponentImplementation(ConfirmCardApi, ({ props }) => {
  const runtime = useWidgetRuntime();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    if (runtime === null) {
      setError("This confirmation is not connected to a session.");
      return;
    }
    setPending(true);
    setError(null);
    try {
      // No `values`: the body was frozen when the proposal was composed, so the
      // confirmation runs exactly what the diff shows.
      const outcome = await runtime.execute(props.confirmAction.proposalId);
      setResult(outcome.ok ? "Completed." : null);
      setError(outcome.ok ? null : outcome.error);
    } finally {
      setPending(false);
    }
  };

  const danger = props.destructive === true;
  return (
    <section className="rounded-panel border border-line bg-panel p-5">
      <header>
        <h2 className="text-lg font-semibold tracking-tight text-ink">{props.title}</h2>
        {props.summary !== undefined && <p className="mt-1 text-sm text-muted">{props.summary}</p>}
      </header>

      {(props.operation !== undefined || props.method !== undefined || props.path !== undefined) && (
        <p className="mt-3 font-mono text-xs text-muted">
          {[props.method, props.operation, props.path].filter((part) => part !== undefined).join(" · ")}
        </p>
      )}

      {(props.diff ?? []).length > 0 && (
        <table className="mt-4 w-full border-collapse text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wide text-muted">
              <th scope="col" className="border-b border-line py-2 pr-3 font-semibold">
                Field
              </th>
              <th scope="col" className="border-b border-line py-2 pr-3 font-semibold">
                Before
              </th>
              <th scope="col" className="border-b border-line py-2 font-semibold">
                After
              </th>
            </tr>
          </thead>
          <tbody>
            {(props.diff ?? []).map((entry, index) => (
              <tr key={`${entry.field}:${index}`} className="border-b border-line/70 last:border-b-0">
                <th scope="row" className="py-2 pr-3 text-left font-normal text-muted">
                  {entry.field}
                </th>
                <td className="py-2 pr-3 text-muted">{shown(entry, "from")}</td>
                <td className={`py-2 font-medium ${danger ? "text-danger" : "text-ink"}`}>{shown(entry, "to")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {error !== null && (
        <p role="alert" className="mt-4 rounded-control border border-danger/40 px-3 py-2 text-xs text-danger">
          {error}
        </p>
      )}
      {result !== null && (
        <p role="status" className="mt-4 text-xs text-ok">
          {result}
        </p>
      )}

      <div className="mt-5 flex items-center gap-3">
        <button
          type="button"
          onClick={() => void confirm()}
          disabled={pending || runtime === null}
          className={`rounded-control px-4 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-60 ${
            danger ? "bg-danger text-danger-ink" : "bg-accent text-accent-ink"
          }`}
        >
          {pending ? "Running…" : "Confirm"}
        </button>
        <button
          type="button"
          onClick={() => {
            setResult("Nothing changed.");
            setError(null);
          }}
          className="rounded-control border border-line px-4 py-2 text-sm text-ink hover:bg-raised"
        >
          {props.cancelLabel ?? "Cancel"}
        </button>
      </div>
    </section>
  );
});
