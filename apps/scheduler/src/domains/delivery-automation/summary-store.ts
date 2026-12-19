/**
 * Strictly read-only PostgreSQL projection for project/global delivery summaries (#1689 Phase 2).
 *
 * Guarantees:
 *  - Only SELECT queries: zero writes to canvases, jobs, artifacts, task_reports, or Plan v2.
 *  - Enforces project-scope.ts actor isolation directly in SQL WHERE clauses (no cross-actor cache).
 *  - Loads real independent goal reviews via loadTaskGoalReviews, task.result artifacts,
 *    report_asset_citations, job_shared_asset_versions, findings, jobs, and platform blocker states.
 */

import {
  deriveTaskGoalCriteria,
  normalizeTaskContract,
  type DeliveryCitationEvidence,
  type DeliverySummaryItem,
  type DeliverySummaryResponse,
} from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { PROJECT_MISMATCH, resolveActorProjectId } from "../../project-scope.js";
import { loadTaskGoalReviews } from "../../task-goal-review.js";
import { readPlatformClaimsControl } from "../platform-claims/store.js";
import { readPersistedPlanObjective } from "../plan-protocol/objective.js";
import { readTaskExecutionControl } from "../../task-execution-control.js";
import { openSandboxServerStatus } from "../../opensandbox-health.js";
import { openSandboxCreateCircuitStatus } from "../../opensandbox-create-circuit.js";
import { openSandboxUploadCircuitStatus } from "../../opensandbox-upload-circuit.js";
import { hostDiskPressureStatus } from "../../host-disk.js";
import {
  aggregateSharedPlatformBlockers,
  evaluateTaskBaselineStatus,
  evaluateTaskDeliveryVerdict,
  type CatalogAssetSnapshot,
  type ExpectedBaselineInput,
  type PlatformStateSnapshot,
  type TaskBlockerInput,
  type TaskResultSummaryInput,
} from "./summary-model.js";

export interface DeliverySummarySourcePermissions {
  canReadProjects: boolean;
  canReadAssets: boolean;
  canReadFindings: boolean;
  canReadPlatformClaims: boolean;
  canReadPlatformAdmin: boolean;
}

export interface DeliverySummaryQueryOptions {
  actorProjectId: string | null | undefined;
  actorPermissions: DeliverySummarySourcePermissions;
  requestedProjectId?: string | null;
  deliveryBatch?: string | null;
  baselineStatus?: string | null;
  deliveryVerdict?: string | null;
  search?: string | null;
  limit?: number;
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asTrimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function extractExpectedBaseline(targetJson: unknown): {
  expected: ExpectedBaselineInput;
  deliveryBatch: string | null;
  checkItemKey: string | null;
  expectedCriteriaIds: string[];
} {
  const target = asObj(targetJson);
  const rawContract = target.task_contract;
  let expectedCriteriaIds: string[] = [];
  if (rawContract && typeof rawContract === "object" && !Array.isArray(rawContract)) {
    try {
      const normalized = normalizeTaskContract(rawContract);
      expectedCriteriaIds = deriveTaskGoalCriteria(normalized).map((c) => c.id);
    } catch {
      expectedCriteriaIds = [];
    }
    const c = rawContract as Record<string, unknown>;
    const delivery = asObj(c.delivery);
    const deliveryBatch = asTrimmed(delivery.delivery_batch);
    const objectKey = asTrimmed(delivery.object_key);
    const targetAssetId = asTrimmed(delivery.target_asset_id)?.toLowerCase() ?? null;
    const targetVersion = asTrimmed(delivery.target_version);
    const checkItemKey = asTrimmed(delivery.check_item_key);
    if (targetVersion || targetAssetId || objectKey) {
      return {
        expected: {
          declared: Boolean(targetVersion),
          target_asset_id: targetAssetId,
          object_key: objectKey,
          target_version: targetVersion,
          source: "task_contract_delivery",
        },
        deliveryBatch,
        checkItemKey,
        expectedCriteriaIds,
      };
    }
    const legacyBaseline = asTrimmed(c.baseline);
    if (legacyBaseline) {
      return {
        expected: {
          declared: true,
          target_asset_id: null,
          object_key: null,
          target_version: legacyBaseline,
          source: "task_contract_baseline",
        },
        deliveryBatch,
        checkItemKey,
        expectedCriteriaIds,
      };
    }
    return {
      expected: { declared: false, target_asset_id: null, object_key: null, target_version: null, source: "none" },
      deliveryBatch,
      checkItemKey,
      expectedCriteriaIds,
    };
  }
  return {
    expected: { declared: false, target_asset_id: null, object_key: null, target_version: null, source: "none" },
    deliveryBatch: null,
    checkItemKey: null,
    expectedCriteriaIds: [],
  };
}

export async function readDeliverySummary(
  db: typeof sql,
  options: DeliverySummaryQueryOptions,
): Promise<{ ok: true; summary: DeliverySummaryResponse } | { ok: false; errorCode: typeof PROJECT_MISMATCH }> {
  const scope = resolveActorProjectId(options.actorProjectId, options.requestedProjectId);
  if (!scope.ok) return { ok: false, errorCode: scope.error_code };

  const scopedProjectId = scope.projectId;
  const perms = options.actorPermissions;
  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
  const requestedBatch = asTrimmed(options.deliveryBatch);

  // 1. Load authorized canvases (pushing delivery_batch filter into SQL before LIMIT) & distinct batches.
  // Only expose projects.name when caller holds projects:read; otherwise project_name falls back to project_id.
  const [canvasRows, batchRows] = await Promise.all([
    db<{
      id: string;
      project_id: string;
      project_name: string;
      title: string;
      status: string;
      target_json: unknown;
      trigger_source: string | null;
      trigger_payload_json: unknown;
      created_at: string | Date;
      root_status: string | null;
    }[]>`
      SELECT c.id, c.project_id,
             CASE WHEN ${perms.canReadProjects}::boolean THEN p.name ELSE c.project_id::text END AS project_name,
             c.title, c.status,
             c.target_json, c.trigger_source, c.trigger_payload_json, c.created_at,
             (SELECT n.status FROM canvas_nodes n WHERE n.canvas_id = c.id AND n.node_type = 'root' LIMIT 1) AS root_status
      FROM canvases c
      JOIN projects p ON p.id = c.project_id
      WHERE (${scopedProjectId}::uuid IS NULL OR c.project_id = ${scopedProjectId}::uuid)
        AND c.status = 'active'
        AND (${requestedBatch}::text IS NULL OR c.target_json->'task_contract'->'delivery'->>'delivery_batch' = ${requestedBatch}::text)
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${limit + 1}`,
    db<{ batch: string }[]>`
      SELECT DISTINCT c.target_json->'task_contract'->'delivery'->>'delivery_batch' AS batch
      FROM canvases c
      WHERE (${scopedProjectId}::uuid IS NULL OR c.project_id = ${scopedProjectId}::uuid)
        AND c.status = 'active'
        AND c.target_json->'task_contract'->'delivery'->>'delivery_batch' IS NOT NULL
      ORDER BY batch DESC
      LIMIT 100`,
  ]);

  const truncated = canvasRows.length > limit;
  const canvases = canvasRows.slice(0, limit);
  const canvasIds = canvases.map((c) => c.id);
  const projectIds = [...new Set(canvases.map((c) => c.project_id))];

  // 2. Load catalog assets ONLY when caller holds assets:read (zero unauthorized metadata leakage).
  const catalogByProjectId = new Map<string, {
    byId: Map<string, CatalogAssetSnapshot>;
    byKey: Map<string, CatalogAssetSnapshot>;
  }>();
  if (perms.canReadAssets && projectIds.length > 0) {
    const assetRows = await db<{ id: string; project_id: string; logical_key: string; current_version: number }[]>`
      SELECT id::text AS id, project_id::text AS project_id, logical_key, current_version
      FROM shared_assets
      WHERE project_id = ANY(${projectIds}::uuid[])
        AND status = 'active'
        AND (${perms.canReadFindings}::boolean OR scope_type <> 'finding')`;
    for (const row of assetRows) {
      let bucket = catalogByProjectId.get(row.project_id);
      if (!bucket) {
        bucket = { byId: new Map(), byKey: new Map() };
        catalogByProjectId.set(row.project_id, bucket);
      }
      const snap: CatalogAssetSnapshot = {
        id: row.id.toLowerCase(),
        logical_key: row.logical_key,
        current_version: Number(row.current_version),
      };
      bucket.byId.set(snap.id, snap);
      bucket.byKey.set(snap.logical_key, snap);
    }
  }

  // 3. Batch-load per-source records strictly gated by caller's source scopes.
  const jobsByCanvas = new Map<string, Array<{
    id: string;
    type: string;
    status: string;
    error: string | null;
    created_at: string;
    claimed_at: string | null;
    started_at: string | null;
    finished_at: string | null;
    attempt_error_code: string | null;
  }>>();
  const findingsByCanvas = new Map<string, Array<{ id: string; job_id: string; verify_status: string; severity: string }>>();
  const reportCitationsByCanvas = new Map<string, DeliveryCitationEvidence[]>();
  const jobAssetBindingsByCanvas = new Map<string, Array<DeliveryCitationEvidence & { job_status: string }>>();
  const taskResultsByCanvas = new Map<string, TaskResultSummaryInput[]>();
  const declaredBaselineByCanvas = new Map<string, string>();

  if (canvasIds.length > 0) {
    const [jobRows, findingRows, reportCitationRows, jobAssetRows, taskResultRows] = await Promise.all([
      db<{
        id: string;
        canvas_id: string;
        type: string;
        status: string;
        error: string | null;
        created_at: string | Date;
        claimed_at: string | Date | null;
        started_at: string | Date | null;
        finished_at: string | Date | null;
        attempt_error_code: string | null;
      }[]>`
        SELECT j.id::text AS id, j.canvas_id, j.type, j.status, j.error,
               j.created_at, j.claimed_at, j.started_at, j.finished_at,
               COALESCE(a.outcome_json->>'code', a.outcome_json->>'error_code') AS attempt_error_code
        FROM jobs j
        LEFT JOIN LATERAL (
          SELECT outcome_json FROM job_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1
        ) a ON true
        WHERE j.canvas_id = ANY(${canvasIds}::text[])
        ORDER BY j.created_at ASC, j.id ASC`,

      perms.canReadFindings
        ? db<{ id: string; job_id: string; canvas_id: string; verify_status: string; severity: string }[]>`
            SELECT f.id::text AS id, f.job_id::text AS job_id, j.canvas_id, f.verify_status, f.severity
            FROM findings f
            JOIN jobs j ON j.id = f.job_id
            WHERE j.canvas_id = ANY(${canvasIds}::text[])`
        : Promise.resolve([]),

      perms.canReadAssets
        ? db<{
            canvas_id: string;
            citation_id: string;
            asset_id: string | null;
            logical_key: string | null;
            version: number;
            filename: string;
            created_at: string | Date;
          }[]>`
            SELECT tr.canvas_id, rac.id::text AS citation_id,
                   sav.asset_id::text AS asset_id,
                   COALESCE(sa.logical_key, rac.filename) AS logical_key,
                   rac.version, rac.filename, tr.created_at
            FROM report_asset_citations rac
            JOIN (
              SELECT DISTINCT ON (canvas_id) id, canvas_id, created_at
              FROM task_reports
              WHERE canvas_id = ANY(${canvasIds}::text[])
                AND status = 'succeeded'
              ORDER BY canvas_id, version DESC
            ) tr ON tr.id = rac.task_report_id
            LEFT JOIN shared_asset_versions sav ON sav.id = rac.version_id
            LEFT JOIN shared_assets sa ON sa.id = sav.asset_id
            WHERE (${perms.canReadFindings}::boolean OR rac.scope_type <> 'finding')
            ORDER BY tr.created_at DESC, rac.position ASC`
        : Promise.resolve([]),

      perms.canReadAssets
        ? db<{
            canvas_id: string;
            job_id: string;
            job_status: string;
            version_id: string;
            asset_id: string;
            logical_key: string;
            version: number;
            created_at: string | Date;
          }[]>`
            SELECT j.canvas_id, j.id::text AS job_id, j.status AS job_status,
                   jsav.version_id::text AS version_id,
                   sav.asset_id::text AS asset_id,
                   sa.logical_key, sav.version, j.created_at
            FROM job_shared_asset_versions jsav
            JOIN jobs j ON j.id = jsav.job_id
            JOIN shared_asset_versions sav ON sav.id = jsav.version_id
            JOIN shared_assets sa ON sa.id = sav.asset_id
            WHERE j.canvas_id = ANY(${canvasIds}::text[])
              AND (${perms.canReadFindings}::boolean OR sa.scope_type <> 'finding')
            ORDER BY j.created_at DESC`
        : Promise.resolve([]),

      db<{
        id: string;
        canvas_id: string;
        job_id: string;
        extensions_json: unknown;
        created_at: string | Date;
      }[]>`
        SELECT id::text AS id, canvas_id, job_id::text AS job_id, extensions_json, created_at
        FROM artifacts
        WHERE canvas_id = ANY(${canvasIds}::text[])
          AND kind = 'task.result'
          AND status = 'submitted'
          AND superseded_at IS NULL
        ORDER BY created_at DESC`,
    ]);

    for (const row of jobRows) {
      const list = jobsByCanvas.get(row.canvas_id) ?? [];
      list.push({
        id: row.id,
        type: row.type,
        status: row.status,
        error: row.error,
        created_at: new Date(row.created_at).toISOString(),
        claimed_at: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
        started_at: row.started_at ? new Date(row.started_at).toISOString() : null,
        finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
        attempt_error_code: row.attempt_error_code,
      });
      jobsByCanvas.set(row.canvas_id, list);
    }

    for (const row of findingRows) {
      const list = findingsByCanvas.get(row.canvas_id) ?? [];
      list.push({ id: row.id, job_id: row.job_id, verify_status: row.verify_status, severity: row.severity });
      findingsByCanvas.set(row.canvas_id, list);
    }

    for (const row of reportCitationRows) {
      const list = reportCitationsByCanvas.get(row.canvas_id) ?? [];
      list.push({
        source: "report_citation",
        asset_id: row.asset_id ? row.asset_id.toLowerCase() : null,
        logical_key: row.logical_key ?? row.filename,
        version: Number(row.version),
        version_label: `v${Number(row.version)}`,
        source_id: row.citation_id,
        job_id: null,
        created_at: new Date(row.created_at).toISOString(),
      });
      reportCitationsByCanvas.set(row.canvas_id, list);
    }

    for (const row of jobAssetRows) {
      const list = jobAssetBindingsByCanvas.get(row.canvas_id) ?? [];
      list.push({
        source: "job_shared_asset",
        asset_id: row.asset_id.toLowerCase(),
        logical_key: row.logical_key,
        version: Number(row.version),
        version_label: `v${Number(row.version)}`,
        source_id: `${row.job_id}:${row.version_id}`,
        job_id: row.job_id,
        job_status: row.job_status,
        created_at: new Date(row.created_at).toISOString(),
      });
      jobAssetBindingsByCanvas.set(row.canvas_id, list);
    }

    for (const row of taskResultRows) {
      const tr = asObj(asObj(row.extensions_json).task_result);
      const proposal = asObj(tr.proposal);
      const kind = asTrimmed(proposal.kind);
      if (kind === "delivery" || kind === "negative_result" || kind === "blocked" || kind === "not_executed") {
        const list = taskResultsByCanvas.get(row.canvas_id) ?? [];
        list.push({
          artifactId: row.id,
          jobId: row.job_id,
          kind,
          target: asTrimmed(proposal.target) ?? "",
          baseline: asTrimmed(proposal.baseline),
        });
        taskResultsByCanvas.set(row.canvas_id, list);

        // Keep self-declared proposal.baseline strictly separated from verifiable citations;
        // it is informational only and NEVER enters baseline_status='matched' evaluation.
        const declaredBaseline = asTrimmed(proposal.baseline);
        if (declaredBaseline && !declaredBaselineByCanvas.has(row.canvas_id)) {
          declaredBaselineByCanvas.set(row.canvas_id, declaredBaseline);
        }
      }
    }
  }

  // 4. Build per-canvas delivery summary items using loadTaskGoalReviews for independent verification truth.
  const allItems: DeliverySummaryItem[] = [];
  const taskBlockerInputs: TaskBlockerInput[] = [];
  const batchesSet = new Set<string>(batchRows.map((b) => b.batch).filter((b): b is string => Boolean(b)));

  for (const canvas of canvases) {
    const targetObj = asObj(canvas.target_json);
    const { expected, deliveryBatch, checkItemKey, expectedCriteriaIds } = extractExpectedBaseline(targetObj);
    if (deliveryBatch) batchesSet.add(deliveryBatch);

    const catalog = catalogByProjectId.get(canvas.project_id) ?? {
      byId: new Map<string, CatalogAssetSnapshot>(),
      byKey: new Map<string, CatalogAssetSnapshot>(),
    };

    const goalReviewData = await loadTaskGoalReviews(db, canvas.project_id, canvas.id);
    const jobs = jobsByCanvas.get(canvas.id) ?? [];
    const findings = findingsByCanvas.get(canvas.id) ?? [];
    const taskResults = taskResultsByCanvas.get(canvas.id) ?? [];
    const convergence = asObj(targetObj.convergence);
    const hubPaused = convergence.hub_paused === true;
    const hubPausedReason = asTrimmed(convergence.paused_reason);
    const execControl = readTaskExecutionControl(targetObj);
    const persistedObjective = readPersistedPlanObjective(targetObj);
    const planAttestationPending = Boolean(
      persistedObjective
      && persistedObjective.require_operator_attestation === true
      && canvas.root_status !== "succeeded",
    );

    const verdictEval = evaluateTaskDeliveryVerdict({
      expectedCriteriaIds,
      goalReviews: goalReviewData.reviews.map((r) => ({
        artifactId: r.artifactId,
        jobId: r.jobId,
        sourceJobIds: r.assignment?.forbidden_job_ids ?? [],
        blockedReasons: r.blockedReasons,
        criteria: r.criteria,
      })),
      goalReviewBlockedReasons: goalReviewData.blockedReasons,
      taskResults,
      findings,
      jobs,
      rootStatus: canvas.root_status,
      hubPaused,
      hubPausedReason,
      planAttestationPending,
      findingsReadable: perms.canReadFindings,
    });

    // Partition asset bindings strictly by result attribution:
    // ONLY finalized report citations (succeeded task_reports) and job_shared_asset_versions
    // from succeeded jobs attributable to the delivery result qualify for baseline matching.
    // Bindings from failed/timeout/running or unrelated jobs stay in background context_asset_bindings.
    const attributableJobIds = new Set(verdictEval.attributable_job_ids);
    const resultCitations: DeliveryCitationEvidence[] = [...(reportCitationsByCanvas.get(canvas.id) ?? [])];
    const contextAssetBindings: DeliveryCitationEvidence[] = [];
    for (const binding of jobAssetBindingsByCanvas.get(canvas.id) ?? []) {
      const { job_status, ...citation } = binding;
      if (job_status === "succeeded" && citation.job_id && attributableJobIds.has(citation.job_id)) {
        resultCitations.push(citation);
      } else {
        contextAssetBindings.push(citation);
      }
    }

    const declaredBaseline = declaredBaselineByCanvas.get(canvas.id) ?? null;
    const baselineEval = evaluateTaskBaselineStatus({
      expected,
      citations: resultCitations,
      catalogById: catalog.byId,
      catalogByKey: catalog.byKey,
      assetsReadable: perms.canReadAssets,
      declaredBaseline,
      hasContextAssetBindings: contextAssetBindings.length > 0,
    });

    const latestJob = jobs[jobs.length - 1] ?? null;
    const triggerPayload = asObj(canvas.trigger_payload_json);
    const automationOrigin = canvas.trigger_source === "automation_rule"
      ? {
          rule_id: asTrimmed(triggerPayload.rule_id),
          receipt_id: asTrimmed(triggerPayload.receipt_id),
          trigger_kind: asTrimmed(triggerPayload.trigger_kind),
        }
      : null;

    allItems.push({
      canvas_id: canvas.id,
      project_id: canvas.project_id,
      project_name: canvas.project_name,
      title: canvas.title,
      canvas_status: canvas.status,
      created_at: new Date(canvas.created_at).toISOString(),
      delivery_batch: deliveryBatch,
      check_item_key: checkItemKey,
      expected_baseline: expected,
      declared_baseline: declaredBaseline,
      context_asset_bindings: perms.canReadAssets ? contextAssetBindings : [],
      actual_citation: baselineEval.actual_citation,
      catalog_latest: baselineEval.catalog_latest,
      baseline_status: baselineEval.baseline_status,
      baseline_reason: baselineEval.baseline_reason,
      delivery_verdict: verdictEval.delivery_verdict,
      verdict_reason: verdictEval.verdict_reason,
      verdict_sources: verdictEval.verdict_sources,
      period_compliant: baselineEval.baseline_status === "matched" && verdictEval.delivery_verdict === "accepted",
      needs_human_reason: verdictEval.needs_human_reason,
      latest_job_id: latestJob?.id ?? null,
      latest_job_status: latestJob?.status ?? null,
      automation_origin: automationOrigin,
    });

    taskBlockerInputs.push({
      canvas_id: canvas.id,
      project_id: canvas.project_id,
      project_name: canvas.project_name,
      title: canvas.title,
      canvas_paused: execControl.paused,
      hub_paused: hubPaused,
      hub_paused_reason: hubPausedReason,
      jobs,
    });
  }

  // 5. Read platform-level blocker states ONLY when caller holds platform-level read permissions
  // (project-scoped tokens cannot access GET /platform/claims; non-admin cannot access worker_nodes/audit_logs).
  const platformOpsReadable = perms.canReadPlatformClaims;
  let sharedBlockers: DeliverySummaryResponse["shared_blockers"] = [];

  if (platformOpsReadable) {
    const [claimsControl, recentClaimsAudits, pausedWorkers] = await Promise.all([
      readPlatformClaimsControl(db),
      perms.canReadPlatformAdmin
        ? db<{ action: string; created_at: string | Date }[]>`
            SELECT action, created_at
            FROM audit_logs
            WHERE action IN ('platform.claims.paused', 'platform.claims.resumed')
              AND created_at >= now() - interval '7 days'
            ORDER BY created_at DESC
            LIMIT 10`
        : Promise.resolve([]),
      perms.canReadPlatformAdmin
        ? db<{ name: string }[]>`
            SELECT name FROM worker_nodes WHERE dispatch_paused_at IS NOT NULL ORDER BY name ASC`
        : Promise.resolve([]),
    ]);

    let lastPauseWindowStart: string | null = null;
    let lastPauseWindowEnd: string | null = null;
    if (!claimsControl.paused && recentClaimsAudits.length > 0) {
      const latestResume = recentClaimsAudits.find((row) => row.action === "platform.claims.resumed");
      if (latestResume) {
        const resumeMs = new Date(latestResume.created_at).getTime();
        const priorPause = recentClaimsAudits.find(
          (row) => row.action === "platform.claims.paused" && new Date(row.created_at).getTime() <= resumeMs,
        );
        if (priorPause) {
          lastPauseWindowStart = new Date(priorPause.created_at).toISOString();
          lastPauseWindowEnd = new Date(latestResume.created_at).toISOString();
        }
      }
    }

    const osHealth = openSandboxServerStatus();
    const osCreateCircuit = openSandboxCreateCircuitStatus();
    const osUploadCircuit = openSandboxUploadCircuitStatus();
    const diskStatus = hostDiskPressureStatus();

    const platformSnapshot: PlatformStateSnapshot = {
      claimsPaused: claimsControl.paused,
      claimsPauseReason: claimsControl.reason,
      claimsPausedAt: claimsControl.paused_at ? new Date(claimsControl.paused_at).toISOString() : null,
      lastPauseWindowStart,
      lastPauseWindowEnd,
      pausedWorkerCount: pausedWorkers.length,
      pausedWorkerNames: pausedWorkers.map((w) => w.name),
      opensandboxHealthLevel: osHealth.level,
      opensandboxHealthError: osHealth.error,
      opensandboxCreateCircuitState: osCreateCircuit.state,
      opensandboxUploadCircuitState: osUploadCircuit.state,
      hostDiskLevel: diskStatus.level,
    };

    const preFilteredForBlockers = options.deliveryBatch || options.search
      ? taskBlockerInputs.filter((t) => {
          const item = allItems.find((i) => i.canvas_id === t.canvas_id);
          if (!item) return false;
          if (options.deliveryBatch && item.delivery_batch !== options.deliveryBatch) return false;
          if (options.search?.trim()) {
            const q = options.search.trim().toLowerCase();
            const hay = [
              item.title,
              perms.canReadProjects ? item.project_name : "",
              item.delivery_batch ?? "",
              item.check_item_key ?? "",
              item.expected_baseline.object_key ?? "",
              item.expected_baseline.target_version ?? "",
              perms.canReadAssets ? (item.actual_citation.logical_key ?? "") : "",
            ].join(" ").toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        })
      : taskBlockerInputs;

    sharedBlockers = aggregateSharedPlatformBlockers(platformSnapshot, preFilteredForBlockers);
  }

  // 6. Apply read-only query filters consistently to items and counts (never probing unauthorized sources).
  const searchLower = options.search?.trim().toLowerCase() ?? "";
  const filteredItems = allItems.filter((item) => {
    if (options.deliveryBatch && item.delivery_batch !== options.deliveryBatch) return false;
    if (options.baselineStatus && item.baseline_status !== options.baselineStatus) return false;
    if (options.deliveryVerdict && item.delivery_verdict !== options.deliveryVerdict) return false;
    if (searchLower) {
      const haystack = [
        item.title,
        perms.canReadProjects ? item.project_name : "",
        item.delivery_batch ?? "",
        item.check_item_key ?? "",
        item.expected_baseline.object_key ?? "",
        item.expected_baseline.target_version ?? "",
        perms.canReadAssets ? (item.actual_citation.logical_key ?? "") : "",
      ].join(" ").toLowerCase();
      if (!haystack.includes(searchLower)) return false;
    }
    return true;
  });

  const stillBlockedUnique = new Set<string>();
  for (const group of sharedBlockers) {
    for (const ref of group.still_blocked_tasks) stillBlockedUnique.add(ref.canvas_id);
  }

  const counts: DeliverySummaryResponse["counts"] = {
    total_tasks: filteredItems.length,
    period_compliant: filteredItems.filter((i) => i.period_compliant).length,
    baseline_matched: filteredItems.filter((i) => i.baseline_status === "matched").length,
    baseline_version_mismatch: filteredItems.filter((i) => i.baseline_status === "version_mismatch").length,
    baseline_object_mismatch: filteredItems.filter((i) => i.baseline_status === "object_mismatch").length,
    baseline_unverified_missing_version: filteredItems.filter((i) => i.baseline_status === "unverified_missing_version").length,
    baseline_unverified_missing_baseline: filteredItems.filter((i) => i.baseline_status === "unverified_missing_baseline").length,
    verdict_accepted: filteredItems.filter((i) => i.delivery_verdict === "accepted").length,
    verdict_insufficient_evidence: filteredItems.filter((i) => i.delivery_verdict === "insufficient_evidence").length,
    verdict_not_satisfied: filteredItems.filter((i) => i.delivery_verdict === "not_satisfied").length,
    verdict_needs_human: filteredItems.filter((i) => i.delivery_verdict === "needs_human").length,
    verdict_in_progress: filteredItems.filter((i) => i.delivery_verdict === "in_progress").length,
    shared_blocker_still_blocked_tasks: stillBlockedUnique.size,
  };

  return {
    ok: true,
    summary: {
      generated_at: new Date().toISOString(),
      scope: {
        mode: scopedProjectId ? "project" : "global",
        project_id: scopedProjectId,
        delivery_batch: options.deliveryBatch ?? null,
      },
      source_access: {
        assets_readable: perms.canReadAssets,
        findings_readable: perms.canReadFindings,
        platform_ops_readable: platformOpsReadable,
      },
      counts,
      available_batches: [...batchesSet].sort().reverse(),
      shared_blockers: sharedBlockers,
      items: filteredItems,
      truncated,
    },
  };
}
