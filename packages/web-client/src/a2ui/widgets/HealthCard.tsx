import { createComponentImplementation } from "@a2ui/react";
import { z } from "zod";
import { statusOf, toneText, type Tone } from "./logic";

const HealthCardSchema = z.object({
  status: z.enum(["ok", "degraded", "down", "unknown"]),
  version: z.union([z.string(), z.null()]).optional(),
  latencyMs: z.union([z.number(), z.null()]).optional(),
  httpStatus: z.union([z.number(), z.null()]).optional(),
  message: z.string(),
  checkedPath: z.string().optional(),
  docsUrl: z.union([z.string(), z.null()]).optional(),
});

const HealthCardApi = {
  name: "HealthCard",
  schema: HealthCardSchema,
};

function healthTone(status: "ok" | "degraded" | "down" | "unknown"): Tone {
  switch (status) {
    case "ok":
      return "ok";
    case "degraded":
      return "warn";
    case "down":
      return "danger";
    case "unknown":
      return "neutral";
  }
}

export type HealthCardProps = z.infer<typeof HealthCardSchema>;

/**
 * The card is presentational and exported separately: the shell draws the
 * `data-health` part with it directly, and the catalog uses the same body when
 * the model authors a HealthCard component.
 */
export function HealthCardBody(props: HealthCardProps) {
  const tone = healthTone(props.status);
  const status = statusOf(props.status);
  const label = props.status === "ok" ? "OK" : status.label;
  return (
    <section className="rounded-panel border border-line bg-panel px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={`inline-flex items-center gap-2 text-sm font-semibold ${toneText(tone)}`}>
          <span aria-hidden="true" className="size-2 rounded-full bg-current" />
          {label}
        </span>
        <span className="text-xs text-muted">Target API</span>
      </div>
      <p className="mt-1 text-sm text-ink">{props.message}</p>
      <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 font-mono text-xs text-muted">
        {props.version !== undefined && props.version !== null && (
          <div className="flex gap-1">
            <dt>version</dt>
            <dd className="text-ink">{props.version}</dd>
          </div>
        )}
        {props.latencyMs !== undefined && props.latencyMs !== null && (
          <div className="flex gap-1">
            <dt>latency</dt>
            <dd className="text-ink">{props.latencyMs} ms</dd>
          </div>
        )}
        {props.httpStatus !== undefined && props.httpStatus !== null && (
          <div className="flex gap-1">
            <dt>http</dt>
            <dd className="text-ink">{props.httpStatus}</dd>
          </div>
        )}
        {props.checkedPath !== undefined && (
          <div className="flex min-w-0 gap-1">
            <dt>path</dt>
            <dd className="truncate text-ink">{props.checkedPath}</dd>
          </div>
        )}
      </dl>
      {props.docsUrl !== undefined && props.docsUrl !== null && (
        <a
          href={props.docsUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-2 inline-block text-xs text-accent underline underline-offset-2"
        >
          API documentation
        </a>
      )}
    </section>
  );
}

export const HealthCard = createComponentImplementation(HealthCardApi, ({ props }) => (
  <HealthCardBody {...props} />
));
