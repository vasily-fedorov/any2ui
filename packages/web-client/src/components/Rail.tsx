"use client";

import type { GoalPill, ProcessStepState } from "@a2ui/shared-protocol";

interface RailProps {
  title: string | null;
  pills: readonly GoalPill[];
  steps: readonly ProcessStepState[];
  activeGoal: string | null;
  rules: readonly string[];
  goalsKnown: boolean;
  onSelectGoal: (goalId: string) => void;
}

function Check({ done }: { done: boolean }) {
  return done ? (
    <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 shrink-0 text-ok">
      <path d="M3 8.5 6.2 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ) : (
    <span aria-hidden="true" className="mt-1 size-3 shrink-0 rounded-full border border-line" />
  );
}

export function Rail({ title, pills, steps, activeGoal, rules, goalsKnown, onSelectGoal }: RailProps) {
  return (
    <div className="flex min-h-0 flex-col gap-5 overflow-y-auto px-4 py-4">
      <div>
        <p className="text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-muted">Target</p>
        <h1 className="mt-1 text-lg font-semibold leading-tight tracking-tight text-ink">
          {title ?? "Workspace"}
        </h1>
      </div>

      {!goalsKnown ? (
        <p className="text-xs leading-relaxed text-muted">
          Goals appear once a turn assigns one.
        </p>
      ) : (
        <>
          {pills.length > 0 && (
            <nav aria-label="Goals">
              <p className="text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-muted">Goals</p>
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {pills.map((pill) => {
                  const active = pill.id === activeGoal;
                  if (pill.kind === "group") {
                    return (
                      <li key={pill.id}>
                        <span className="inline-flex rounded-control border border-line px-2 py-1 text-xs text-muted">
                          {pill.label}
                        </span>
                      </li>
                    );
                  }
                  return (
                    <li key={pill.id}>
                      <button
                        type="button"
                        onClick={() => onSelectGoal(pill.id)}
                        aria-pressed={active}
                        className={`rounded-control px-2 py-1 text-xs ${
                          active
                            ? "bg-accent font-semibold text-accent-ink"
                            : "border border-line text-ink hover:bg-raised"
                        }`}
                      >
                        {pill.label}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </nav>
          )}

          {steps.length > 0 && (
            <section>
              <p className="text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-muted">Steps</p>
              <ol className="mt-2 space-y-2">
                {steps.map((step, index) => (
                  <li key={`${step.title}:${index}`} className="flex items-start gap-2">
                    <Check done={step.done} />
                    <span className={`text-xs leading-snug ${step.done ? "text-muted line-through" : "text-ink"}`}>
                      {step.title}
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {rules.length > 0 && (
            <details className="text-xs text-muted">
              <summary className="cursor-pointer select-none font-semibold uppercase tracking-[0.12em]">
                Rules
              </summary>
              <ul className="mt-2 list-disc space-y-1 pl-4">
                {rules.map((rule, index) => (
                  <li key={`${rule}:${index}`}>{rule}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  );
}
