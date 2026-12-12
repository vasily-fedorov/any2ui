import type { DatasetEntry, SessionState } from "@a2ui/shared-protocol";
import { sha256Hex } from "@a2ui/shared-protocol/openapi";
import { stableStringify } from "../prompt/serialize";
import type { ResultDigest } from "./types";

/** How many rows the model may see; the rest stay behind the ref. */
export const DIGEST_SAMPLE_SIZE = 5;

/** Hex characters kept from the params hash. 32 bits: collision-safe per session. */
const SHORT_HASH_LENGTH = 8;

export interface PutResultInput {
  operationId: string;
  data: unknown;
  params?: unknown;
  etag?: string;
}

export interface PutEntityInput {
  type: string;
  id: string;
  data: unknown;
}

export interface PutOutcome {
  key: string;
  digest: ResultDigest;
}

function shortHash(value: unknown): string {
  return sha256Hex(stableStringify(value)).slice(0, SHORT_HASH_LENGTH);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Union of row keys, deduplicated and sorted so the digest is deterministic. */
function collectFields(rows: readonly unknown[]): string[] {
  const fields = new Set<string>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    for (const key of Object.keys(row)) fields.add(key);
  }
  return [...fields].sort();
}

function rowsOf(data: unknown): unknown[] {
  return Array.isArray(data) ? data : [data];
}

function digestFor(key: string, operationId: string, data: unknown): ResultDigest {
  const rows = rowsOf(data);
  return {
    ref: key,
    operationId,
    count: rows.length,
    fields: collectFields(rows),
    sample: rows.slice(0, DIGEST_SAMPLE_SIZE),
    truncated: rows.length > DIGEST_SAMPLE_SIZE,
  };
}

function store(session: SessionState, key: string, operationId: string, data: unknown, etag?: string): PutOutcome {
  const rows = Array.isArray(data) ? [...data] : undefined;
  const entry: DatasetEntry = {
    key,
    operationId,
    fetchedAt: new Date().toISOString(),
    data,
    ...(rows === undefined ? {} : { rows }),
    ...(etag === undefined ? {} : { etag }),
  };
  session.datasets.set(key, entry);
  return { key, digest: digestFor(key, operationId, data) };
}

/**
 * Stores a read result and returns its key plus the compact digest the model
 * gets. The digest is derived from the payload at write time, so a 500-row
 * response never travels to the prompt: only counts, fields and five samples.
 *
 * The key includes a hash of the call params so two different queries of the
 * same operation keep separate datasets and cannot silently overwrite each other.
 */
export function putResult(session: SessionState, input: PutResultInput): PutOutcome {
  const key = `result:${input.operationId}:${shortHash(input.params ?? {})}`;
  return store(session, key, input.operationId, input.data, input.etag);
}

/**
 * Stores one entity under a stable, addressable key so a later turn can refer to
 * it by type and id without re-fetching. `operationId` in the entry names the
 * collection (`entity:<type>`) so provenance survives; `id` is part of the key.
 */
export function putEntity(session: SessionState, input: PutEntityInput): PutOutcome {
  const key = `entity:${input.type}:${input.id}`;
  return store(session, key, `entity:${input.type}`, input.data);
}

/** The dataset behind a ref, or `undefined` when the session never stored it. */
export function resolveRef(session: SessionState, key: string): DatasetEntry | undefined {
  return session.datasets.get(key);
}
