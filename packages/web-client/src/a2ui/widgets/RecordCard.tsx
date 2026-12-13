import { createComponentImplementation } from "@a2ui/react";
import { CommonSchemas } from "@a2ui/web_core/v1_0";
import type { ReactNode } from "react";
import { z } from "zod";
import { displayValue, toneText, type Tone } from "./logic";

const FieldSchema = z.object({
  label: z.string(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  emphasis: z.enum(["normal", "warning", "danger"]).optional(),
});

const SectionFieldSchema = z.record(z.string(), z.unknown());

/**
 * `actions` mirrors the protocol's `ChildList`: a static list of component ids
 * or the dynamic-list template. The server validates every static id as a real
 * component, so `buildChild` is always the renderer for those.
 */
const ChildListSchema = z.union([
  z.array(z.string()),
  z.object({ componentId: z.string(), path: z.string() }),
]);

const RecordCardApi = {
  name: "RecordCard",
  schema: z.object({
    // `CommonSchemas.DynamicString` is the server's `DynamicString`: string,
    // data binding, or function call. A narrower union here would pass the
    // server's validator and then reject the message on the client, which kills
    // the whole surface rather than one prop.
    title: CommonSchemas.DynamicString,
    subtitle: CommonSchemas.DynamicString.optional(),
    fields: z.array(FieldSchema),
    sections: z
      .array(
        z.object({
          title: z.string(),
          fields: z.array(SectionFieldSchema),
        }),
      )
      .optional(),
    actions: ChildListSchema.optional(),
  }),
};

function emphasisTone(emphasis: "normal" | "warning" | "danger" | undefined): Tone {
  if (emphasis === "warning") return "warn";
  if (emphasis === "danger") return "danger";
  return "neutral";
}

interface ChildRef {
  id: string;
  basePath?: string;
}

type ActionEntry = string | ChildRef;

function Actions({ actions, buildChild }: { actions: readonly ActionEntry[]; buildChild: (id: string) => ReactNode }) {
  return (
    <div className="mt-4 flex flex-wrap items-center gap-2">
      {actions.map((entry, index) => {
        const id = typeof entry === "string" ? entry : entry.id;
        return <span key={`${id}:${index}`}>{buildChild(id)}</span>;
      })}
    </div>
  );
}

function textValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export const RecordCard = createComponentImplementation(RecordCardApi, ({ props, buildChild }) => (
  <article className="rounded-panel border border-line bg-panel p-5">
    <header className="border-b border-line pb-3">
      <h2 className="text-lg font-semibold tracking-tight text-ink">{textValue(props.title)}</h2>
      {textValue(props.subtitle) !== "" && <p className="mt-1 text-sm text-muted">{textValue(props.subtitle)}</p>}
    </header>

    <dl className="mt-3 divide-y divide-line/70">
      {props.fields.map((field) => {
        const tone = emphasisTone(field.emphasis);
        return (
          <div key={`${field.label}:${String(field.value)}`} className="flex items-baseline justify-between gap-6 py-2">
            <dt className="text-sm text-muted">{field.label}</dt>
            <dd className={`text-right text-sm ${tone === "neutral" ? "text-ink" : toneText(tone)}`}>
              {displayValue(field.value)}
            </dd>
          </div>
        );
      })}
    </dl>

    {(props.sections ?? []).map((section) => (
      <section key={section.title} className="mt-5">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{section.title}</h3>
        <dl className="mt-1 divide-y divide-line/70">
          {section.fields.map((field, index) => {
            const label = typeof field["label"] === "string" ? field["label"] : `Field ${index + 1}`;
            return (
              <div key={`${section.title}:${label}:${index}`} className="flex items-baseline justify-between gap-6 py-2">
                <dt className="text-sm text-muted">{label}</dt>
                <dd className="text-right text-sm text-ink">{displayValue(field["value"])}</dd>
              </div>
            );
          })}
        </dl>
      </section>
    ))}

    {props.actions !== undefined && <Actions actions={props.actions} buildChild={(id) => buildChild(id)} />}
  </article>
));
