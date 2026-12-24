/**
 * ADR-0034: Background wake loop for project-goal-driven automatic task dispatching.
 *
 * Uses PostgreSQL LISTEN/NOTIFY (`deepsonar_goal_autopilot`) for immediate wakes
 * on task terminal / waiting_human / goal edit / human reply / shared asset events,
 * plus a keyset-paginated 60s fallback sweep so sleeping projects never starve
 * active projects beyond page 1 (e.g. project #101+).
 */

import type { AutodispatchTriggerSignal } from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { evaluateProjectGoalAutopilot } from "./evaluator.js";
import { GOAL_AUTOPILOT_NOTIFY_CHANNEL } from "./store.js";
import { warnSwallowedError } from "../../safe-error-log.js";

const DEFAULT_FALLBACK_SWEEP_MS = 60_000;
const DEBOUNCE_DELAY_MS = 150;
export const DEFAULT_SWEEP_PAGE_SIZE = 100;

interface WakeItem {
  projectId: string;
  signal: AutodispatchTriggerSignal;
  canvasId: string | null;
}

export interface GoalAutopilotSweepCursor {
  updatedAt: string;
  id: string;
}

export interface SweepBatchItem {
  project_id: string;
  updated_at: string | Date;
  id: string;
}

/**
 * Pure keyset pagination helper for rotating through active goal rounds
 * without starving projects past index `pageSize` when earlier projects stay sleeping.
 */
export function selectSweepBatch(
  orderedRows: readonly SweepBatchItem[],
  pageSize = DEFAULT_SWEEP_PAGE_SIZE,
): {
  items: SweepBatchItem[];
  nextCursor: GoalAutopilotSweepCursor | null;
} {
  const safePageSize = Math.max(1, Math.trunc(pageSize));
  const hasMore = orderedRows.length > safePageSize;
  const items = hasMore ? orderedRows.slice(0, safePageSize) : [...orderedRows];
  const last = items.at(-1);
  const nextCursor = hasMore && last
    ? {
        updatedAt: typeof last.updated_at === "string"
          ? last.updated_at
          : new Date(last.updated_at).toISOString(),
        id: last.id,
      }
    : null;
  return { items, nextCursor };
}

export async function sweepActiveProjectGoalAutopilot(
  db: typeof sql = sql,
  options: {
    pageSize?: number;
    cursor?: GoalAutopilotSweepCursor | null;
  } = {},
): Promise<{
  spawned: number;
  scanned: number;
  scannedProjectIds: string[];
  nextCursor: GoalAutopilotSweepCursor | null;
}> {
  const pageSize = Math.max(1, Math.trunc(options.pageSize ?? DEFAULT_SWEEP_PAGE_SIZE));
  const cursor = options.cursor ?? null;

  // Bind cursor.updatedAt explicitly as ::text::timestamptz so postgres.js sends it
  // with text OID (25) instead of timestamptz OID (1184), whose JS Date serializer
  // truncates PostgreSQL microsecond timestamps (.123456) to milliseconds (.123).
  const rows = cursor
    ? await db<SweepBatchItem[]>`
        SELECT r.id::text AS id, r.project_id::text AS project_id, r.updated_at::text AS updated_at
        FROM project_goal_rounds r
        JOIN projects p ON p.id = r.project_id
        WHERE r.status = 'active'
          AND r.autopilot_enabled = true
          AND p.status = 'active'
          AND (r.updated_at, r.id) > (${cursor.updatedAt}::text::timestamptz, ${cursor.id}::uuid)
        ORDER BY r.updated_at ASC, r.id ASC
        LIMIT ${pageSize + 1}`
    : await db<SweepBatchItem[]>`
        SELECT r.id::text AS id, r.project_id::text AS project_id, r.updated_at::text AS updated_at
        FROM project_goal_rounds r
        JOIN projects p ON p.id = r.project_id
        WHERE r.status = 'active'
          AND r.autopilot_enabled = true
          AND p.status = 'active'
        ORDER BY r.updated_at ASC, r.id ASC
        LIMIT ${pageSize + 1}`;

  const { items, nextCursor } = selectSweepBatch(rows, pageSize);

  let spawned = 0;
  const scannedProjectIds: string[] = [];
  for (const row of items) {
    scannedProjectIds.push(row.project_id);
    try {
      const result = await evaluateProjectGoalAutopilot(db, row.project_id, "project_idle", null);
      if (result.action === "spawned") spawned += 1;
    } catch (error) {
      console.error(
        `[goal-autopilot] sweep failed project=${row.project_id}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return { spawned, scanned: items.length, scannedProjectIds, nextCursor };
}

export function startProjectGoalAutopilotWorker(options: {
  fallbackSweepMs?: number;
  pageSize?: number;
} = {}): () => void {
  const sweepMs = options.fallbackSweepMs ?? DEFAULT_FALLBACK_SWEEP_MS;
  const pageSize = options.pageSize ?? DEFAULT_SWEEP_PAGE_SIZE;
  let stopped = false;
  let sweeping = false;
  let sweepCursor: GoalAutopilotSweepCursor | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingByProject = new Map<string, WakeItem>();
  let unlisten: (() => Promise<void>) | null = null;

  const scheduleDrain = () => {
    if (stopped || drainTimer) return;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      void drainPending();
    }, DEBOUNCE_DELAY_MS);
  };

  const drainPending = async () => {
    if (stopped) return;
    const batch = [...pendingByProject.values()];
    pendingByProject.clear();
    for (const item of batch) {
      if (stopped) return;
      try {
        await evaluateProjectGoalAutopilot(sql, item.projectId, item.signal, item.canvasId);
      } catch (error) {
        console.error(
          `[goal-autopilot] wake failed project=${item.projectId} signal=${item.signal}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (pendingByProject.size > 0 && !stopped) scheduleDrain();
  };

  const enqueueWake = (raw: string) => {
    if (stopped) return;
    try {
      const parsed = JSON.parse(raw) as {
        project_id?: unknown;
        signal?: unknown;
        canvas_id?: unknown;
      };
      if (typeof parsed.project_id !== "string" || !parsed.project_id) return;
      const signal = (typeof parsed.signal === "string"
        ? parsed.signal
        : "project_idle") as AutodispatchTriggerSignal;
      const canvasId = typeof parsed.canvas_id === "string" ? parsed.canvas_id : null;
      pendingByProject.set(parsed.project_id, {
        projectId: parsed.project_id,
        signal,
        canvasId,
      });
      scheduleDrain();
    } catch {
      // Ignore malformed notification payloads.
    }
  };

  void sql
    .listen(GOAL_AUTOPILOT_NOTIFY_CHANNEL, (payload) => enqueueWake(payload))
    .then((handle) => {
      if (stopped) {
        void handle.unlisten().catch((err) => warnSwallowedError("goal-autopilot-worker", "unlisten_stopped", err));
        return;
      }
      unlisten = () => handle.unlisten();
    })
    .catch((error) => {
      console.error(
        `[goal-autopilot] LISTEN ${GOAL_AUTOPILOT_NOTIFY_CHANNEL} failed (falling back to periodic sweep):`,
        error instanceof Error ? error.message : String(error),
      );
    });

  const interval = setInterval(() => {
    if (stopped || sweeping) return;
    sweeping = true;
    void sweepActiveProjectGoalAutopilot(sql, { pageSize, cursor: sweepCursor })
      .then((res) => {
        sweepCursor = res.nextCursor;
      })
      .catch((error) => {
        console.error(
          "[goal-autopilot] periodic sweep error:",
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        sweeping = false;
      });
  }, sweepMs);
  interval.unref?.();

  return () => {
    stopped = true;
    clearInterval(interval);
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    pendingByProject.clear();
    if (unlisten) {
      const fn = unlisten;
      unlisten = null;
      void fn().catch((err) => warnSwallowedError("goal-autopilot-worker", "unlisten_dispose", err));
    }
  };
}
