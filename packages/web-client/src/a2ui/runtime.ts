"use client";

import { createContext, useContext } from "react";
import type { ExecuteOutcome } from "../lib/api";

/**
 * What a widget needs from the app that is not in the A2UI payload: the session
 * a proposal belongs to, and the execute route.
 *
 * The catalog cannot import the page (it is rendered inside `A2uiSurface`), so
 * the app supplies this through React context. A widget rendered outside the
 * provider gets `null` and disables its write path rather than crashing.
 */
export interface WidgetRuntime {
  sessionId: string;
  execute: (proposalId: string, values?: Record<string, unknown>) => Promise<ExecuteOutcome>;
}

export const WidgetRuntimeContext = createContext<WidgetRuntime | null>(null);

export function useWidgetRuntime(): WidgetRuntime | null {
  return useContext(WidgetRuntimeContext);
}
