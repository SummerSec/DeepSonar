import { ApiRequestError } from "./login-error";

export interface IdentifiedRow {
  id: string;
}

export interface PageProgress {
  cursor: string | null;
  hasMore: boolean;
}

export interface CursorPage<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

export function isInvalidCursorError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.errorCode === "INVALID_CURSOR";
}

/**
 * Load the next keyset page; on explicit `INVALID_CURSOR`, discard the stale
 * cursor, reload page 1 under the same scope/filters, and replace the list.
 * A null cursor retries page 1 directly. Ignore responses from a stale scope.
 */
export async function loadNextPageWithCursorRecovery<T>(options: {
  after: string | null;
  isCurrent: () => boolean;
  fetchPage: (after: string | null) => Promise<CursorPage<T>>;
  onAppend: (page: CursorPage<T>) => void;
  onReplace: (page: CursorPage<T>) => void;
  onClearCursor: () => void;
  onError: (error: unknown) => void;
}): Promise<"appended" | "recovered" | "ignored" | "error"> {
  try {
    const next = await options.fetchPage(options.after);
    if (!options.isCurrent()) return "ignored";
    if (options.after === null) {
      options.onReplace(next);
      return "recovered";
    }
    options.onAppend(next);
    return "appended";
  } catch (error) {
    if (!options.isCurrent()) return "ignored";
    if (options.after === null || !isInvalidCursorError(error)) {
      options.onError(error);
      return "error";
    }
    options.onClearCursor();
    try {
      const firstPage = await options.fetchPage(null);
      if (!options.isCurrent()) return "ignored";
      options.onReplace(firstPage);
      return "recovered";
    } catch (reloadError) {
      if (!options.isCurrent()) return "ignored";
      options.onError(reloadError);
      return "error";
    }
  }
}

/** Initialize keyset progress once; subsequent polls must not rewind it. */
export function initializePageProgress(
  previous: PageProgress | null,
  page: Pick<{ next_cursor: string | null; has_more: boolean }, "next_cursor" | "has_more">,
): PageProgress {
  return previous ?? { cursor: page.next_cursor, hasMore: page.has_more };
}

/**
 * Replace the currently visible first page while retaining every row already
 * loaded by keyset pagination. New rows can arrive at the top between polls;
 * slicing the previous array at the page size would silently drop the old
 * boundary row that the existing cursor still points past.
 */
export function mergeRefreshedPage<T extends IdentifiedRow>(
  refreshed: readonly T[],
  loaded: readonly T[],
): T[] {
  const seen = new Set(refreshed.map((item) => item.id));
  return [...refreshed, ...loaded.filter((item) => !seen.has(item.id))];
}

export function appendUniqueRows<T extends IdentifiedRow>(loaded: readonly T[], next: readonly T[]): T[] {
  const seen = new Set(loaded.map((item) => item.id));
  return [...loaded, ...next.filter((item) => !seen.has(item.id))];
}
