/** Unwrap `message` / `error.message` from an error string that embeds JSON. */

const MAX_UNWRAP = 6;
const MAX_SCAN = 8 * 1024;
const MAX_JSON_CANDIDATES = 32;
const MAX_SCAN_STEPS = MAX_SCAN * 2;
const SECRET_JSON_KEY = /"(?:api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|password|secret|token)"\s*:/iu;

interface ScanBudget {
  candidates: number;
  steps: number;
}

export function preferInnerJsonErrorMessage(raw: string): { message: string; detail?: string } {
  if (!raw) return { message: raw };
  const found = findEmbeddedErrorMessage(raw, 0);
  if (!found) return { message: raw };
  const prefix = stripTrailingColon(raw.slice(0, found.start));
  const message = prefix ? `${prefix}: ${found.message}` : found.message;
  if (message === raw) return { message: raw };
  return SECRET_JSON_KEY.test(raw) ? { message } : { message, detail: raw };
}

function innermostJsonMessage(value: unknown, depth = 0): string | undefined {
  if (depth >= MAX_UNWRAP) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const embedded = findEmbeddedErrorMessage(trimmed, depth + 1);
    if (embedded) {
      const prefix = stripTrailingColon(trimmed.slice(0, embedded.start));
      return prefix ? `${prefix}: ${embedded.message}` : embedded.message;
    }
    return value;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
    const fromError = innermostJsonMessage(record.error, depth + 1);
    if (fromError) return fromError;
  }
  if (typeof record.message === "string" || (record.message && typeof record.message === "object" && !Array.isArray(record.message))) {
    return innermostJsonMessage(record.message, depth + 1);
  }
  return undefined;
}

function stripTrailingColon(text: string): string {
  return text.trimEnd().replace(/:+$/u, "").trimEnd();
}

function findEmbeddedErrorMessage(text: string, depth: number): { start: number; message: string } | undefined {
  if (depth >= MAX_UNWRAP) return undefined;
  const limit = Math.min(text.length, MAX_SCAN);
  const budget: ScanBudget = { candidates: 0, steps: 0 };
  let cursor = 0;
  while (cursor < limit && budget.candidates < MAX_JSON_CANDIDATES && budget.steps < MAX_SCAN_STEPS) {
    const start = text.indexOf("{", cursor);
    if (start < 0 || start >= limit) return undefined;
    const parsed = parseJsonObjectAt(text, start, limit, budget);
    if (!parsed) {
      cursor = start + 1;
      continue;
    }
    const inner = innermostJsonMessage(parsed.value, depth);
    if (inner) return { start, message: inner };
    // Skip past valid non-error JSON objects without slicing into their nested properties.
    cursor = parsed.end + 1;
  }
  return undefined;
}

function parseJsonObjectAt(
  text: string,
  start: number,
  limit: number,
  budget: ScanBudget,
): { value: unknown; end: number } | undefined {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < limit; i++) {
    if (budget.steps >= MAX_SCAN_STEPS) return undefined;
    budget.steps++;
    const ch = text[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        if (budget.candidates >= MAX_JSON_CANDIDATES) return undefined;
        budget.candidates++;
        try {
          return { value: JSON.parse(text.slice(start, i + 1)), end: i };
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}
