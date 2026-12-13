import { createComponentImplementation } from "@a2ui/react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { z } from "zod";
import { displayValue, partitionFieldErrors, type FieldError } from "./logic";
import { useWidgetRuntime } from "../runtime";

const FormFieldSchema = z.object({
  name: z.string(),
  label: z.string(),
  type: z.enum(["text", "number", "date", "select", "textarea", "checkbox"]),
  required: z.boolean().optional(),
  options: z
    .array(
      z.object({
        value: z.unknown(),
        label: z.string(),
      }),
    )
    .optional(),
  default: z.unknown().optional(),
  help: z.string().optional(),
});

const ReadonlyFieldSchema = z
  .object({
    name: z.string(),
    label: z.string().optional(),
    value: z.unknown().optional(),
  })
  .passthrough();

const FormCardApi = {
  name: "FormCard",
  schema: z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    fields: z.array(FormFieldSchema),
    readonlyFields: z.array(ReadonlyFieldSchema).optional(),
    submitLabel: z.string().optional(),
    submitAction: z.object({
      event: z.string(),
      proposalId: z.string(),
    }),
  }),
};

type Field = z.infer<typeof FormFieldSchema>;
type Values = Record<string, string | boolean>;

function initialValues(fields: readonly Field[]): Values {
  const values: Values = {};
  for (const field of fields) {
    values[field.name] =
      field.type === "checkbox"
        ? field.default === true
        : field.default === undefined || field.default === null
          ? ""
          : String(field.default);
  }
  return values;
}

function valuesSignature(fields: readonly Field[], proposalId: string): string {
  return JSON.stringify({
    proposalId,
    fields: fields.map((field) => [field.name, field.default === undefined ? null : field.default]),
  });
}

function isMissing(field: Field, value: string | boolean | undefined): boolean {
  if (field.required !== true) return false;
  if (field.type === "checkbox") return value !== true;
  return value === undefined || String(value).trim() === "";
}

/**
 * The form state is local because the human is typing into it, but it belongs
 * to one proposal: a new proposal id or a new field default resets the values,
 * while an unrelated surface update leaves the draft alone. A 422 never resets
 * anything, so the human can fix exactly the fields the server named.
 */
export const FormCard = createComponentImplementation(FormCardApi, ({ props }) => {
  const runtime = useWidgetRuntime();
  const uid = useId();
  const [values, setValues] = useState<Values>(() => initialValues(props.fields));
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});
  const [serverErrors, setServerErrors] = useState<FieldError[]>([]);
  const [banner, setBanner] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [success, setSuccess] = useState(false);

  const signature = valuesSignature(props.fields, props.submitAction.proposalId);
  useEffect(() => {
    setValues(initialValues(props.fields));
    setLocalErrors({});
    setServerErrors([]);
    setBanner(null);
    setSuccess(false);
    // The signature is the field-state identity; `props.fields` is read above it
    // so a re-render with equal defaults does not wipe an in-progress draft.
  }, [signature]);

  const partitioned = partitionFieldErrors(props.fields, serverErrors);

  const setValue = (name: string, value: string | boolean) => {
    setValues((current) => ({ ...current, [name]: value }));
    setLocalErrors((current) => {
      if (current[name] === undefined) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBanner(null);
    setSuccess(false);
    const missing: Record<string, string> = {};
    for (const field of props.fields) {
      if (isMissing(field, values[field.name])) missing[field.name] = "This field is required.";
    }
    setLocalErrors(missing);
    if (Object.keys(missing).length > 0) return;
    if (runtime === null) {
      setBanner("This form is not connected to a session.");
      return;
    }

    const payload: Record<string, unknown> = {};
    for (const field of props.fields) {
      const raw = values[field.name];
      if (field.type === "checkbox") {
        payload[field.name] = raw === true;
        continue;
      }
      if (raw === undefined || raw === "") continue;
      if (field.type === "number") {
        const parsed = Number(raw);
        payload[field.name] = Number.isFinite(parsed) ? parsed : raw;
      } else if (field.type === "select") {
        const option = field.options?.find((entry) => String(entry.value) === String(raw));
        payload[field.name] = option === undefined ? raw : option.value;
      } else {
        payload[field.name] = raw;
      }
    }

    setPending(true);
    try {
      const outcome = await runtime.execute(props.submitAction.proposalId, payload);
      if (outcome.ok) {
        setServerErrors([]);
        setSuccess(true);
      } else if (outcome.fieldErrors !== undefined && outcome.fieldErrors.length > 0) {
        setServerErrors(outcome.fieldErrors);
        setBanner(null);
      } else {
        setServerErrors([]);
        setBanner(outcome.error);
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} className="rounded-panel border border-line bg-panel p-5">
      {props.title !== undefined && <h2 className="text-lg font-semibold tracking-tight text-ink">{props.title}</h2>}
      {props.description !== undefined && <p className="mt-1 text-sm text-muted">{props.description}</p>}

      {(props.readonlyFields ?? []).length > 0 && (
        <div className="mt-4 rounded-control bg-raised px-3 py-2">
          {(props.readonlyFields ?? []).map((field) => (
            <div key={field.name} className="flex items-baseline justify-between gap-4 py-1">
              <span className="text-xs uppercase tracking-wide text-muted">{field.label ?? field.name}</span>
              <span className="text-sm text-ink">{displayValue(field["value"])}</span>
            </div>
          ))}
        </div>
      )}

      <div className="mt-4 space-y-4">
        {props.fields.map((field) => {
          const inputId = `${uid}-${field.name}`;
          const helpId = `${inputId}-help`;
          const errorId = `${inputId}-error`;
          const error = localErrors[field.name] ?? partitioned.byField[field.name];
          const describedBy =
            error !== undefined ? errorId : field.help !== undefined ? helpId : undefined;
          const controlClass =
            "mt-1 w-full rounded-control border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-muted disabled:cursor-not-allowed disabled:opacity-60";
          return (
            <div key={field.name}>
              <label htmlFor={inputId} className="block text-sm font-medium text-ink">
                {field.label}
                {field.required === true && <span className="ml-1 text-danger">*</span>}
              </label>

              {field.type === "textarea" ? (
                <textarea
                  id={inputId}
                  value={String(values[field.name] ?? "")}
                  onChange={(event) => setValue(field.name, event.target.value)}
                  aria-invalid={error !== undefined}
                  aria-describedby={describedBy}
                  rows={3}
                  className={controlClass}
                />
              ) : field.type === "select" ? (
                <select
                  id={inputId}
                  value={String(values[field.name] ?? "")}
                  onChange={(event) => setValue(field.name, event.target.value)}
                  aria-invalid={error !== undefined}
                  aria-describedby={describedBy}
                  className={controlClass}
                >
                  <option value="">Select…</option>
                  {(field.options ?? []).map((option, index) => (
                    <option key={`${String(option.value)}:${index}`} value={String(option.value)}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : field.type === "checkbox" ? (
                <input
                  id={inputId}
                  type="checkbox"
                  checked={values[field.name] === true}
                  onChange={(event) => setValue(field.name, event.target.checked)}
                  aria-invalid={error !== undefined}
                  aria-describedby={describedBy}
                  className="mt-2 size-4 rounded border-line text-accent"
                />
              ) : (
                <input
                  id={inputId}
                  type={field.type === "number" ? "number" : field.type === "date" ? "date" : "text"}
                  value={String(values[field.name] ?? "")}
                  onChange={(event) => setValue(field.name, event.target.value)}
                  aria-invalid={error !== undefined}
                  aria-describedby={describedBy}
                  className={controlClass}
                />
              )}

              {field.help !== undefined && (
                <p id={helpId} className="mt-1 text-xs text-muted">
                  {field.help}
                </p>
              )}
              {error !== undefined && (
                <p id={errorId} className="mt-1 text-xs text-danger">
                  {error}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {partitioned.unknown.length > 0 && (
        <ul className="mt-4 space-y-1 rounded-control border border-danger/40 bg-panel px-3 py-2 text-xs text-danger">
          {partitioned.unknown.map((entry, index) => (
            <li key={`${entry.field}:${index}`}>
              {entry.field === "" ? entry.message : `${entry.field}: ${entry.message}`}
            </li>
          ))}
        </ul>
      )}

      {banner !== null && (
        <p role="alert" className="mt-4 rounded-control border border-danger/40 px-3 py-2 text-xs text-danger">
          {banner}
        </p>
      )}
      {success && (
        <p role="status" className="mt-4 text-xs text-ok">
          Saved.
        </p>
      )}

      <div className="mt-5 flex items-center gap-3">
        <button
          type="submit"
          disabled={pending || runtime === null}
          className="rounded-control bg-accent px-4 py-2 text-sm font-semibold text-accent-ink disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pending ? "Saving…" : (props.submitLabel ?? "Submit")}
        </button>
      </div>
    </form>
  );
});
