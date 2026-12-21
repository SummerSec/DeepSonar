/**
 * Deterministic delivery automation rule dispatcher (#1689).
 *
 * Strict two-phase design:
 *  - Phase A (OUTSIDE PostgreSQL transaction): anti-loop check, external precondition probe,
 *    shared-asset material check, and real-time template re-verification (target authorization,
 *    role capabilities, approved runtime image digest, project quota & default environment).
 *  - Phase B (INSIDE ONE PostgreSQL transaction): rule row lock, in-tx state/budget re-check,
 *    trigger-level & cross-rule shared-work-unit dedup, and atomic receipt + Canvas + entry Job
 *    creation protected by SAVEPOINT against concurrent unique conflicts.
 */

import { randomUUID } from "node:crypto";
import {
  AutomationEventFilterSchema,
  AutomationPreconditionSchema,
  AutomationRuleTemplateSchema,
  canonicalDeliveryVersionKey,
  normalizeTaskContract,
  normalizeTaskDeliverySpec,
  type AutomationEventFilter,
  type AutomationPrecondition,
  type AutomationReceiptOutcome,
  type AutomationReceiptTriggerKind,
  type AutomationRuleTemplate,
  type TaskContract,
  type TaskDeliverySpec,
} from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import {
  createJobInTransaction,
  ensureCanvasForTaskInTransaction,
  globalRules,
  projectJobQuotaFromConfig,
  resolveAgentSnapshotForJob,
  rulesForProject,
} from "../../core.js";

type Tx = typeof sql;
import { recordSystemAudit } from "../../audit.js";
import { runtimeImageHttpError } from "../../runtime-images.js";
import { taskContractPreflight, taskContractRuntimeBlockers } from "../../task-contract-preflight.js";
import type { TargetAuthorizationSnapshot } from "../target-authorization/contract.js";
import { isSnapshotUnresolvableError } from "../job-control/rerun.js";
import { readProjectEnvironment } from "../project-task/project-environment.js";
import { formatDeliveryBatch, renderAutomationTemplate } from "./cron.js";

export interface AutomationRuleRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  enabled: boolean;
  trigger_kind: "schedule" | "event";
  cron_expr: string | null;
  timezone: string | null;
  misfire_grace_seconds: number;
  next_fire_at: string | Date | null;
  last_evaluated_slot_at: string | Date | null;
  event_type: "shared_asset.version_published" | "project_task.converged" | "project_task.blocked" | null;
  event_filter_json: unknown;
  work_dedupe_mode: "per_rule" | "shared_delivery_unit";
  allow_automation_chain: boolean;
  max_chain_depth: number;
  max_dispatches_per_window: number;
  dispatch_window_seconds: number;
  precondition_json: unknown;
  template_json: unknown;
  created_by: string | null;
  updated_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface AutomationReceiptRow {
  id: string;
  project_id: string;
  rule_id: string | null;
  rule_name_snapshot: string;
  trigger_kind: AutomationReceiptTriggerKind;
  outcome: AutomationReceiptOutcome;
  reason_code: string | null;
  reason_detail: string | null;
  schedule_slot: string | Date | null;
  source_event_key: string | null;
  delivery_batch: string | null;
  object_key: string | null;
  target_asset_id: string | null;
  target_version: string | null;
  check_item_key: string | null;
  work_dedupe_key: string | null;
  manual_override_seq: number;
  manual_override_reason: string | null;
  triggered_by: string;
  root_trigger_id: string;
  parent_receipt_id: string | null;
  trigger_depth: number;
  ancestor_rule_ids: string[];
  canvas_id: string | null;
  job_id: string | null;
  reused_receipt_id: string | null;
  source_payload_json: Record<string, unknown>;
  created_at: string | Date;
}

export interface AutomationCausalOrigin {
  fromAutomation: boolean;
  parentReceiptId: string | null;
  rootTriggerId: string | null;
  triggerDepth: number;
  ancestorRuleIds: string[];
}

export interface ExternalPreconditionProbeResult {
  ok: boolean;
  reasonCode?: "precondition_probe_timeout" | "precondition_probe_failed" | "precondition_probe_unconfigured";
  detail?: string;
}

export type ExternalPreconditionProbeFn = (input: {
  projectId: string;
  ruleId: string;
  probeKey: string;
  timeoutMs: number;
  delivery: ResolvedDeliveryContext;
}) => Promise<ExternalPreconditionProbeResult>;

export interface ResolvedDeliveryContext {
  delivery_batch: string | null;
  object_key: string | null;
  target_asset_id: string | null;
  target_version: string | null;
  check_item_key: string | null;
}

export interface DispatchTriggerContext {
  triggerKind: AutomationReceiptTriggerKind;
  triggeredBy: string;
  scheduleSlot?: Date | null;
  sourceEventKey?: string | null;
  sourcePayload?: Record<string, unknown>;
  deliveryOverrides?: Partial<ResolvedDeliveryContext>;
  manualOverride?: {
    reason: string;
    clientOverrideKey?: string | null;
  };
  causalOrigin?: AutomationCausalOrigin;
  advanceSchedule?: {
    lastEvaluatedSlotAt: Date;
    nextFireAt: Date;
  };
  now?: Date;
}

export interface DispatchHooks {
  /** Test seam: runs inside the single creation transaction right after canvas insert, before entry job insert. */
  afterCanvasCreated?: (canvasId: string, tx: Tx) => Promise<void> | void;
  /** Optional custom probe override for deterministic testing. */
  externalProbe?: ExternalPreconditionProbeFn;
}

export interface DispatchResult {
  receipt: AutomationReceiptRow;
  canvasId: string | null;
  jobId: string | null;
  idempotentReplay: boolean;
}

let customProbeForTests: ExternalPreconditionProbeFn | null = null;

export function setExternalPreconditionProbeForTests(fn: ExternalPreconditionProbeFn | null): void {
  customProbeForTests = fn;
}

/** Platform-owned external probe adapter; never accepts arbitrary user-supplied URLs. */
async function defaultExternalPreconditionProbe(input: {
  projectId: string;
  ruleId: string;
  probeKey: string;
  timeoutMs: number;
  delivery: ResolvedDeliveryContext;
}): Promise<ExternalPreconditionProbeResult> {
  if (customProbeForTests) return customProbeForTests(input);
  const baseUrl = process.env.DEEPSONAR_AUTOMATION_PROBE_URL?.trim();
  if (!baseUrl) {
    return {
      ok: false,
      reasonCode: "precondition_probe_unconfigured",
      detail: `外部前置探测端点未配置（probe_key=${input.probeKey}），按 fail closed 跳过本次触发。`,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project_id: input.projectId,
        rule_id: input.ruleId,
        probe_key: input.probeKey,
        delivery: input.delivery,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        reasonCode: "precondition_probe_failed",
        detail: `外部前置探测返回 HTTP ${response.status}（probe_key=${input.probeKey}）。`,
      };
    }
    const body = await response.json().catch(() => null) as { ready?: unknown; reason?: unknown } | null;
    if (body && body.ready === true) return { ok: true };
    return {
      ok: false,
      reasonCode: "precondition_probe_failed",
      detail: typeof body?.reason === "string" && body.reason.trim()
        ? body.reason.trim().slice(0, 300)
        : `外部前置探测未就绪（probe_key=${input.probeKey}）。`,
    };
  } catch (error) {
    const aborted = error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    return {
      ok: false,
      reasonCode: aborted ? "precondition_probe_timeout" : "precondition_probe_failed",
      detail: aborted
        ? `外部前置探测超时（>${input.timeoutMs}ms，probe_key=${input.probeKey}），按未知态 fail closed 不建单。`
        : `外部前置探测失败（probe_key=${input.probeKey}）：${error instanceof Error ? error.message.slice(0, 200) : "network_error"}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function computeWorkDedupeKey(
  projectId: string,
  workDedupeMode: "per_rule" | "shared_delivery_unit",
  delivery: ResolvedDeliveryContext,
): string | null {
  if (workDedupeMode !== "shared_delivery_unit") return null;
  // Prefer project-unique logical object_key so a schedule rule configured by logical_key
  // and an event rule carrying both object_key + target_asset_id resolve to the same key.
  const objectIdentity = delivery.object_key ?? delivery.target_asset_id;
  const versionKey = canonicalDeliveryVersionKey(delivery.target_version);
  if (!delivery.delivery_batch || !objectIdentity || !versionKey || !delivery.check_item_key) {
    return null;
  }
  return [
    projectId.toLowerCase(),
    delivery.delivery_batch,
    objectIdentity,
    versionKey,
    delivery.check_item_key,
  ].join("|");
}

export function eventMatchesRuleFilter(
  filterRaw: unknown,
  event: {
    object_key: string | null;
    target_asset_id: string | null;
    payload_json: Record<string, unknown>;
  },
): boolean {
  const parsed = AutomationEventFilterSchema.safeParse(filterRaw ?? {});
  if (!parsed.success) return false;
  const filter: AutomationEventFilter = parsed.data;
  if (filter.asset_id) {
    if (!event.target_asset_id || event.target_asset_id.toLowerCase() !== filter.asset_id.toLowerCase()) {
      return false;
    }
  }
  if (filter.object_key) {
    if (event.object_key !== filter.object_key) return false;
  }
  if (filter.logical_key_prefix) {
    if (!event.object_key || !event.object_key.startsWith(filter.logical_key_prefix)) return false;
  }
  if (filter.delivery_batch) {
    const payloadBatch = typeof event.payload_json.delivery_batch === "string" ? event.payload_json.delivery_batch : null;
    if (payloadBatch !== filter.delivery_batch) return false;
  }
  if (filter.check_item_key) {
    const payloadCheck = typeof event.payload_json.check_item_key === "string" ? event.payload_json.check_item_key : null;
    if (payloadCheck !== filter.check_item_key) return false;
  }
  return true;
}

export function resolveDeliveryContext(
  rule: AutomationRuleRow,
  template: AutomationRuleTemplate,
  ctx: DispatchTriggerContext,
): ResolvedDeliveryContext {
  const defaults = template.delivery_defaults;
  const contractDelivery = template.task_contract.delivery;
  const at = ctx.scheduleSlot ?? ctx.now ?? new Date();
  const tz = rule.timezone ?? "Asia/Shanghai";

  const computedBatch = defaults
    ? formatDeliveryBatch(defaults.delivery_batch_mode ?? "static", defaults.delivery_batch, at, tz)
    : null;
  const delivery_batch = ctx.deliveryOverrides?.delivery_batch
    ?? computedBatch
    ?? contractDelivery?.delivery_batch
    ?? null;
  const target_asset_id = (
    ctx.deliveryOverrides?.target_asset_id
    ?? defaults?.target_asset_id
    ?? contractDelivery?.target_asset_id
    ?? null
  )?.toLowerCase() ?? null;
  const object_key = ctx.deliveryOverrides?.object_key
    ?? defaults?.object_key
    ?? contractDelivery?.object_key
    ?? null;
  const rawVersion = ctx.deliveryOverrides?.target_version
    ?? defaults?.target_version
    ?? contractDelivery?.target_version
    ?? null;
  const target_version = canonicalDeliveryVersionKey(rawVersion) ?? rawVersion;
  const check_item_key = ctx.deliveryOverrides?.check_item_key
    ?? defaults?.check_item_key
    ?? contractDelivery?.check_item_key
    ?? null;

  return { delivery_batch, object_key, target_asset_id, target_version, check_item_key };
}

/** Freeze only delivery target/baseline fields into TaskContract; never inject scheduling metadata. */
export function buildFrozenTaskContract(
  baseContract: TaskContract,
  delivery: ResolvedDeliveryContext,
): TaskContract {
  const mergedDelivery: Partial<TaskDeliverySpec> = {
    ...(baseContract.delivery ?? {}),
    ...(delivery.delivery_batch ? { delivery_batch: delivery.delivery_batch } : {}),
    ...(delivery.object_key ? { object_key: delivery.object_key } : {}),
    ...(delivery.target_asset_id ? { target_asset_id: delivery.target_asset_id } : {}),
    ...(delivery.target_version ? { target_version: delivery.target_version } : {}),
    ...(delivery.check_item_key ? { check_item_key: delivery.check_item_key } : {}),
  };
  const hasDelivery = Object.keys(mergedDelivery).length > 0;
  return normalizeTaskContract({
    ...baseContract,
    ...(hasDelivery ? { delivery: normalizeTaskDeliverySpec(mergedDelivery as TaskDeliverySpec) } : {}),
  });
}

async function checkRequiredSharedAssets(
  db: typeof sql,
  projectId: string,
  precondition: Extract<AutomationPrecondition, { kind: "required_shared_assets" }>,
): Promise<
  | { ok: true; inputs: Array<{ version_id: string; content_sha256: string; source: "contract_required" }> }
  | { ok: false; missing: string[] }
> {
  const missing: string[] = [];
  const byVersion = new Map<string, { version_id: string; content_sha256: string; source: "contract_required" }>();
  if (precondition.logical_keys.length > 0) {
    const rows = await db<Array<{ logical_key: string; version_id: string; content_sha256: string }>>`
      SELECT a.logical_key, v.id::text AS version_id, v.content_sha256
      FROM shared_assets a
      JOIN shared_asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
      WHERE a.project_id = ${projectId}
        AND a.scope_type = 'project'
        AND a.status = 'active'
        AND a.logical_key = ANY(${precondition.logical_keys}::text[])`;
    const found = new Set(rows.map((r) => String(r.logical_key)));
    for (const r of rows) {
      byVersion.set(String(r.version_id), {
        version_id: String(r.version_id),
        content_sha256: String(r.content_sha256).toLowerCase(),
        source: "contract_required",
      });
    }
    for (const key of precondition.logical_keys) {
      if (!found.has(key)) missing.push(`key:${key}`);
    }
  }
  if (precondition.asset_ids.length > 0) {
    const lowerIds = precondition.asset_ids.map((id) => id.toLowerCase());
    const rows = await db<Array<{ id: string; version_id: string; content_sha256: string }>>`
      SELECT a.id::text AS id, v.id::text AS version_id, v.content_sha256
      FROM shared_assets a
      JOIN shared_asset_versions v ON v.asset_id = a.id AND v.version = a.current_version
      WHERE a.project_id = ${projectId}
        AND a.status = 'active'
        AND a.id = ANY(${lowerIds}::uuid[])`;
    const found = new Set(rows.map((r) => String(r.id).toLowerCase()));
    for (const r of rows) {
      byVersion.set(String(r.version_id), {
        version_id: String(r.version_id),
        content_sha256: String(r.content_sha256).toLowerCase(),
        source: "contract_required",
      });
    }
    for (const id of lowerIds) {
      if (!found.has(id)) missing.push(`asset:${id}`);
    }
  }
  return missing.length === 0 ? { ok: true, inputs: [...byVersion.values()] } : { ok: false, missing };
}

async function insertNonCreatedReceipt(
  db: typeof sql,
  rule: AutomationRuleRow,
  ctx: DispatchTriggerContext,
  delivery: ResolvedDeliveryContext,
  workDedupeKey: string | null,
  params: {
    outcome: Exclude<AutomationReceiptOutcome, "created">;
    reasonCode: string;
    reasonDetail: string;
    canvasId?: string | null;
    jobId?: string | null;
    reusedReceiptId?: string | null;
    manualOverrideSeq?: number;
    detachedRule?: boolean;
  },
): Promise<AutomationReceiptRow> {
  const receiptId = randomUUID();
  const origin = ctx.causalOrigin;
  const rootTriggerId = origin?.rootTriggerId ?? receiptId;
  const triggerDepth = origin?.fromAutomation ? origin.triggerDepth + 1 : 0;
  const ancestorRuleIds = origin?.fromAutomation ? [...origin.ancestorRuleIds] : [];

  const [row] = await db<AutomationReceiptRow[]>`
    INSERT INTO project_automation_receipts (
      id, project_id, rule_id, rule_name_snapshot, trigger_kind, outcome,
      reason_code, reason_detail, schedule_slot, source_event_key,
      delivery_batch, object_key, target_asset_id, target_version, check_item_key,
      work_dedupe_key, manual_override_seq, manual_override_reason, triggered_by,
      root_trigger_id, parent_receipt_id, trigger_depth, ancestor_rule_ids,
      canvas_id, job_id, reused_receipt_id, source_payload_json
    ) VALUES (
      ${receiptId}::uuid,
      ${rule.project_id}::uuid,
      ${params.detachedRule ? null : rule.id}::uuid,
      ${rule.name},
      ${ctx.triggerKind},
      ${params.outcome},
      ${params.reasonCode},
      ${params.reasonDetail},
      ${ctx.scheduleSlot ? ctx.scheduleSlot.toISOString() : null},
      ${ctx.sourceEventKey ?? null},
      ${delivery.delivery_batch},
      ${delivery.object_key},
      ${delivery.target_asset_id},
      ${delivery.target_version},
      ${delivery.check_item_key},
      ${workDedupeKey},
      ${params.manualOverrideSeq ?? 0},
      ${ctx.manualOverride?.reason ?? null},
      ${ctx.triggeredBy},
      ${rootTriggerId}::uuid,
      ${origin?.parentReceiptId ?? null},
      ${triggerDepth},
      ${db.json(ancestorRuleIds as never)},
      ${params.canvasId ?? null},
      ${params.jobId ?? null},
      ${params.reusedReceiptId ?? null},
      ${db.json((ctx.sourcePayload ?? {}) as never)}
    )
    RETURNING *`;
  return row;
}

async function advanceRuleScheduleWatermark(
  db: typeof sql,
  ruleId: string,
  advance?: DispatchTriggerContext["advanceSchedule"],
): Promise<void> {
  if (!advance) return;
  await db`
    UPDATE project_automation_rules
    SET last_evaluated_slot_at = GREATEST(COALESCE(last_evaluated_slot_at, '-infinity'::timestamptz), ${advance.lastEvaluatedSlotAt.toISOString()}::timestamptz),
        next_fire_at = ${advance.nextFireAt.toISOString()}::timestamptz,
        updated_at = now()
    WHERE id = ${ruleId}::uuid`;
}

async function findExistingCreatedReceiptInTx(
  tx: typeof sql,
  rule: AutomationRuleRow,
  ctx: DispatchTriggerContext,
  delivery: ResolvedDeliveryContext,
  workDedupeKey: string | null,
): Promise<{ receipt: AutomationReceiptRow; reasonCode: string; reasonDetail: string } | null> {
  // 1. Schedule slot dedup (automatic only).
  if (ctx.triggerKind === "schedule" && ctx.scheduleSlot) {
    const [existing] = await tx<AutomationReceiptRow[]>`
      SELECT * FROM project_automation_receipts
      WHERE rule_id = ${rule.id}::uuid
        AND schedule_slot = ${ctx.scheduleSlot.toISOString()}::timestamptz
        AND manual_override_seq = 0
        AND outcome IN ('created', 'deduplicated')
      ORDER BY created_at ASC LIMIT 1`;
    if (existing) {
      return {
        receipt: existing,
        reasonCode: "duplicate_schedule_slot",
        reasonDetail: `周期槽位 ${ctx.scheduleSlot.toISOString()} 已建单，复用原任务。`,
      };
    }
  }

  // 2. Source event key dedup (automatic or idempotent manual override key).
  if (ctx.sourceEventKey) {
    const [existing] = await tx<AutomationReceiptRow[]>`
      SELECT * FROM project_automation_receipts
      WHERE rule_id = ${rule.id}::uuid
        AND source_event_key = ${ctx.sourceEventKey}
        AND outcome = 'created'
      ORDER BY created_at ASC LIMIT 1`;
    if (existing) {
      return {
        receipt: existing,
        reasonCode: "duplicate_source_event",
        reasonDetail: `来源事件 ${ctx.sourceEventKey} 已建单，复用原任务。`,
      };
    }
  }

  // 3. Event target (rule_id, project_id, batch, object_key, target_version, check_item_key) dedup.
  if (ctx.triggerKind === "event" && delivery.object_key && delivery.target_version) {
    const [existing] = await tx<AutomationReceiptRow[]>`
      SELECT * FROM project_automation_receipts
      WHERE rule_id = ${rule.id}::uuid
        AND project_id = ${rule.project_id}::uuid
        AND trigger_kind = 'event'
        AND COALESCE(delivery_batch, '') = ${delivery.delivery_batch ?? ""}
        AND object_key = ${delivery.object_key}
        AND target_version = ${delivery.target_version}
        AND COALESCE(check_item_key, '') = ${delivery.check_item_key ?? ""}
        AND manual_override_seq = 0
        AND outcome = 'created'
      ORDER BY created_at ASC LIMIT 1`;
    if (existing) {
      return {
        receipt: existing,
        reasonCode: "duplicate_event_version",
        reasonDetail: `对象 ${delivery.object_key} 版本 ${delivery.target_version} 在本批次/核对项下已建单，复用原任务。`,
      };
    }
  }

  // 4. Cross-rule shared delivery unit dedup (only for rules opted into shared_delivery_unit).
  if (workDedupeKey && !ctx.manualOverride) {
    const [existing] = await tx<AutomationReceiptRow[]>`
      SELECT * FROM project_automation_receipts
      WHERE project_id = ${rule.project_id}::uuid
        AND work_dedupe_key = ${workDedupeKey}
        AND manual_override_seq = 0
        AND outcome = 'created'
      ORDER BY created_at ASC LIMIT 1`;
    if (existing) {
      return {
        receipt: existing,
        reasonCode: "duplicate_shared_delivery_unit",
        reasonDetail: `同交付单元（${delivery.delivery_batch} / ${delivery.object_key ?? delivery.target_asset_id} / ${delivery.target_version} / ${delivery.check_item_key}）已由规则「${existing.rule_name_snapshot}」建单，复用原任务。`,
      };
    }
  }

  return null;
}

export async function recordMissedScheduleSlots(
  db: typeof sql,
  rule: AutomationRuleRow,
  missedSlots: readonly Date[],
  totalMissedCount: number,
  advance?: DispatchTriggerContext["advanceSchedule"],
): Promise<AutomationReceiptRow[]> {
  if (missedSlots.length === 0) {
    if (advance) await advanceRuleScheduleWatermark(db, rule.id, advance);
    return [];
  }
  const inserted: AutomationReceiptRow[] = [];
  await db.begin(async (txRaw) => {
    const tx = txRaw as unknown as typeof sql;
    for (let i = 0; i < missedSlots.length; i++) {
      const slot = missedSlots[i];
      const isLast = i === missedSlots.length - 1;
      const receiptId = randomUUID();
      const rows = await tx<AutomationReceiptRow[]>`
        INSERT INTO project_automation_receipts (
          id, project_id, rule_id, rule_name_snapshot, trigger_kind, outcome,
          reason_code, reason_detail, schedule_slot, triggered_by,
          root_trigger_id, trigger_depth, ancestor_rule_ids, source_payload_json
        ) VALUES (
          ${receiptId}::uuid,
          ${rule.project_id}::uuid,
          ${rule.id}::uuid,
          ${rule.name},
          'schedule',
          'missed_slot',
          'missed_schedule_slot',
          ${`周期槽位 ${slot.toISOString()} 已超过宽限窗口（${rule.misfire_grace_seconds}s），按不补发历史周期规则跳过。`},
          ${slot.toISOString()}::timestamptz,
          'scheduler',
          ${receiptId}::uuid,
          0,
          '[]'::jsonb,
          ${tx.json({
            misfire_grace_seconds: rule.misfire_grace_seconds,
            ...(isLast && totalMissedCount > missedSlots.length ? { total_missed_slots: totalMissedCount } : {}),
          } as never)}
        )
        ON CONFLICT DO NOTHING
        RETURNING *`;
      if (rows[0]) inserted.push(rows[0]);
    }
    if (advance) await advanceRuleScheduleWatermark(tx, rule.id, advance);
  });
  return inserted;
}

export async function readCausalOriginForCanvas(
  db: typeof sql,
  canvasId: string | null | undefined,
): Promise<AutomationCausalOrigin> {
  if (!canvasId) {
    return { fromAutomation: false, parentReceiptId: null, rootTriggerId: null, triggerDepth: 0, ancestorRuleIds: [] };
  }
  const [canvas] = await db`
    SELECT trigger_source, trigger_payload_json FROM canvases WHERE id = ${canvasId}`;
  if (!canvas || canvas.trigger_source !== "automation_rule") {
    return { fromAutomation: false, parentReceiptId: null, rootTriggerId: null, triggerDepth: 0, ancestorRuleIds: [] };
  }
  const payload = (canvas.trigger_payload_json ?? {}) as Record<string, unknown>;
  const receiptId = typeof payload.receipt_id === "string" ? payload.receipt_id : null;
  const rootTriggerId = typeof payload.root_trigger_id === "string" ? payload.root_trigger_id : receiptId;
  const triggerDepth = typeof payload.trigger_depth === "number" && Number.isInteger(payload.trigger_depth)
    ? payload.trigger_depth
    : 0;
  const ancestorRuleIds = Array.isArray(payload.ancestor_rule_ids)
    ? payload.ancestor_rule_ids.filter((id): id is string => typeof id === "string")
    : [];
  if (receiptId && rootTriggerId && ancestorRuleIds.length > 0) {
    return { fromAutomation: true, parentReceiptId: receiptId, rootTriggerId, triggerDepth, ancestorRuleIds };
  }
  const [receipt] = await db<AutomationReceiptRow[]>`
    SELECT id, root_trigger_id, trigger_depth, ancestor_rule_ids, rule_id
    FROM project_automation_receipts
    WHERE canvas_id = ${canvasId} AND outcome = 'created'
    ORDER BY created_at DESC LIMIT 1`;
  if (!receipt) {
    return { fromAutomation: true, parentReceiptId: receiptId, rootTriggerId, triggerDepth, ancestorRuleIds };
  }
  const storedAncestors = Array.isArray(receipt.ancestor_rule_ids)
    ? receipt.ancestor_rule_ids.filter((id): id is string => typeof id === "string")
    : [];
  if (receipt.rule_id && !storedAncestors.includes(receipt.rule_id)) {
    storedAncestors.push(receipt.rule_id);
  }
  return {
    fromAutomation: true,
    parentReceiptId: receipt.id,
    rootTriggerId: receipt.root_trigger_id,
    triggerDepth: Number(receipt.trigger_depth ?? 0),
    ancestorRuleIds: storedAncestors,
  };
}

/**
 * Evaluate and dispatch one automation rule with strict two-phase transaction boundary.
 */
export async function evaluateAndDispatchRule(
  db: typeof sql,
  rule: AutomationRuleRow,
  ctx: DispatchTriggerContext,
  hooks: DispatchHooks = {},
): Promise<DispatchResult> {
  const templateParsed = AutomationRuleTemplateSchema.safeParse(rule.template_json);
  const deliveryFallback: ResolvedDeliveryContext = {
    delivery_batch: ctx.deliveryOverrides?.delivery_batch ?? null,
    object_key: ctx.deliveryOverrides?.object_key ?? null,
    target_asset_id: ctx.deliveryOverrides?.target_asset_id?.toLowerCase() ?? null,
    target_version: canonicalDeliveryVersionKey(ctx.deliveryOverrides?.target_version) ?? ctx.deliveryOverrides?.target_version ?? null,
    check_item_key: ctx.deliveryOverrides?.check_item_key ?? null,
  };

  if (!templateParsed.success) {
    const receipt = await insertNonCreatedReceipt(db, rule, ctx, deliveryFallback, null, {
      outcome: "blocked",
      reasonCode: "template_invalid",
      reasonDetail: "触发规则模板不符合当前契约，按 fail closed 拒绝建单。",
    });
    await advanceRuleScheduleWatermark(db, rule.id, ctx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }

  const template = templateParsed.data;
  const rawDelivery = resolveDeliveryContext(rule, template, ctx);
  // Enrich missing object_key or target_asset_id from active project shared_assets so
  // rules referencing the same asset by UUID vs logical_key align on work_dedupe_key and baseline checks.
  let delivery: ResolvedDeliveryContext = rawDelivery;
  if (rawDelivery.target_asset_id && !rawDelivery.object_key) {
    const [asset] = await db<{ logical_key: string }[]>`
      SELECT logical_key FROM shared_assets
      WHERE id = ${rawDelivery.target_asset_id}::uuid AND project_id = ${rule.project_id}::uuid
      LIMIT 1`;
    if (asset?.logical_key) {
      delivery = { ...rawDelivery, object_key: asset.logical_key };
    }
  } else if (rawDelivery.object_key && !rawDelivery.target_asset_id) {
    const [asset] = await db<{ id: string }[]>`
      SELECT id::text AS id FROM shared_assets
      WHERE project_id = ${rule.project_id}::uuid AND scope_type = 'project'
        AND logical_key = ${rawDelivery.object_key} AND status = 'active'
      LIMIT 1`;
    if (asset?.id) {
      delivery = { ...rawDelivery, target_asset_id: asset.id.toLowerCase() };
    }
  }
  const workDedupeKey = computeWorkDedupeKey(rule.project_id, rule.work_dedupe_mode, delivery);
  const effectiveSourceEventKey = ctx.manualOverride?.clientOverrideKey
    ? `manual:${ctx.manualOverride.clientOverrideKey}`
    : (ctx.sourceEventKey ?? null);
  const effectiveCtx: DispatchTriggerContext = { ...ctx, sourceEventKey: effectiveSourceEventKey };

  // Lost-ack replay check for explicit manual override client key before running external probes.
  if (effectiveCtx.manualOverride?.clientOverrideKey && effectiveSourceEventKey) {
    const [existingManual] = await db<AutomationReceiptRow[]>`
      SELECT * FROM project_automation_receipts
      WHERE rule_id = ${rule.id}::uuid
        AND source_event_key = ${effectiveSourceEventKey}
        AND outcome = 'created'
      ORDER BY created_at ASC LIMIT 1`;
    if (existingManual) {
      return {
        receipt: existingManual,
        canvasId: existingManual.canvas_id,
        jobId: existingManual.job_id,
        idempotentReplay: true,
      };
    }
  }

  // ---------- Phase A: Strictly OUTSIDE PostgreSQL transaction ----------
  if (!rule.enabled && !effectiveCtx.manualOverride) {
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "skipped",
      reasonCode: "rule_disabled",
      reasonDetail: "触发规则当前已停用，跳过本次触发。",
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }

  // Anti-loop & causal chain enforcement (Comment 3 #2).
  if (effectiveCtx.causalOrigin?.fromAutomation) {
    if (!rule.allow_automation_chain) {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "blocked",
        reasonCode: "automation_chain_disabled",
        reasonDetail: "默认禁止自动创建的任务再次触发建单规则；如需串联须显式启用 allow_automation_chain。",
      });
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
    if (effectiveCtx.causalOrigin.ancestorRuleIds.includes(rule.id)) {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "blocked",
        reasonCode: "automation_cycle_detected",
        reasonDetail: `检测到规则因果循环（规则 ${rule.name} 已出现在当前触发链中），已阻断建单。`,
      });
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
    if (effectiveCtx.causalOrigin.triggerDepth >= rule.max_chain_depth) {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "blocked",
        reasonCode: "automation_chain_depth_exceeded",
        reasonDetail: `自动串联深度已达上限（${effectiveCtx.causalOrigin.triggerDepth} / ${rule.max_chain_depth}），已阻断建单。`,
      });
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
  }

  // Precondition evaluation OUTSIDE any PG transaction.
  const preconditionParsed = rule.precondition_json
    ? AutomationPreconditionSchema.safeParse(rule.precondition_json)
    : null;
  if (preconditionParsed && !preconditionParsed.success) {
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "blocked",
      reasonCode: "precondition_invalid",
      reasonDetail: "前置条件配置无效，按 fail closed 跳过建单。",
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }
  const precondition: AutomationPrecondition | null = preconditionParsed?.success ? preconditionParsed.data : null;

  let probeRequiredAssetInputs: Array<{ version_id: string; content_sha256: string; source: "contract_required" }> = [];
  if (precondition?.kind === "external_probe") {
    const probeFn = hooks.externalProbe ?? defaultExternalPreconditionProbe;
    const probeResult = await probeFn({
      projectId: rule.project_id,
      ruleId: rule.id,
      probeKey: precondition.probe_key,
      timeoutMs: precondition.timeout_ms,
      delivery,
    });
    if (!probeResult.ok) {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "skipped",
        reasonCode: probeResult.reasonCode ?? "precondition_probe_failed",
        reasonDetail: probeResult.detail ?? "外部前置探测未满足，按 fail closed 不建单。",
      });
      await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
  } else if (precondition?.kind === "required_shared_assets") {
    const assetsCheck = await checkRequiredSharedAssets(db, rule.project_id, precondition);
    if (!assetsCheck.ok) {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "skipped",
        reasonCode: "precondition_material_missing",
        reasonDetail: `缺少必需共享材料（${assetsCheck.missing.join(", ")}），本次跳过且不占用后续就绪建单资格。`,
      });
      await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
    probeRequiredAssetInputs = assetsCheck.inputs;
  }

  // Real-time project, authorization, runtime image & budget re-verification OUTSIDE tx.
  const [project] = await db`SELECT id, status, config_json FROM projects WHERE id = ${rule.project_id}::uuid`;
  if (!project || project.status !== "active") {
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "skipped",
      reasonCode: "project_archived",
      reasonDetail: "项目不存在或已归档，跳过自动建单。",
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }

  const globalCfg = await globalRules(db);
  const projectQuota = projectJobQuotaFromConfig(project.config_json, globalCfg.maxJobsPerProject);
  if (projectQuota.limit === 0) {
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "blocked",
      reasonCode: "project_dispatch_paused",
      reasonDetail: "项目并发配额已设为 0（暂停派发），按实时状态 fail closed 不建单。",
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }

  const vars: Record<string, string | null> = {
    delivery_batch: delivery.delivery_batch,
    object_key: delivery.object_key,
    target_asset_id: delivery.target_asset_id,
    target_version: delivery.target_version,
    check_item_key: delivery.check_item_key,
    schedule_slot: effectiveCtx.scheduleSlot ? effectiveCtx.scheduleSlot.toISOString() : null,
    rule_name: rule.name,
  };
  const title = renderAutomationTemplate(template.title_template, vars, 200);
  const content = renderAutomationTemplate(template.content_template, vars, 20_000);
  const frozenContract = buildFrozenTaskContract(template.task_contract, delivery);

  const currentProjectRules = await rulesForProject(db, rule.project_id);
  const taskAllowEgress = currentProjectRules.allowEgress && template.allow_egress !== false;

  const preflight = await taskContractPreflight(db, rule.project_id, frozenContract, taskAllowEgress, {
    detailed: true,
    principalId: effectiveCtx.manualOverride ? effectiveCtx.triggeredBy : (rule.updated_by ?? rule.created_by ?? "automation"),
    content,
  });
  const targetAuthorization: TargetAuthorizationSnapshot | undefined = preflight.targetAuthorization;
  if (preflight.blockers.length > 0) {
    const hasTargetAuthBlocker = preflight.blockers.some((b) =>
      b.code.includes("target_authorization") || b.code.includes("write_unverified") || b.code.includes("identity"),
    );
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "blocked",
      reasonCode: hasTargetAuthBlocker ? "target_authorization_denied" : "task_contract_blocked",
      reasonDetail: preflight.blockers.map((b) => `${b.code}: ${b.message}`).join("；").slice(0, 600),
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }

  try {
    const probeSnapshot = await resolveAgentSnapshotForJob(
      db,
      rule.project_id,
      "hub_reason",
      [],
      {
        runtimeProfile: template.runtime_profile ?? null,
        ...(probeRequiredAssetInputs.length > 0 ? { sharedAssetInputs: probeRequiredAssetInputs } : {}),
      },
    );
    const runtimeBlockers = taskContractRuntimeBlockers(frozenContract, probeSnapshot, taskAllowEgress);
    if (runtimeBlockers.length > 0) {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "blocked",
        reasonCode: "task_contract_blocked",
        reasonDetail: runtimeBlockers.map((b) => `${b.code}: ${b.message}`).join("；").slice(0, 600),
      });
      await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
  } catch (error) {
    const mapped = runtimeImageHttpError(error);
    const reasonCode = mapped
      ? "runtime_image_unapproved"
      : isSnapshotUnresolvableError(error)
        ? "snapshot_unresolvable"
        : "runtime_admission_failed";
    const reasonDetail = mapped
      ? String((mapped.body as { error?: unknown }).error ?? "运行时镜像未准入或已停用")
      : error instanceof Error
        ? error.message.slice(0, 400)
        : "角色快照或镜像重验失败";
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "blocked",
      reasonCode,
      reasonDetail,
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
  }

  let inheritedEnvironment: { software?: string; version?: string } | null = null;
  if (template.environment === undefined) {
    const envLookup = await readProjectEnvironment(db, rule.project_id);
    if (envLookup.state === "unavailable") {
      const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
        outcome: "blocked",
        reasonCode: "project_environment_unavailable",
        reasonDetail: "项目默认目标环境读取失败，按 fail closed 拒绝建单。",
      });
      await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
      return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
    }
    if (envLookup.state === "configured") inheritedEnvironment = envLookup.value;
  }

  // ---------- Phase B: Single PostgreSQL transaction (lock + recheck + dedup + Canvas + Job + Receipt) ----------
  try {
    const txResult = await db.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof sql;
      const [lockedRule] = await tx<AutomationRuleRow[]>`
        SELECT * FROM project_automation_rules WHERE id = ${rule.id}::uuid FOR UPDATE`;
      if (!lockedRule) {
        const receipt = await insertNonCreatedReceipt(tx, rule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "skipped",
          reasonCode: "rule_deleted",
          reasonDetail: "事务内复核发现触发规则已被删除，跳过本次建单。",
          detachedRule: true,
        });
        return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
      }
      if (new Date(lockedRule.updated_at).getTime() !== new Date(rule.updated_at).getTime()) {
        const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "skipped",
          reasonCode: "rule_modified_concurrently",
          reasonDetail: "事务内复核发现规则在预检期间已被修改，已取消本次建单以防旧模板绕过实时校验。",
        });
        return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
      }
      if (!lockedRule.enabled && !effectiveCtx.manualOverride) {
        const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "skipped",
          reasonCode: "rule_disabled",
          reasonDetail: "事务内复核发现规则已停用，跳过建单。",
        });
        await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
        return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
      }

      const [freshProject] = await tx`SELECT id, status, config_json FROM projects WHERE id = ${lockedRule.project_id}::uuid`;
      if (!freshProject || freshProject.status !== "active") {
        const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "skipped",
          reasonCode: "project_archived",
          reasonDetail: "事务内复核发现项目已归档，跳过建单。",
        });
        await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
        return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
      }

      const freshGlobal = await globalRules(tx);
      const freshQuota = projectJobQuotaFromConfig(freshProject.config_json, freshGlobal.maxJobsPerProject);
      if (freshQuota.limit === 0) {
        const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "blocked",
          reasonCode: "project_dispatch_paused",
          reasonDetail: "事务内复核发现项目派发已暂停，拒绝建单。",
        });
        await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
        return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
      }

      // Re-verify declarative shared asset material precondition inside the locked tx.
      let txRequiredAssetInputs: Array<{ version_id: string; content_sha256: string; source: "contract_required" }> = [];
      if (precondition?.kind === "required_shared_assets") {
        const inTxCheck = await checkRequiredSharedAssets(tx, lockedRule.project_id, precondition);
        if (!inTxCheck.ok) {
          const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
            outcome: "skipped",
            reasonCode: "precondition_material_missing",
            reasonDetail: `事务内复核缺少必需共享材料（${inTxCheck.missing.join(", ")}），本次跳过。`,
          });
          await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
          return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
        }
        txRequiredAssetInputs = inTxCheck.inputs;
      }

      // Check existing created receipt (dedup / lost-ack replay).
      const duplicateHit = await findExistingCreatedReceiptInTx(tx, lockedRule, effectiveCtx, delivery, workDedupeKey);
      if (duplicateHit) {
        if (effectiveCtx.manualOverride?.clientOverrideKey) {
          return {
            receipt: duplicateHit.receipt,
            canvasId: duplicateHit.receipt.canvas_id,
            jobId: duplicateHit.receipt.job_id,
            idempotentReplay: true,
          };
        }
        const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "deduplicated",
          reasonCode: duplicateHit.reasonCode,
          reasonDetail: duplicateHit.reasonDetail,
          canvasId: duplicateHit.receipt.canvas_id,
          jobId: duplicateHit.receipt.job_id,
          reusedReceiptId: duplicateHit.receipt.id,
        });
        await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
        return {
          receipt,
          canvasId: duplicateHit.receipt.canvas_id,
          jobId: duplicateHit.receipt.job_id,
          idempotentReplay: true,
        };
      }

      // Enforce per-rule dispatch window budget & causal-chain total dispatch cap.
      const windowSince = new Date(Date.now() - lockedRule.dispatch_window_seconds * 1000).toISOString();
      const [windowStats] = await tx<{ cnt: number }[]>`
        SELECT COUNT(*)::int AS cnt FROM project_automation_receipts
        WHERE rule_id = ${lockedRule.id}::uuid
          AND outcome = 'created'
          AND created_at >= ${windowSince}::timestamptz`;
      if (Number(windowStats?.cnt ?? 0) >= lockedRule.max_dispatches_per_window && !effectiveCtx.manualOverride) {
        const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
          outcome: "blocked",
          reasonCode: "automation_dispatch_budget_exceeded",
          reasonDetail: `规则窗口建单配额已耗尽（${windowStats?.cnt ?? 0} / ${lockedRule.max_dispatches_per_window}），已阻断建单。`,
        });
        await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
        return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
      }

      if (effectiveCtx.causalOrigin?.fromAutomation && effectiveCtx.causalOrigin.rootTriggerId) {
        const maxChainDispatches = Math.min(lockedRule.max_dispatches_per_window, lockedRule.max_chain_depth * 2);
        const [chainStats] = await tx<{ cnt: number }[]>`
          SELECT COUNT(*)::int AS cnt FROM project_automation_receipts
          WHERE root_trigger_id = ${effectiveCtx.causalOrigin.rootTriggerId}::uuid
            AND outcome = 'created'`;
        if (Number(chainStats?.cnt ?? 0) >= maxChainDispatches) {
          const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
            outcome: "blocked",
            reasonCode: "automation_dispatch_budget_exceeded",
            reasonDetail: `因果链累计建单数已达上限（${chainStats?.cnt ?? 0} / ${maxChainDispatches}），已阻断串联建单。`,
          });
          return { receipt, canvasId: null, jobId: null, idempotentReplay: false };
        }
      }

      // Compute manual override sequence atomically under the rule lock.
      let manualOverrideSeq = 0;
      if (effectiveCtx.manualOverride) {
        const [seqRow] = await tx<{ next_seq: number }[]>`
          SELECT COALESCE(MAX(manual_override_seq), 0)::int + 1 AS next_seq
          FROM project_automation_receipts
          WHERE rule_id = ${lockedRule.id}::uuid`;
        manualOverrideSeq = Number(seqRow?.next_seq ?? 1);
      }

      const receiptId = randomUUID();
      const origin = effectiveCtx.causalOrigin;
      const rootTriggerId = origin?.rootTriggerId ?? receiptId;
      const triggerDepth = origin?.fromAutomation ? origin.triggerDepth + 1 : 0;
      const ancestorRuleIds = origin?.fromAutomation
        ? [...new Set([...origin.ancestorRuleIds, lockedRule.id])]
        : [lockedRule.id];

      const triggerProvenance = {
        kind: "automation_rule",
        receipt_id: receiptId,
        rule_id: lockedRule.id,
        rule_name: lockedRule.name,
        trigger_kind: effectiveCtx.triggerKind,
        schedule_slot: effectiveCtx.scheduleSlot ? effectiveCtx.scheduleSlot.toISOString() : null,
        source_event_key: effectiveCtx.sourceEventKey ?? null,
        root_trigger_id: rootTriggerId,
        parent_receipt_id: origin?.parentReceiptId ?? null,
        trigger_depth: triggerDepth,
        ancestor_rule_ids: ancestorRuleIds,
        manual_override_seq: manualOverrideSeq,
      };

      const creationTarget: Record<string, unknown> = {
        title,
        content,
        goal: content,
        kind: "standard",
        task_contract: frozenContract,
        ...(template.allow_egress !== undefined ? { network_policy: { allow_egress: template.allow_egress } } : {}),
        ...(template.environment !== undefined
          ? { target_environment: template.environment }
          : inheritedEnvironment
            ? { target_environment: inheritedEnvironment }
            : {}),
        ...(template.runtime_profile !== undefined ? { runtime_profile: template.runtime_profile } : {}),
        automation_origin: triggerProvenance,
      };

      // Atomic creation inside SAVEPOINT so a concurrent 23505 on shared_work_created_uniq
      // cleanly rolls back BOTH canvas and entry job, then records a deduplicated receipt.
      try {
        const created = await txRaw.savepoint(async (spRaw) => {
          const sp = spRaw as unknown as Tx;
          const spSql = spRaw as unknown as typeof sql;
          const canvasId = await ensureCanvasForTaskInTransaction(sp, {
            projectId: lockedRule.project_id,
            title,
            target: creationTarget,
            triggerSource: "automation_rule",
            triggerEventId: receiptId,
            triggerPayload: triggerProvenance,
          });
          if (hooks.afterCanvasCreated) {
            await hooks.afterCanvasCreated(canvasId, sp);
          }
          const prepared = await createJobInTransaction(sp, {
            projectId: lockedRule.project_id,
            canvasId,
            type: "hub_reason",
            ingressKey: `automation:${receiptId}`,
            runtimeProfile: template.runtime_profile ?? null,
            ...(txRequiredAssetInputs.length > 0 ? { sharedAssetInputs: txRequiredAssetInputs } : {}),
            payload: {
              title,
              content,
              goal: content,
              trigger: triggerProvenance,
            },
            targetAuthorization,
          });
          const jobId = String(prepared.created.id);
          const [receipt] = await spSql<AutomationReceiptRow[]>`
            INSERT INTO project_automation_receipts (
              id, project_id, rule_id, rule_name_snapshot, trigger_kind, outcome,
              reason_code, reason_detail, schedule_slot, source_event_key,
              delivery_batch, object_key, target_asset_id, target_version, check_item_key,
              work_dedupe_key, manual_override_seq, manual_override_reason, triggered_by,
              root_trigger_id, parent_receipt_id, trigger_depth, ancestor_rule_ids,
              canvas_id, job_id, source_payload_json
            ) VALUES (
              ${receiptId}::uuid,
              ${lockedRule.project_id}::uuid,
              ${lockedRule.id}::uuid,
              ${lockedRule.name},
              ${effectiveCtx.triggerKind},
              'created',
              NULL,
              NULL,
              ${effectiveCtx.scheduleSlot ? effectiveCtx.scheduleSlot.toISOString() : null},
              ${effectiveCtx.sourceEventKey ?? null},
              ${delivery.delivery_batch},
              ${delivery.object_key},
              ${delivery.target_asset_id},
              ${delivery.target_version},
              ${delivery.check_item_key},
              ${workDedupeKey},
              ${manualOverrideSeq},
              ${effectiveCtx.manualOverride?.reason ?? null},
              ${effectiveCtx.triggeredBy},
              ${rootTriggerId}::uuid,
              ${origin?.parentReceiptId ?? null},
              ${triggerDepth},
              ${spSql.json(ancestorRuleIds as never)},
              ${canvasId},
              ${jobId}::uuid,
              ${spSql.json((effectiveCtx.sourcePayload ?? {}) as never)}
            )
            RETURNING *`;
          return { receipt, canvasId, jobId };
        });

        await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
        return {
          receipt: created.receipt,
          canvasId: created.canvasId,
          jobId: created.jobId,
          idempotentReplay: false,
        };
      } catch (err: unknown) {
        const pgCode = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "";
        if (pgCode === "23505") {
          const winner = await findExistingCreatedReceiptInTx(tx, lockedRule, effectiveCtx, delivery, workDedupeKey);
          if (winner) {
            if (effectiveCtx.manualOverride?.clientOverrideKey) {
              return {
                receipt: winner.receipt,
                canvasId: winner.receipt.canvas_id,
                jobId: winner.receipt.job_id,
                idempotentReplay: true,
              };
            }
            const receipt = await insertNonCreatedReceipt(tx, lockedRule, effectiveCtx, delivery, workDedupeKey, {
              outcome: "deduplicated",
              reasonCode: winner.reasonCode,
              reasonDetail: winner.reasonDetail,
              canvasId: winner.receipt.canvas_id,
              jobId: winner.receipt.job_id,
              reusedReceiptId: winner.receipt.id,
            });
            await advanceRuleScheduleWatermark(tx, lockedRule.id, effectiveCtx.advanceSchedule);
            return {
              receipt,
              canvasId: winner.receipt.canvas_id,
              jobId: winner.receipt.job_id,
              idempotentReplay: true,
            };
          }
        }
        throw err;
      }
    });

    if (txResult.receipt.outcome === "created" && txResult.canvasId && txResult.jobId) {
      void recordSystemAudit({
        action: "automation.rule.dispatched",
        projectId: rule.project_id,
        resourceType: "project_automation_rule",
        resourceId: rule.id,
        after: {
          receipt_id: txResult.receipt.id,
          canvas_id: txResult.canvasId,
          job_id: txResult.jobId,
          trigger_kind: effectiveCtx.triggerKind,
          delivery,
          manual_override_seq: txResult.receipt.manual_override_seq,
        },
      });
    }
    return txResult;
  } catch (error) {
    // Non-dedup failure inside the atomic creation tx rolled back Canvas, Job, and created receipt.
    // Record an observable immutable 'failed' receipt in a fresh transaction (does NOT occupy dedup slot).
    const detail = error instanceof Error ? error.message.slice(0, 400) : "atomic_dispatch_failed";
    const receipt = await insertNonCreatedReceipt(db, rule, effectiveCtx, delivery, workDedupeKey, {
      outcome: "failed",
      reasonCode: "atomic_dispatch_failed",
      reasonDetail: `同事务建单已回滚（未留孤立画布）：${detail}`,
    });
    await advanceRuleScheduleWatermark(db, rule.id, effectiveCtx.advanceSchedule);
    throw Object.assign(error instanceof Error ? error : new Error(detail), {
      automationFailureReceipt: receipt,
    });
  }
}
