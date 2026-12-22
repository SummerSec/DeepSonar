/**
 * ADR-0034: Background wake loop for project-goal-driven automatic task dispatching.
 *
 * Uses PostgreSQL LISTEN/NOTIFY (`deepsonar_goal_autopilot`) for immediate wakes
 * on task terminal / waiting_human / goal edit / human reply / shared asset events,
 * plus a lightweight 60s fallback sweep for projects with active goals & free slots.
 */

import type { AutodispatchTriggerSignal } from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { evaluateProjectGoalAutopilot } from "./evaluator.js";
import { GOAL_AUTOPILOT_NOTIFY_CHANNEL } from "./store.js";

const DEFAULT_FALLBACK_SWEEP_MS = 60_000;
const DEBOUNCE_DELAY_MS = 150;

interface WakeItem {
  projectId: string;
  signal: AutodispatchTriggerSignal;
  canvasId: string | null;
}

export async function sweepActiveProjectGoalAutopilot(db: typeof sql = sql): Promise<number> {
  const rows = await db<{ project_id: string }[]>`
    SELECT r.project_id::text AS project_id
    FROM project_goal_rounds r
    JOIN projects p ON p.id = r.project_id
    WHERE r.status = 'active'
      AND r.autopilot_enabled = true
      AND p.status = 'active'
    ORDER BY r.updated_at ASC, r.id ASC
    LIMIT 100`;

  let spawned = 0;
  for (const row of rows) {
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
  return spawned;
}

export function startProjectGoalAutopilotWorker(options: {
  fallbackSweepMs?: number;
} = {}): () => void {
  const sweepMs = options.fallbackSweepMs ?? DEFAULT_FALLBACK_SWEEP_MS;
  let stopped = false;
  let sweeping = false;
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
        void handle.unlisten().catch(() => {});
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
    void sweepActiveProjectGoalAutopilot(sql)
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
      void fn().catch(() => {});
    }
  };
}
