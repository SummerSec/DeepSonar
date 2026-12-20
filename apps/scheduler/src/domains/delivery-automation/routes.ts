/**
 * HTTP routes for project delivery automation rules, immutable receipts,
 * and strictly read-only baseline delivery summaries (#1689).
 */

import type { FastifyInstance } from "fastify";
import {
  CreateAutomationRuleBodySchema,
  ManualTriggerAutomationRuleBodySchema,
  PatchAutomationRuleBodySchema,
  normalizeTaskContract,
} from "@deepsonar/shared-types";
import { audit } from "../../audit.js";
import { actorHasScope, type Actor } from "../../auth.js";
import { sql } from "../../db.js";
import { PROJECT_MISMATCH, isUuid } from "../../project-scope.js";
import { assertValidTimeZone, nextCronOccurrence, parseCronExpression } from "./cron.js";
import { evaluateAndDispatchRule, type AutomationRuleRow } from "./dispatch.js";
import { readDeliverySummary, type DeliverySummarySourcePermissions } from "./summary-store.js";
import { notifyAutomationWake } from "./worker.js";

function actorIdentity(req: { actor?: { id?: string | null; name?: string | null } }): string {
  return req.actor?.name ?? req.actor?.id ?? "operator";
}

function summaryPermissionsForActor(actor: Actor | undefined): DeliverySummarySourcePermissions {
  if (!actor) {
    return {
      canReadProjects: false,
      canReadAssets: false,
      canReadFindings: false,
      canReadPlatformClaims: false,
      canReadPlatformAdmin: false,
    };
  }
  const isProjectScoped = Boolean(actor.projectId);
  return {
    canReadProjects: actorHasScope(actor, "projects:read"),
    canReadAssets: actorHasScope(actor, "assets:read"),
    canReadFindings: actorHasScope(actor, "findings:read"),
    canReadPlatformClaims: !isProjectScoped && actorHasScope(actor, "tasks:read"),
    canReadPlatformAdmin: !isProjectScoped && actorHasScope(actor, "admin"),
  };
}

function projectRuleRow(row: AutomationRuleRow & {
  created_receipts?: number;
  deduplicated_receipts?: number;
  skipped_receipts?: number;
  blocked_receipts?: number;
  last_receipt_at?: string | Date | null;
}) {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    trigger_kind: row.trigger_kind,
    cron_expr: row.cron_expr,
    timezone: row.timezone,
    misfire_grace_seconds: Number(row.misfire_grace_seconds),
    next_fire_at: row.next_fire_at ? new Date(row.next_fire_at).toISOString() : null,
    last_evaluated_slot_at: row.last_evaluated_slot_at ? new Date(row.last_evaluated_slot_at).toISOString() : null,
    event_type: row.event_type,
    event_filter: row.event_filter_json ?? {},
    work_dedupe_mode: row.work_dedupe_mode,
    allow_automation_chain: Boolean(row.allow_automation_chain),
    max_chain_depth: Number(row.max_chain_depth),
    max_dispatches_per_window: Number(row.max_dispatches_per_window),
    dispatch_window_seconds: Number(row.dispatch_window_seconds),
    precondition: row.precondition_json ?? null,
    template: row.template_json,
    created_by: row.created_by,
    updated_by: row.updated_by,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    stats: {
      created: Number(row.created_receipts ?? 0),
      deduplicated: Number(row.deduplicated_receipts ?? 0),
      skipped: Number(row.skipped_receipts ?? 0),
      blocked: Number(row.blocked_receipts ?? 0),
      last_receipt_at: row.last_receipt_at ? new Date(row.last_receipt_at).toISOString() : null,
    },
  };
}

export function registerDeliveryAutomationRoutes(app: FastifyInstance): void {
  // ---------- Phase 1: Project Automation Rules ----------
  app.get("/projects/:id/automation-rules", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    const [project] = await sql`SELECT id FROM projects WHERE id = ${id}::uuid`;
    if (!project) return reply.code(404).send({ error: "project not found" });

    const rows = await sql<(AutomationRuleRow & {
      created_receipts: number;
      deduplicated_receipts: number;
      skipped_receipts: number;
      blocked_receipts: number;
      last_receipt_at: string | Date | null;
    })[]>`
      SELECT r.*,
        COALESCE(s.created_receipts, 0)::int AS created_receipts,
        COALESCE(s.deduplicated_receipts, 0)::int AS deduplicated_receipts,
        COALESCE(s.skipped_receipts, 0)::int AS skipped_receipts,
        COALESCE(s.blocked_receipts, 0)::int AS blocked_receipts,
        s.last_receipt_at
      FROM project_automation_rules r
      LEFT JOIN LATERAL (
        SELECT
          COUNT(*) FILTER (WHERE outcome = 'created')::int AS created_receipts,
          COUNT(*) FILTER (WHERE outcome = 'deduplicated')::int AS deduplicated_receipts,
          COUNT(*) FILTER (WHERE outcome IN ('skipped', 'missed_slot'))::int AS skipped_receipts,
          COUNT(*) FILTER (WHERE outcome IN ('blocked', 'failed'))::int AS blocked_receipts,
          MAX(created_at) AS last_receipt_at
        FROM project_automation_receipts
        WHERE rule_id = r.id
      ) s ON true
      WHERE r.project_id = ${id}::uuid
      ORDER BY r.created_at DESC, r.id DESC`;

    return { items: rows.map(projectRuleRow) };
  });

  app.post("/projects/:id/automation-rules", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    const body = CreateAutomationRuleBodySchema.parse(req.body);
    const [project] = await sql`SELECT id, status FROM projects WHERE id = ${id}::uuid`;
    if (!project) return reply.code(404).send({ error: "project not found" });
    if (project.status !== "active") {
      return reply.code(409).send({ error: "项目已归档，不能创建触发规则" });
    }

    let cronExpr: string | null = null;
    let timezone: string | null = null;
    let nextFireAt: string | null = null;
    const now = new Date();
    if (body.trigger_kind === "schedule") {
      try {
        cronExpr = body.cron_expr!.trim();
        parseCronExpression(cronExpr);
        timezone = assertValidTimeZone(body.timezone ?? "Asia/Shanghai");
        nextFireAt = body.enabled ? nextCronOccurrence(cronExpr, timezone, now).toISOString() : null;
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "cron 配置无效" });
      }
    }

    const normalizedTemplate = {
      ...body.template,
      task_contract: normalizeTaskContract(body.template.task_contract),
    };
    const actor = actorIdentity(req);
    const [created] = await sql<AutomationRuleRow[]>`
      INSERT INTO project_automation_rules (
        project_id, name, description, enabled, trigger_kind,
        cron_expr, timezone, misfire_grace_seconds, next_fire_at, last_evaluated_slot_at,
        event_type, event_filter_json, work_dedupe_mode, allow_automation_chain,
        max_chain_depth, max_dispatches_per_window, dispatch_window_seconds,
        precondition_json, template_json, created_by, updated_by
      ) VALUES (
        ${id}::uuid,
        ${body.name},
        ${body.description},
        ${body.enabled},
        ${body.trigger_kind},
        ${cronExpr},
        ${timezone},
        ${body.misfire_grace_seconds},
        ${nextFireAt},
        ${body.trigger_kind === "schedule" ? now.toISOString() : null},
        ${body.trigger_kind === "event" ? body.event_type! : null},
        ${sql.json((body.event_filter ?? {}) as never)},
        ${body.work_dedupe_mode},
        ${body.allow_automation_chain},
        ${body.max_chain_depth},
        ${body.max_dispatches_per_window},
        ${body.dispatch_window_seconds},
        ${body.precondition ? sql.json(body.precondition as never) : null},
        ${sql.json(normalizedTemplate as never)},
        ${actor},
        ${actor}
      )
      RETURNING *`;

    await audit(req, {
      action: "automation_rule.create",
      resourceType: "project_automation_rule",
      resourceId: created.id,
      projectId: id,
      after: {
        name: created.name,
        trigger_kind: created.trigger_kind,
        enabled: created.enabled,
        work_dedupe_mode: created.work_dedupe_mode,
        allow_automation_chain: created.allow_automation_chain,
      },
    });
    if (created.enabled) void notifyAutomationWake();
    return reply.code(201).send(projectRuleRow(created));
  });

  app.patch("/projects/:id/automation-rules/:ruleId", async (req, reply) => {
    const { id, ruleId } = req.params as { id: string; ruleId: string };
    if (!isUuid(id) || !isUuid(ruleId)) {
      return reply.code(400).send({ error: "invalid id", error_code: "INVALID_ID" });
    }
    const body = PatchAutomationRuleBodySchema.parse(req.body);
    const [existing] = await sql<AutomationRuleRow[]>`
      SELECT * FROM project_automation_rules
      WHERE id = ${ruleId}::uuid AND project_id = ${id}::uuid`;
    if (!existing) return reply.code(404).send({ error: "automation rule not found" });

    if (existing.trigger_kind === "schedule" && body.event_type !== undefined) {
      return reply.code(400).send({ error: "周期触发规则不得设置 event_type" });
    }
    if (existing.trigger_kind === "event" && body.cron_expr !== undefined) {
      return reply.code(400).send({ error: "事件触发规则不得设置 cron_expr" });
    }

    const nextEnabled = body.enabled ?? existing.enabled;
    let nextCron = existing.cron_expr;
    let nextTimezone = existing.timezone;
    let nextFireAt: string | null = existing.next_fire_at ? new Date(existing.next_fire_at).toISOString() : null;
    let nextLastEval: string | null = existing.last_evaluated_slot_at
      ? new Date(existing.last_evaluated_slot_at).toISOString()
      : null;

    if (existing.trigger_kind === "schedule") {
      try {
        nextCron = body.cron_expr !== undefined ? body.cron_expr.trim() : existing.cron_expr!;
        parseCronExpression(nextCron);
        nextTimezone = assertValidTimeZone(body.timezone ?? existing.timezone ?? "Asia/Shanghai");
        const now = new Date();
        if (!nextEnabled) {
          nextFireAt = null;
        } else if (
          body.cron_expr !== undefined
          || body.timezone !== undefined
          || (!existing.enabled && nextEnabled)
          || !nextFireAt
        ) {
          nextFireAt = nextCronOccurrence(nextCron, nextTimezone, now).toISOString();
          nextLastEval = now.toISOString();
        }
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "cron 配置无效" });
      }
    }

    const nextTemplate = body.template
      ? { ...body.template, task_contract: normalizeTaskContract(body.template.task_contract) }
      : existing.template_json;
    const nextPrecondition = body.precondition === undefined ? existing.precondition_json : body.precondition;
    const actor = actorIdentity(req);

    const [updated] = await sql<AutomationRuleRow[]>`
      UPDATE project_automation_rules
      SET name = ${body.name ?? existing.name},
          description = ${body.description ?? existing.description},
          enabled = ${nextEnabled},
          cron_expr = ${nextCron},
          timezone = ${nextTimezone},
          misfire_grace_seconds = ${body.misfire_grace_seconds ?? existing.misfire_grace_seconds},
          next_fire_at = ${nextFireAt},
          last_evaluated_slot_at = ${nextLastEval},
          event_type = ${body.event_type ?? existing.event_type},
          event_filter_json = ${sql.json((body.event_filter ?? existing.event_filter_json ?? {}) as never)},
          work_dedupe_mode = ${body.work_dedupe_mode ?? existing.work_dedupe_mode},
          allow_automation_chain = ${body.allow_automation_chain ?? existing.allow_automation_chain},
          max_chain_depth = ${body.max_chain_depth ?? existing.max_chain_depth},
          max_dispatches_per_window = ${body.max_dispatches_per_window ?? existing.max_dispatches_per_window},
          dispatch_window_seconds = ${body.dispatch_window_seconds ?? existing.dispatch_window_seconds},
          precondition_json = ${nextPrecondition ? sql.json(nextPrecondition as never) : null},
          template_json = ${sql.json(nextTemplate as never)},
          updated_by = ${actor},
          updated_at = now()
      WHERE id = ${ruleId}::uuid AND project_id = ${id}::uuid
      RETURNING *`;

    await audit(req, {
      action: "automation_rule.update",
      resourceType: "project_automation_rule",
      resourceId: ruleId,
      projectId: id,
      after: { enabled: updated.enabled, name: updated.name, next_fire_at: updated.next_fire_at },
    });
    void notifyAutomationWake();
    return projectRuleRow(updated);
  });

  app.delete("/projects/:id/automation-rules/:ruleId", async (req, reply) => {
    const { id, ruleId } = req.params as { id: string; ruleId: string };
    if (!isUuid(id) || !isUuid(ruleId)) {
      return reply.code(400).send({ error: "invalid id", error_code: "INVALID_ID" });
    }
    const [deleted] = await sql<{ id: string; name: string }[]>`
      DELETE FROM project_automation_rules
      WHERE id = ${ruleId}::uuid AND project_id = ${id}::uuid
      RETURNING id, name`;
    if (!deleted) return reply.code(404).send({ error: "automation rule not found" });

    await audit(req, {
      action: "automation_rule.delete",
      resourceType: "project_automation_rule",
      resourceId: ruleId,
      projectId: id,
      after: { name: deleted.name, receipts_preserved: true },
    });
    void notifyAutomationWake();
    return { deleted: true, id: deleted.id, receipts_preserved: true };
  });

  // Explicit manual override trigger (Comment 1 #2: preserves immutable history, avoids permanent lock-out).
  app.post("/projects/:id/automation-rules/:ruleId/trigger", async (req, reply) => {
    const { id, ruleId } = req.params as { id: string; ruleId: string };
    if (!isUuid(id) || !isUuid(ruleId)) {
      return reply.code(400).send({ error: "invalid id", error_code: "INVALID_ID" });
    }
    const body = ManualTriggerAutomationRuleBodySchema.parse(req.body);
    const [rule] = await sql<AutomationRuleRow[]>`
      SELECT * FROM project_automation_rules
      WHERE id = ${ruleId}::uuid AND project_id = ${id}::uuid`;
    if (!rule) return reply.code(404).send({ error: "automation rule not found" });

    try {
      const result = await evaluateAndDispatchRule(sql, rule, {
        triggerKind: "manual_override",
        triggeredBy: actorIdentity(req),
        manualOverride: {
          reason: body.reason,
          clientOverrideKey: body.client_override_key ?? null,
        },
        deliveryOverrides: {
          ...(body.delivery_batch ? { delivery_batch: body.delivery_batch } : {}),
          ...(body.object_key ? { object_key: body.object_key } : {}),
          ...(body.target_asset_id ? { target_asset_id: body.target_asset_id } : {}),
          ...(body.target_version ? { target_version: body.target_version } : {}),
          ...(body.check_item_key ? { check_item_key: body.check_item_key } : {}),
        },
        sourcePayload: {
          manual_override_reason: body.reason,
          ...(body.client_override_key ? { client_override_key: body.client_override_key } : {}),
        },
      });
      const statusCode = result.receipt.outcome === "created"
        ? (result.idempotentReplay ? 200 : 201)
        : 200;
      return reply.code(statusCode).send({
        receipt: result.receipt,
        canvas_id: result.canvasId,
        job_id: result.jobId,
        idempotent_replay: result.idempotentReplay,
      });
    } catch (error) {
      const receipt = (error as { automationFailureReceipt?: unknown })?.automationFailureReceipt ?? null;
      return reply.code(500).send({
        error: error instanceof Error ? error.message : "manual trigger failed",
        receipt,
      });
    }
  });

  app.get("/projects/:id/automation-receipts", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    const query = (req.query ?? {}) as {
      rule_id?: string;
      outcome?: string;
      trigger_kind?: string;
      delivery_batch?: string;
      limit?: string;
    };
    if (query.rule_id && !isUuid(query.rule_id)) {
      return reply.code(400).send({ error: "invalid rule_id", error_code: "INVALID_ID" });
    }
    const [project] = await sql`SELECT id FROM projects WHERE id = ${id}::uuid`;
    if (!project) return reply.code(404).send({ error: "project not found" });

    const limit = Math.min(Math.max(1, Number.parseInt(query.limit ?? "50", 10) || 50), 200);
    const rows = await sql`
      SELECT * FROM project_automation_receipts
      WHERE project_id = ${id}::uuid
        AND (${query.rule_id ?? null}::uuid IS NULL OR rule_id = ${query.rule_id ?? null}::uuid)
        AND (${query.outcome ?? null}::text IS NULL OR outcome = ${query.outcome ?? null}::text)
        AND (${query.trigger_kind ?? null}::text IS NULL OR trigger_kind = ${query.trigger_kind ?? null}::text)
        AND (${query.delivery_batch ?? null}::text IS NULL OR delivery_batch = ${query.delivery_batch ?? null}::text)
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit + 1}`;

    return {
      items: rows.slice(0, limit),
      truncated: rows.length > limit,
    };
  });

  // ---------- Phase 2: Read-Only Delivery Summary & Shared Blocker Aggregation ----------
  app.get("/projects/:id/delivery-summary", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    const query = (req.query ?? {}) as {
      delivery_batch?: string;
      baseline_status?: string;
      delivery_verdict?: string;
      search?: string;
      limit?: string;
    };
    const [project] = await sql`SELECT id FROM projects WHERE id = ${id}::uuid`;
    if (!project) return reply.code(404).send({ error: "project not found" });

    const res = await readDeliverySummary(sql, {
      actorProjectId: req.actor?.projectId ?? null,
      actorPermissions: summaryPermissionsForActor(req.actor),
      requestedProjectId: id,
      deliveryBatch: query.delivery_batch ?? null,
      baselineStatus: query.baseline_status ?? null,
      deliveryVerdict: query.delivery_verdict ?? null,
      search: query.search ?? null,
      limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
    });
    if (!res.ok) {
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    return res.summary;
  });

  app.get("/delivery-summary", async (req, reply) => {
    const query = (req.query ?? {}) as {
      project_id?: string;
      delivery_batch?: string;
      baseline_status?: string;
      delivery_verdict?: string;
      search?: string;
      limit?: string;
    };
    if (query.project_id && !isUuid(query.project_id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const res = await readDeliverySummary(sql, {
      actorProjectId: req.actor?.projectId ?? null,
      actorPermissions: summaryPermissionsForActor(req.actor),
      requestedProjectId: query.project_id ?? null,
      deliveryBatch: query.delivery_batch ?? null,
      baselineStatus: query.baseline_status ?? null,
      deliveryVerdict: query.delivery_verdict ?? null,
      search: query.search ?? null,
      limit: query.limit ? Number.parseInt(query.limit, 10) : undefined,
    });
    if (!res.ok) {
      return reply.code(403).send({ error: "project mismatch", error_code: PROJECT_MISMATCH });
    }
    return res.summary;
  });
}
