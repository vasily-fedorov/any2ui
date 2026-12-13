const STORAGE_KEY = "a2ui.sessionId";

/**
 * The browser's A2UI session id.
 *
 * It lives in `localStorage` because the server's session store is keyed by it
 * and a reload should find the same datasets; it is created lazily so every
 * browser tab that has never talked to the server starts a fresh session.
 */
export function getOrCreateSessionId(): string {
  const existing = window.localStorage.getItem(STORAGE_KEY);
  if (existing !== null && existing !== "") return existing;
  const created = crypto.randomUUID();
  window.localStorage.setItem(STORAGE_KEY, created);
  return created;
}
