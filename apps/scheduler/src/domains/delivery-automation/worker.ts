/**
 * Event-driven delivery automation runtime loop (#1689).
 *
 * Mirrors schedule-wake.ts:
 *  - PostgreSQL LISTEN on 'deepsonar_automation' for instant wake on domain events / rule changes
 *  - Single nearest-deadline process timer for enabled schedule rules' MIN(next_fire_at)
 *  - Low-frequency fallback rescan (default 60s) for missed notifications & restart recovery
 */

import { sql } from "../../db.js";
import { enumerateDueCronSlots } from "./cron.js";
import {
  evaluateAndDispatchRule,
  eventMatchesRuleFilter,
  readCausalOriginForCanvas,
  recordMissedScheduleSlots,
  type AutomationRuleRow,
  type DispatchHooks,
} from "./dispatch.js";

const MAX_TIMER_MS = 2_147_483_647;
const WAKE_SLACK_MS = 50;
const DEFAULT_FALLBACK_RESCAN_SEC = 60;

interface AutomationEventRow {
  id: string;
  project_id: string;
  event_type: "shared_asset.version_published" | "project_task.converged" | "project_task.blocked";
  event_key: string;
  object_key: string | null;
  target_asset_id: string | null;
  target_version: string | null;
  source_canvas_id: string | null;
  source_job_id: string | null;
  payload_json: Record<string, unknown>;
  created_at: string | Date;
}

export async function sweepDueScheduleRules(
  db: typeof sql,
  now: Date = new Date(),
  hooks: DispatchHooks = {},
): Promise<{ evaluatedRules: number; createdCount: number; missedCount: number }> {
  const dueRules = await db<AutomationRuleRow[]>`
    SELECT * FROM project_automation_rules
    WHERE enabled = true
      AND trigger_kind = 'schedule'
      AND next_fire_at IS NOT NULL
      AND next_fire_at <= ${now.toISOString()}::timestamptz
    ORDER BY next_fire_at ASC, id ASC
    LIMIT 100`;

  let createdCount = 0;
  let missedCount = 0;

  for (const rule of dueRules) {
    if (!rule.cron_expr || !rule.timezone) continue;
    const sinceExclusive = rule.last_evaluated_slot_at
      ? new Date(rule.last_evaluated_slot_at)
      : new Date(new Date(rule.next_fire_at!).getTime() - 1000);
    let slots;
    try {
      slots = enumerateDueCronSlots({
        cronExpr: rule.cron_expr,
        timezone: rule.timezone,
        sinceExclusive,
        now,
        misfireGraceSeconds: rule.misfire_grace_seconds,
      });
    } catch (error) {
      console.error(`[delivery-automation] 规则 ${rule.id} cron 计算失败`, error);
      continue;
    }

    if (slots.missedSlots.length > 0) {
      const missedReceipts = await recordMissedScheduleSlots(
        db,
        rule,
        slots.missedSlots,
        slots.totalMissedCount,
        slots.dueSlot ? undefined : { lastEvaluatedSlotAt: now, nextFireAt: slots.nextFireAt },
      );
      missedCount += missedReceipts.length;
    }

    if (slots.dueSlot) {
      try {
        const res = await evaluateAndDispatchRule(
          db,
          rule,
          {
            triggerKind: "schedule",
            triggeredBy: "scheduler",
            scheduleSlot: slots.dueSlot,
            sourcePayload: {
              cron_expr: rule.cron_expr,
              timezone: rule.timezone,
              schedule_slot: slots.dueSlot.toISOString(),
            },
            advanceSchedule: {
              lastEvaluatedSlotAt: slots.dueSlot,
              nextFireAt: slots.nextFireAt,
            },
            now,
          },
          hooks,
        );
        if (res.receipt.outcome === "created" && !res.idempotentReplay) createdCount++;
      } catch (error) {
        console.error(`[delivery-automation] 周期规则 ${rule.id} 触发失败`, error);
      }
    } else if (slots.missedSlots.length === 0) {
      await db`
        UPDATE project_automation_rules
        SET next_fire_at = ${slots.nextFireAt.toISOString()}::timestamptz, updated_at = now()
        WHERE id = ${rule.id}::uuid`;
    }
  }

  return { evaluatedRules: dueRules.length, createdCount, missedCount };
}

export async function sweepPendingAutomationEvents(
  db: typeof sql,
  hooks: DispatchHooks = {},
): Promise<{ processedEvents: number; createdCount: number }> {
  // Claim a bounded batch atomically via processed_at check; concurrent replicas skip locked rows.
  const pendingEvents = await db<AutomationEventRow[]>`
    SELECT * FROM project_automation_events
    WHERE processed_at IS NULL
    ORDER BY created_at ASC, id ASC
    LIMIT 50`;

  let processedEvents = 0;
  let createdCount = 0;

  for (const event of pendingEvents) {
    // Re-check unprocessed under advisory lock per event so concurrent replicas don't double-process.
    const claimed = await db.begin(async (tx) => {
      const [row] = await tx<AutomationEventRow[]>`
        SELECT * FROM project_automation_events
        WHERE id = ${event.id}::uuid AND processed_at IS NULL
        FOR UPDATE SKIP LOCKED`;
      if (!row) return null;
      await tx`
        UPDATE project_automation_events
        SET processed_at = now()
        WHERE id = ${event.id}::uuid`;
      return row;
    });
    if (!claimed) continue;

    processedEvents++;
    const matchingRules = await db<AutomationRuleRow[]>`
      SELECT * FROM project_automation_rules
      WHERE project_id = ${claimed.project_id}::uuid
        AND enabled = true
        AND trigger_kind = 'event'
        AND event_type = ${claimed.event_type}
      ORDER BY created_at ASC, id ASC`;

    if (matchingRules.length === 0) continue;
    const causalOrigin = await readCausalOriginForCanvas(db, claimed.source_canvas_id);
    const payloadObj = (claimed.payload_json && typeof claimed.payload_json === "object" && !Array.isArray(claimed.payload_json))
      ? claimed.payload_json
      : {};

    for (const rule of matchingRules) {
      if (!eventMatchesRuleFilter(rule.event_filter_json, {
        object_key: claimed.object_key,
        target_asset_id: claimed.target_asset_id,
        payload_json: payloadObj,
      })) {
        continue;
      }
      try {
        const res = await evaluateAndDispatchRule(
          db,
          rule,
          {
            triggerKind: "event",
            triggeredBy: "scheduler",
            sourceEventKey: claimed.event_key,
            sourcePayload: {
              event_id: claimed.id,
              event_type: claimed.event_type,
              event_key: claimed.event_key,
              ...payloadObj,
            },
            deliveryOverrides: {
              ...(typeof payloadObj.delivery_batch === "string" ? { delivery_batch: payloadObj.delivery_batch } : {}),
              ...(claimed.object_key ? { object_key: claimed.object_key } : {}),
              ...(claimed.target_asset_id ? { target_asset_id: claimed.target_asset_id } : {}),
              ...(claimed.target_version ? { target_version: claimed.target_version } : {}),
              ...(typeof payloadObj.check_item_key === "string" ? { check_item_key: payloadObj.check_item_key } : {}),
            },
            causalOrigin,
          },
          hooks,
        );
        if (res.receipt.outcome === "created" && !res.idempotentReplay) createdCount++;
      } catch (error) {
        console.error(`[delivery-automation] 事件规则 ${rule.id} 处理事件 ${claimed.event_key} 失败`, error);
      }
    }

    // #1689 Comment 3 §1: When a missing prerequisite shared asset arrives later,
    // re-evaluate rules that previously recorded `precondition_material_missing` waiting on it.
    if (claimed.event_type === "shared_asset.version_published" && (claimed.object_key || claimed.target_asset_id)) {
      const waitingRules = await db<AutomationRuleRow[]>`
        SELECT * FROM project_automation_rules
        WHERE project_id = ${claimed.project_id}::uuid
          AND enabled = true
          AND precondition_json IS NOT NULL
          AND precondition_json->>'kind' = 'required_shared_assets'`;
      for (const waitingRule of waitingRules) {
        const pre = waitingRule.precondition_json as { logical_keys?: unknown; asset_ids?: unknown };
        const keys = Array.isArray(pre.logical_keys) ? pre.logical_keys.map(String) : [];
        const ids = Array.isArray(pre.asset_ids) ? pre.asset_ids.map((v) => String(v).toLowerCase()) : [];
        const matchesMissing =
          (claimed.object_key !== null && keys.includes(claimed.object_key))
          || (claimed.target_asset_id !== null && ids.includes(claimed.target_asset_id.toLowerCase()));
        if (!matchesMissing) continue;

        const skippedRows = await db<{
          id: string;
          trigger_kind: "schedule" | "event" | "manual_override";
          schedule_slot: string | Date | null;
          source_event_key: string | null;
          delivery_batch: string | null;
          object_key: string | null;
          target_asset_id: string | null;
          target_version: string | null;
          check_item_key: string | null;
        }[]>`
          SELECT DISTINCT ON (
            COALESCE(schedule_slot::text, ''),
            COALESCE(source_event_key, ''),
            COALESCE(delivery_batch, ''),
            COALESCE(object_key, ''),
            COALESCE(target_version, ''),
            COALESCE(check_item_key, '')
          )
            id, trigger_kind, schedule_slot, source_event_key,
            delivery_batch, object_key, target_asset_id, target_version, check_item_key
          FROM project_automation_receipts r
          WHERE r.rule_id = ${waitingRule.id}::uuid
            AND r.outcome = 'skipped'
            AND r.reason_code = 'precondition_material_missing'
            AND r.manual_override_seq = 0
            AND r.created_at >= now() - interval '7 days'
            AND NOT EXISTS (
              SELECT 1 FROM project_automation_receipts c
              WHERE c.rule_id = r.rule_id
                AND c.outcome = 'created'
                AND c.manual_override_seq = 0
                AND (
                  (r.schedule_slot IS NOT NULL AND c.schedule_slot = r.schedule_slot)
                  OR (r.source_event_key IS NOT NULL AND c.source_event_key = r.source_event_key)
                  OR (
                    r.object_key IS NOT NULL AND r.target_version IS NOT NULL
                    AND COALESCE(c.delivery_batch, '') = COALESCE(r.delivery_batch, '')
                    AND c.object_key = r.object_key
                    AND c.target_version = r.target_version
                    AND COALESCE(c.check_item_key, '') = COALESCE(r.check_item_key, '')
                  )
                )
            )
          ORDER BY
            COALESCE(schedule_slot::text, ''),
            COALESCE(source_event_key, ''),
            COALESCE(delivery_batch, ''),
            COALESCE(object_key, ''),
            COALESCE(target_version, ''),
            COALESCE(check_item_key, ''),
            r.created_at DESC
          LIMIT 20`;

        for (const skipped of skippedRows) {
          try {
            const res = await evaluateAndDispatchRule(
              db,
              waitingRule,
              {
                triggerKind: skipped.trigger_kind === "schedule" ? "schedule" : "event",
                triggeredBy: "scheduler",
                scheduleSlot: skipped.schedule_slot ? new Date(skipped.schedule_slot) : null,
                sourceEventKey: skipped.source_event_key,
                sourcePayload: {
                  re_evaluated_from_receipt_id: skipped.id,
                  material_ready_event_id: claimed.id,
                  material_ready_key: claimed.object_key,
                },
                deliveryOverrides: {
                  ...(skipped.delivery_batch ? { delivery_batch: skipped.delivery_batch } : {}),
                  ...(skipped.object_key ? { object_key: skipped.object_key } : {}),
                  ...(skipped.target_asset_id ? { target_asset_id: skipped.target_asset_id } : {}),
                  ...(skipped.target_version ? { target_version: skipped.target_version } : {}),
                  ...(skipped.check_item_key ? { check_item_key: skipped.check_item_key } : {}),
                },
                causalOrigin,
              },
              hooks,
            );
            if (res.receipt.outcome === "created" && !res.idempotentReplay) createdCount++;
          } catch (error) {
            console.error(`[delivery-automation] 材料补齐重核规则 ${waitingRule.id} 失败`, error);
          }
        }
      }
    }
  }

  return { processedEvents, createdCount };
}

let activeKick: (() => void) | null = null;

export async function notifyAutomationWake(db: typeof sql = sql): Promise<void> {
  activeKick?.();
  await db`SELECT pg_notify('deepsonar_automation', 'wake')`.catch(() => undefined);
}

/**
 * Start the background delivery automation worker.
 * Returns a synchronous stop callback compatible with createPlatformMaintenanceGate.
 */
export function startDeliveryAutomationWorker(db: typeof sql = sql): () => void {
  let stopped = false;
  let running = false;
  let pendingKick = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  const fallbackSec = Math.max(
    5,
    Number.parseInt(process.env.DEEPSONAR_AUTOMATION_RESCAN_SEC ?? String(DEFAULT_FALLBACK_RESCAN_SEC), 10)
      || DEFAULT_FALLBACK_RESCAN_SEC,
  );

  const clearDeadline = () => {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    deadlineTimer = null;
  };

  const rearmNearestDeadline = async () => {
    if (stopped) return;
    clearDeadline();
    try {
      const [row] = await db<{ next_fire_at: string | Date | null }[]>`
        SELECT MIN(next_fire_at) AS next_fire_at
        FROM project_automation_rules
        WHERE enabled = true AND trigger_kind = 'schedule' AND next_fire_at IS NOT NULL`;
      if (stopped || !row?.next_fire_at) return;
      const targetMs = new Date(row.next_fire_at).getTime();
      if (!Number.isFinite(targetMs)) return;
      const delay = Math.min(Math.max(targetMs - Date.now() + WAKE_SLACK_MS, 25), MAX_TIMER_MS);
      deadlineTimer = setTimeout(() => {
        deadlineTimer = null;
        kick();
      }, delay);
      deadlineTimer.unref?.();
    } catch (error) {
      if (!stopped) console.error("[delivery-automation] 刷新定时唤醒失败", error);
    }
  };

  const runTick = async () => {
    if (stopped) return;
    if (running) {
      pendingKick = true;
      return;
    }
    running = true;
    try {
      const schedRes = await sweepDueScheduleRules(db);
      const eventRes = await sweepPendingAutomationEvents(db);
      if (schedRes.evaluatedRules >= 100 || eventRes.processedEvents >= 50) {
        pendingKick = true;
      }
      await rearmNearestDeadline();
    } catch (error) {
      if (!stopped) console.error("[delivery-automation] 调度扫描失败", error);
    } finally {
      running = false;
      if (pendingKick && !stopped) {
        pendingKick = false;
        void runTick();
      }
    }
  };

  const kick = () => {
    if (!stopped) void runTick();
  };
  activeKick = kick;

  const subscription = db.listen("deepsonar_automation", kick, () => {
    if (!stopped) kick();
  });
  void subscription.catch((error) => {
    if (!stopped) console.error("[delivery-automation] 无法订阅 deepsonar_automation 通知", error);
  });

  const fallbackTimer = setInterval(kick, fallbackSec * 1000);
  fallbackTimer.unref?.();
  // Immediate boot sweep to pick up pending events / due rules after restart.
  kick();

  return () => {
    stopped = true;
    if (activeKick === kick) activeKick = null;
    clearDeadline();
    clearInterval(fallbackTimer);
    void subscription.then((listener) => listener.unlisten()).catch(() => {});
  };
}
