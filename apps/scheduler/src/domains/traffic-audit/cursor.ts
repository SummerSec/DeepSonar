import { isUuid } from "../../project-scope.js";
import { InvalidTrafficFilterError } from "./burp-filter.js";
import type { TrafficSortDir } from "./contract.js";

export interface TrafficCursorKey {
  observedAtUs: string;
  seq: number;
  id: string;
}

export interface TrafficQueryCursor extends TrafficCursorKey {
  sortDir: TrafficSortDir;
}

const MAX_CURSOR_LENGTH = 512;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const UTC_MICROS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const PG_INT4_MAX = 2_147_483_647;
const EXPECTED_KEYS = new Set(["v", "d", "t", "s", "id"]);

function isValidUtcMicrosTimestamp(raw: string): boolean {
  if (!UTC_MICROS_RE.test(raw)) return false;
  const msIso = `${raw.slice(0, 23)}Z`;
  const parsed = Date.parse(msIso);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === msIso;
}

export function normalizeObservedAtUs(raw: unknown): string {
  const str = String(raw ?? "").trim();
  if (isValidUtcMicrosTimestamp(str)) return str;
  const parsed = new Date(str);
  if (!Number.isFinite(parsed.getTime())) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid observed_at timestamp for cursor");
  }
  return parsed.toISOString().replace(/\.(\d{3})Z$/, ".$1000Z");
}

export function extractRowCursorKey(row: Record<string, unknown>): TrafficCursorKey {
  const observedAtUs = row._cursor_observed_at !== undefined && row._cursor_observed_at !== null
    ? normalizeObservedAtUs(row._cursor_observed_at)
    : normalizeObservedAtUs(row.observed_at);
  return {
    observedAtUs,
    seq: Number(row.seq),
    id: String(row.id).toLowerCase(),
  };
}

export function encodeTrafficCursor(cursor: TrafficQueryCursor): string {
  const payload = {
    v: 1,
    d: cursor.sortDir,
    t: normalizeObservedAtUs(cursor.observedAtUs),
    s: Math.trunc(cursor.seq),
    id: cursor.id.toLowerCase(),
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeTrafficCursor(
  raw: string,
  expectedSortDir: TrafficSortDir,
): TrafficQueryCursor {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !BASE64URL_RE.test(raw)) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor");
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== EXPECTED_KEYS.size || keys.some((k) => !EXPECTED_KEYS.has(k))) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor");
  }
  if (obj.v !== 1) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "unsupported traffic pagination cursor version");
  }
  if (obj.d !== "asc" && obj.d !== "desc") {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor sort_dir");
  }
  if (obj.d !== expectedSortDir) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "cursor sort_dir does not match request sort_dir");
  }
  if (typeof obj.t !== "string" || !isValidUtcMicrosTimestamp(obj.t)) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor timestamp");
  }
  if (typeof obj.s !== "number" || !Number.isInteger(obj.s) || obj.s < 0 || obj.s > PG_INT4_MAX) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor seq");
  }
  if (typeof obj.id !== "string" || !isUuid(obj.id)) {
    throw new InvalidTrafficFilterError("INVALID_CURSOR", "invalid traffic pagination cursor id");
  }
  return {
    sortDir: obj.d,
    observedAtUs: obj.t,
    seq: obj.s,
    id: obj.id.toLowerCase(),
  };
}

export function compareTrafficCursorKey(a: TrafficCursorKey, b: TrafficCursorKey): number {
  if (a.observedAtUs < b.observedAtUs) return -1;
  if (a.observedAtUs > b.observedAtUs) return 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  const aId = a.id.toLowerCase();
  const bId = b.id.toLowerCase();
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

export function isAfterTrafficCursor(key: TrafficCursorKey, cursor: TrafficQueryCursor): boolean {
  const cmp = compareTrafficCursorKey(key, cursor);
  return cursor.sortDir === "asc" ? cmp > 0 : cmp < 0;
}
