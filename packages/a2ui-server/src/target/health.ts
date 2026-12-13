import type { TargetConfig } from "../config";
import type { AbortSignalApi, FetchLike } from "../runtime";
import { runtimeAbortSignal } from "../runtime";
import type { DataHealthPart } from "@a2ui/shared-protocol";

/**
 * Target health as the client shows it (design §4.2, `HealthCard`).
 *
 * A target without a `health.path` is a supported mode, not an error: the
 * snapshot says `unknown` and states that only the base URL was probed, rather
 * than inventing `ok`. Latency and HTTP status stay `null` when nothing was
 * measured, so the client never renders a fabricated number.
 */
export interface HealthSnapshot {
  status: DataHealthPart["data"]["status"];
  version: string | null;
  latencyMs: number | null;
  httpStatus: number | null;
  message: string;
}

export const HEALTH_NOT_DECLARED =
  "The specification declares no health endpoint; only the base URL was probed.";

/** A `health` body worth reporting, when the target sent one. */
function versionFrom(json: unknown): string | null {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  for (const key of ["version", "build", "tag"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** The health probe's deadline; a hung target must not hang the route. */
export const HEALTH_TIMEOUT_MS = 5_000;

/**
 * Probes the target's health path, or the base URL when none is declared.
 *
 * A 5xx is `down`; any 2xx is `ok`; a 4xx on one path is `degraded` — the server
 * answered but not the way the config expected — and a transport failure or a
 * timeout is `down`. Nothing here throws: health must never fail the request
 * that asked.
 */
export async function checkHealth(
  cfg: Pick<TargetConfig, "baseUrl" | "healthPath">,
  fetchImpl: FetchLike,
  signalFactory: AbortSignalApi = runtimeAbortSignal,
): Promise<HealthSnapshot> {
  const declared = cfg.healthPath !== undefined;
  const url = declared
    ? `${cfg.baseUrl.replace(/\/+$/, "")}${cfg.healthPath?.startsWith("/") === true ? "" : "/"}${cfg.healthPath ?? ""}`
    : cfg.baseUrl.replace(/\/+$/, "");
  const startedAt = Date.now();

  let status = 0;
  let json: unknown = undefined;
  try {
    const init = { method: "GET", signal: signalFactory.timeout(HEALTH_TIMEOUT_MS) };
    const response = await fetchImpl(url, init);
    status = response.status;
    const text = await response.text();
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
  } catch (error) {
    return {
      status: "down",
      version: null,
      latencyMs: Date.now() - startedAt,
      httpStatus: null,
      message: `Target unreachable: ${(error as Error).message}`,
    };
  }

  const latencyMs = Date.now() - startedAt;
  const version = versionFrom(json);
  if (!declared) {
    // Any HTTP answer proves the server is up but says nothing about the API, so
    // the status stays `unknown`, not `ok`: only a declared health path may claim
    // health. A transport failure was already classified `down` above.
    return {
      status: "unknown",
      version,
      latencyMs,
      httpStatus: status,
      message: HEALTH_NOT_DECLARED,
    };
  }
  if (status >= 200 && status < 300) {
    return { status: "ok", version, latencyMs, httpStatus: status, message: `Health endpoint answered ${status}.` };
  }
  if (status >= 500) {
    return {
      status: "down",
      version,
      latencyMs,
      httpStatus: status,
      message: `Health endpoint answered ${status}.`,
    };
  }
  return {
    status: "degraded",
    version,
    latencyMs,
    httpStatus: status,
    message: `Health endpoint answered ${status}.`,
  };
}

/** The stream part carrying a snapshot. */
export function healthPart(snapshot: HealthSnapshot): DataHealthPart {
  return { type: "data-health", id: "health", data: snapshot };
}
