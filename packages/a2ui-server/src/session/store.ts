import { createSession } from "@a2ui/shared-protocol";
import type { SessionState } from "@a2ui/shared-protocol";

/** Two hours: long enough for a working session, short enough to bound memory. */
export const DEFAULT_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

export interface SessionStore {
  get(id: string): SessionState | undefined;
  getOrCreate(id: string, targetId: string): SessionState;
  delete(id: string): boolean;
  sweep(): string[];
  size(): number;
}

interface Entry {
  session: SessionState;
  createdAt: number;
}

/**
 * In-memory session store with a TTL.
 *
 * Expiry runs from creation, not from the last access: a session that keeps
 * being touched would otherwise pin its datasets forever, and a fixed lifetime
 * is both easier to reason about and cheap to test. An expired session is
 * invisible to `get` immediately; `sweep` is what frees the memory.
 *
 * Time comes from the injected `now` so tests never sleep. Note that
 * `createSession` stamps its own `id`/`health.checkedAt` from the real clock —
 * those are payload fields, not expiry state, and the map key is the caller's id.
 */
export function createSessionStore(
  ttlMs: number = DEFAULT_SESSION_TTL_MS,
  now: () => number = () => Date.now(),
): SessionStore {
  const entries = new Map<string, Entry>();

  function isExpired(entry: Entry, at: number): boolean {
    return at - entry.createdAt >= ttlMs;
  }

  function getOrCreate(id: string, targetId: string): SessionState {
    const at = now();
    const existing = entries.get(id);
    if (existing !== undefined && !isExpired(existing, at)) return existing.session;
    const session = createSession(targetId);
    session.id = id;
    entries.set(id, { session, createdAt: at });
    return session;
  }

  return {
    get(id: string): SessionState | undefined {
      const entry = entries.get(id);
      if (entry === undefined || isExpired(entry, now())) return undefined;
      return entry.session;
    },

    getOrCreate,

    delete(id: string): boolean {
      return entries.delete(id);
    },

    sweep(): string[] {
      const at = now();
      const removed: string[] = [];
      for (const [id, entry] of entries) {
        if (isExpired(entry, at)) {
          entries.delete(id);
          removed.push(id);
        }
      }
      return removed;
    },

    size(): number {
      return entries.size;
    },
  };
}
