import { evaluateApplicability, type ApplicabilityContext } from "./software-version.js";
import { matchParsedSearchQuery, normalizeSearchText, parseSearchQuery, prepareSearchField } from "../../text-search.js";
import { recordSearchHits } from "./search-hits.js";
import { CLOSEOUT_EVALUATION_PREFIX } from "./closeout-evaluation-key.js";
import { actorMayReadGovernanceSources, resolveSourceOwners } from "./source-scope.js";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  KnowledgeControlPayloadSchemas, KNOWLEDGE_MUTATION_IDS,
  type KnowledgeOperation, type KnowledgeInputManifestEntry,
} from "@deepsonar/shared-types";
import type { PlatformRuntimeHandlerContext } from "../platform-api/registry.js";
import { createEventIngestionApplication } from "../event-ingestion/application.js";
import { readControlReceiptByKey } from "../event-ingestion/control-receipt.js";
import { canonical, KnowledgeOperationError, knowledgeEventId, reject, sha256, type KnowledgeDb } from "./types.js";
import { resolveKnowledgeSource, recheckKnowledgeSources, readManifestInput, type KnowledgeActor } from "./inputs.js";
import { enqueueKnowledgeWork } from "./requests.js";
import { readKnowledgeVersionContent } from "./blobs.js";
import { writeKnowledgeBlob } from "./blobs.js";
import { proposeKnowledge, type PreparedCandidate } from "./proposals.js";
import { evaluateKnowledge, prepareTrialEvidence } from "./evaluation.js";
import { reviewKnowledge } from "./settlement.js";
import { recordKnowledgeFeedback, prepareKnowledgeFeedback, type PreparedKnowledgeFeedback } from "./feedback.js";
import { buildKnowledgeFeedbackHint } from "./feedback-hint.js";
import { attachAgentResponseNote, buildAgentOperationNote, buildKnowledgeReadNote, buildKnowledgeSearchNote } from "../platform-api/agent-note.js";
import { frozenGovernorRecipe } from "./recipe.js";
import { approvedKnowledgeVersion } from "./grant-policy.js";
import { recordKnowledgeUsage } from "./usage.js";
import { prepareSkillSuggestions, computeSkillSuggestions, recordSkillChoice } from "./skill-suggestions.js";

export { KnowledgeOperationError, readKnowledgeVersionContent };
export { recordKnowledgeUsage } from "./usage.js";

export interface KnowledgeApplicationInput { db: KnowledgeDb; governanceHash: string; now?: () => Date }
/**
 * #1219：从 Job 冻结快照里读可信的目标环境（软件 + 版本）。
 * 只认结构化的 `environment` / `target_environment`，格式不对就当没有上下文；
 * 未知时不猜、不把「有版本约束的条目」当成适用。
 */
export function snapshotEnvironment(snapshot: Record<string, unknown>): ApplicabilityContext {
  for (const key of ["environment", "target_environment"] as const) {
    const value = snapshot[key];
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const software = typeof record.software === "string" ? record.software.trim() : "";
    const version = typeof record.version === "string" ? record.version.trim() : "";
    if (software || version) return { ...(software ? { software } : {}), ...(version ? { version } : {}) };
  }
  return {};
}

export type KnowledgeSearchCatalogEntry = {
  item_id: string; owner_project_id: string; version_id: string; version: number;
  kind: "memory" | "skill"; hash: string; grant_id?: string;
  title?: string; logical_key?: string; keywords?: string[]; summary?: string;
};
type CatalogEntry = KnowledgeSearchCatalogEntry & { prompt_visible?: boolean };

/**
 * #1790：按 kind、可信环境适用性、结构化 keywords 过滤，并对非空 query 做中英文分词检索与确定性相关性排序。
 * - 空 query：保留冻结目录原序（生产目录按 `item_id, version_id` 确定性排序），支持翻页浏览。
 * - 非空 query：优先更多词项命中 > 完整短语命中 > 中文长词二元组次级命中 > 标题/关键词优于仅摘要 > 标题命中数 > 冻结目录原序。
 */
export function filterAndRankKnowledgeCatalogEntries<T extends KnowledgeSearchCatalogEntry>(
  entries: readonly T[],
  options: {
    readonly kind?: "memory" | "skill";
    readonly query?: string;
    readonly keywords?: readonly string[];
    readonly context?: ApplicabilityContext;
  } = {},
): T[] {
  const parsedQuery = parseSearchQuery(options.query);
  const requiredKeywords = (options.keywords ?? [])
    .map((term) => term.trim().toLocaleLowerCase())
    .filter((term) => term.length > 0);
  const context: ApplicabilityContext = options.context ?? {};

  const scored: Array<{
    entry: T;
    catalogIndex: number;
    matchedTerms: number;
    fullPhraseHit: 0 | 1;
    partialTerms: number;
    primaryFieldHits: number;
    titleHits: number;
  }> = [];

  for (let catalogIndex = 0; catalogIndex < entries.length; catalogIndex += 1) {
    const entry = entries[catalogIndex]!;
    if (options.kind && entry.kind !== options.kind) continue;
    if (evaluateApplicability(entry.keywords, context) === "inapplicable") continue;
    if (requiredKeywords.length > 0) {
      const entryKeywordsLower = (entry.keywords ?? []).map((kw) => kw.trim().toLocaleLowerCase());
      if (!requiredKeywords.every((term) => entryKeywordsLower.includes(term))) continue;
    }

    if (!parsedQuery.normalized) {
      scored.push({
        entry,
        catalogIndex,
        matchedTerms: 0,
        fullPhraseHit: 0,
        partialTerms: 0,
        primaryFieldHits: 0,
        titleHits: 0,
      });
      continue;
    }

    const titleField = prepareSearchField(entry.title ?? "");
    const primaryField = prepareSearchField([entry.title ?? "", entry.logical_key ?? "", ...(entry.keywords ?? [])].join(" "));
    const fullField = prepareSearchField([entry.title ?? "", entry.logical_key ?? "", ...(entry.keywords ?? []), entry.summary ?? ""].join(" "));
    const fullMatch = matchParsedSearchQuery(fullField, parsedQuery);
    if (!fullMatch.matched) continue;
    const primaryMatch = matchParsedSearchQuery(primaryField, parsedQuery);
    const titleMatch = matchParsedSearchQuery(titleField, parsedQuery);

    scored.push({
      entry,
      catalogIndex,
      matchedTerms: fullMatch.matchedTerms,
      fullPhraseHit: fullMatch.fullPhraseHit,
      partialTerms: fullMatch.partialTerms,
      primaryFieldHits: primaryMatch.matchedTerms,
      titleHits: titleMatch.matchedTerms,
    });
  }

  if (parsedQuery.normalized) {
    scored.sort((a, b) =>
      (b.matchedTerms - a.matchedTerms)
      || (b.fullPhraseHit - a.fullPhraseHit)
      || (b.partialTerms - a.partialTerms)
      || (b.primaryFieldHits - a.primaryFieldHits)
      || (b.titleHits - a.titleHits)
      || (a.catalogIndex - b.catalogIndex));
  }

  return scored.map((item) => item.entry);
}

async function actorFor(db: KnowledgeDb, context: PlatformRuntimeHandlerContext, mutation: boolean): Promise<KnowledgeActor> {
  const [row] = await db`SELECT j.project_id,j.canvas_id,j.status,j.lease_expires_at,j.agent_snapshot_json,
    a.id AS attempt_id,a.cancel_requested,a.status AS attempt_status
    FROM jobs j LEFT JOIN LATERAL (SELECT id,cancel_requested,status FROM job_attempts WHERE job_id=j.id ORDER BY attempt_no DESC LIMIT 1) a ON true
    WHERE j.id=${context.jobId}`;
  if (!row || row.project_id !== context.projectId || row.canvas_id !== context.canvasId) return reject("KNOWLEDGE_SCOPE_DENIED", "Job context does not match current scope");
  if (row.status !== "running" || !row.attempt_id || row.attempt_status !== "active" || row.cancel_requested || !row.lease_expires_at || new Date(row.lease_expires_at as string).getTime() <= Date.now())
    return reject("KNOWLEDGE_JOB_INACTIVE", "Job or Attempt is no longer active");
  const snapshot = row.agent_snapshot_json as Record<string, unknown>;
  const tools = snapshot.platform_tools;
  if (!Array.isArray(tools) || !tools.includes(context.operationId)) return reject("KNOWLEDGE_SCOPE_DENIED", "Operation is not in the Job allowlist");
  if (mutation && !context.idempotencyKey) return reject("KNOWLEDGE_IDEMPOTENCY_REQUIRED", "Mutation requires an idempotency key", "idempotency_key");
  return { jobId: context.jobId, projectId: context.projectId, canvasId: context.canvasId, attemptId: String(row.attempt_id), snapshot };
}

async function visibleEntry(db: KnowledgeDb, actor: KnowledgeActor, entry: CatalogEntry): Promise<boolean> {
  if (entry.owner_project_id !== actor.projectId && entry.kind === "memory") return false;
  const [version] = await db`SELECT v.id, v.sources_json FROM project_knowledge_versions v
    JOIN project_knowledge_items i ON i.id=v.item_id AND i.project_id=v.project_id WHERE v.id=${entry.version_id}
    AND v.project_id=${entry.owner_project_id} AND v.item_id=${entry.item_id} AND v.version=${entry.version}
    AND v.content_sha256=${entry.hash} AND v.revoked_at IS NULL AND i.kind=${entry.kind} AND i.status<>'revoked'`;
  if (!version) return false;
  if (entry.owner_project_id === actor.projectId) {
    // #1219：同项目也要过「受限来源」这一关——任务沉淀送评产生的私有版本只在
    // 对应的预览/送评入口可见，不能出现在 Agent 的检索结果里（列表页一直如此）。
    const [restricted] = await db`SELECT 1 FROM project_knowledge_proposals p
      JOIN project_knowledge_work w ON w.id=p.work_id
      WHERE p.project_id=${entry.owner_project_id} AND p.candidate_version_id=${entry.version_id}
      AND w.trigger_key LIKE ${CLOSEOUT_EVALUATION_PREFIX + "%"} LIMIT 1`;
    if (restricted) return false;
    // #1286：来源只用来定位；能否读仍按该来源原有的授权（冻结清单 input_ref+content_hash 与 audience），
    // 普通归档不算撤权，只有来源不可用或真正的权限失效才隐藏。
    const resolved = await resolveSourceOwners(db, (version as Record<string, unknown>).sources_json);
    // 来源不可用（引用已删除或无法定位）按原语义隐藏，不当作「没有受限来源」。
    if (resolved.unresolved > 0) return false;
    if (resolved.owners.some((owner) => owner.project_id !== null && owner.project_id !== actor.projectId)) return false;
    return actorMayReadGovernanceSources(db, { jobId: actor.jobId, projectId: actor.projectId }, resolved.owners);
  }
  if (!(await approvedKnowledgeVersion(db, entry.owner_project_id, entry.version_id))) return false;
  if (!entry.grant_id) return false;
  const [grant] = await db`SELECT id FROM project_knowledge_grants WHERE id=${entry.grant_id}
    AND owner_project_id=${entry.owner_project_id} AND item_id=${entry.item_id} AND version_id=${entry.version_id}
    AND grantee_project_id=${actor.projectId} AND revoked_at IS NULL`;
  return Boolean(grant);
}

function catalogFor(actor: KnowledgeActor): { entries: CatalogEntry[]; hash: string } {
  const value = actor.snapshot.project_knowledge_catalog as { entries?: CatalogEntry[]; hash?: string } | undefined;
  if (!Array.isArray(value?.entries) || value.hash !== sha256(canonical(value.entries)))
    return reject("KNOWLEDGE_SCOPE_DENIED", "Job has no valid frozen knowledge catalog");
  return { entries: value.entries, hash: value.hash };
}

async function readOnly(db: KnowledgeDb, actor: KnowledgeActor, operation: KnowledgeOperation, input: Record<string, unknown>, cursorSecret: Buffer): Promise<Record<string, unknown>> {
  if (operation === "suggest_project_skills") return computeSkillSuggestions(db, actor, input as never, await prepareSkillSuggestions(db, actor));
  if (operation === "read_knowledge_input") return readManifestInput(db, actor, input as never);
  if (operation === "get_knowledge_receipt") {
    const rows = input.receipt_ref
      ? await db`SELECT id,operation,result_json,input_digest FROM project_knowledge_receipts WHERE id=${input.receipt_ref as string} AND job_id=${actor.jobId}`
      : await db`SELECT id,operation,result_json,input_digest FROM project_knowledge_receipts WHERE idempotency_key=${input.idempotency_key as string} AND job_id=${actor.jobId}`;
    if (!rows[0]) return reject("KNOWLEDGE_SCOPE_DENIED", "Receipt is unavailable for this Job");
    return { receipt_ref: rows[0].id, receipt_operation: rows[0].operation, input_digest: rows[0].input_digest, result: rows[0].result_json };
  }
  const catalog = catalogFor(actor);
  // 迁移窗口内旧名与新名共用同一实现；能否走到这里由 Job 快照的 platform_tools 决定。
  if (operation === "read_project_knowledge" || operation === "read_project_memory") {
    const entry = catalog.entries.find((item) => item.kind === "memory" && item.item_id === input.item_ref && item.version === input.version && item.hash === input.expected_hash && item.owner_project_id === actor.projectId);
    if (!entry) return reject("KNOWLEDGE_SCOPE_DENIED", "Memory version is absent from this Job snapshot");
    if (!(await visibleEntry(db, actor, entry))) return reject("KNOWLEDGE_REVOKED", "Memory version is revoked");
    const candidate = await readKnowledgeVersionContent(db, entry.version_id);
    if (!(await visibleEntry(db, actor, entry))) return reject("KNOWLEDGE_REVOKED", "Memory version was revoked during read");
    const usageRef = await recordKnowledgeUsage(db, { projectId: actor.projectId, jobId: actor.jobId, attemptId: actor.attemptId,
      selector: `project-memory:${entry.item_id}@${entry.version}`, contentHash: entry.hash,
      ownerProjectId: entry.owner_project_id, versionId: entry.version_id });
    const allowedTools = Array.isArray(actor.snapshot.platform_tools)
      ? actor.snapshot.platform_tools.filter((tool): tool is string => typeof tool === "string")
      : [];
    const feedbackHint = buildKnowledgeFeedbackHint(usageRef, allowedTools);
    return {
      item_ref: entry.item_id,
      version: entry.version,
      content_hash: entry.hash,
      content: candidate.content ?? "",
      title: entry.title ?? candidate.title,
      usage_ref: usageRef,
      ...(feedbackHint ? { feedback_hint: feedbackHint } : {}),
      note: buildKnowledgeReadNote(allowedTools, true),
    };
  }
  if (operation === "search_project_knowledge") {
    const query = normalizeSearchText(String(input.query ?? ""));
    const keywords = (input.keywords ?? []) as string[];
    // #1219：按适用软件版本过滤。条目用 `sw:<software>:<version>`（或历史 `sw:<version>`）
    // 声明适用范围；未声明的对所有版本通用。
    // 适用范围判定只认本 Job 冻结快照里的可信环境（`{software, version}`），
    // 没有可信版本时「是否适用」保持未知，没有任何调用方参数能把它升级成「已验证适用」
    // 调用方参数不参与判定，也不做隐式历史过滤：只有冻结快照能决定适用性。
    const context: ApplicabilityContext = snapshotEnvironment(actor.snapshot);
    const applicabilityOf = (entry: CatalogEntry) => evaluateApplicability(entry.keywords, context);
    const binding = sha256(canonical({ job: actor.jobId, catalog: catalog.hash, query, kind: input.kind ?? null, keywords, context }));
    const sign = (offset: number) => createHmac("sha256", cursorSecret).update(`${binding}:${offset}`).digest("hex");
    let start = 0;
    if (input.cursor) {
      try {
        const [offset, mac] = JSON.parse(Buffer.from(String(input.cursor), "base64url").toString("utf8")) as [number, string];
        if (!Number.isSafeInteger(offset) || mac !== sign(offset)) return reject("KNOWLEDGE_CURSOR_INVALID", "Knowledge cursor does not match this query");
        start = offset;
      } catch { return reject("KNOWLEDGE_CURSOR_INVALID", "Invalid knowledge cursor"); }
    }
    if (!Number.isSafeInteger(start) || start < 0) return reject("KNOWLEDGE_CURSOR_INVALID", "Invalid knowledge cursor");
    // 先在内存中按 kind/适用版本/分词检索剪枝并确定性排序，再按需分批校验实时可见性并在凑足本页+1 条后立即停止，避免 1000 次串行 DB 往返。
    const candidates = filterAndRankKnowledgeCatalogEntries(catalog.entries, {
      kind: input.kind as "memory" | "skill" | undefined,
      query,
      keywords,
      context,
    });
    const limit = Number(input.limit ?? 10);
    const needed = start + limit + 1;
    const filtered: CatalogEntry[] = [];
    const batchSize = 16;
    for (let i = 0; i < candidates.length && filtered.length < needed; i += batchSize) {
      const slice = candidates.slice(i, i + batchSize);
      const checks = await Promise.all(slice.map((entry) => visibleEntry(db, actor, entry)));
      for (let j = 0; j < slice.length; j += 1) {
        if (checks[j]) {
          filtered.push(slice[j]!);
          if (filtered.length >= needed) break;
        }
      }
    }
    const page = filtered.slice(start, start + limit).map(({ prompt_visible: _promptVisible, ...entry }) =>
      applicabilityOf(entry) === "unknown" ? { ...entry, applicability: "unknown" as const } : entry);
    // #1321：只对本次返回页记账；失败不影响搜索本身（命中统计是旁路观测）。
    const hitAttemptId = typeof actor.attemptId === "string" && actor.attemptId.length > 0 ? actor.attemptId : null;
    if (page.length > 0 && hitAttemptId) {
      await recordSearchHits(db, {
        projectId: String(actor.projectId),
        jobId: String(actor.jobId),
        attemptId: hitAttemptId,
        querySha256: sha256(binding),
        pageOffset: start,
      }, page).catch(() => 0);
    }
    const next = start + page.length;
    const allowedTools = Array.isArray(actor.snapshot.platform_tools)
      ? actor.snapshot.platform_tools.filter((tool): tool is string => typeof tool === "string")
      : [];
    return {
      items: page,
      next_cursor: next < filtered.length ? Buffer.from(JSON.stringify([next, sign(next)])).toString("base64url") : null,
      catalog_hash: catalog.hash,
      note: buildKnowledgeSearchNote(allowedTools),
    };
  }
  return reject("KNOWLEDGE_OPERATION_INVALID", "Unsupported read operation");
}

export function createProjectKnowledgeApplication({ db, governanceHash }: KnowledgeApplicationInput) {
  const cursorSecret = randomBytes(32);
  return {
    async invoke(context: PlatformRuntimeHandlerContext): Promise<Record<string, unknown>> {
      const operation = context.operationId as KnowledgeOperation;
      const schema = KnowledgeControlPayloadSchemas[operation];
      if (!schema) return reject("KNOWLEDGE_OPERATION_INVALID", "Unknown knowledge operation");
      const parsed = schema.safeParse(context.input);
      if (!parsed.success) return reject("KNOWLEDGE_INPUT_INVALID", "Knowledge input violates strict contract", parsed.error.issues[0]?.path.join("."));
      const input = parsed.data as Record<string, unknown>;
      const mutation = (KNOWLEDGE_MUTATION_IDS as readonly string[]).includes(operation);
      const actor = await actorFor(db, context, mutation);
      if (!mutation) {
        const readResult = await readOnly(db, actor, operation, input, cursorSecret);
        const allowedTools = Array.isArray(actor.snapshot.platform_tools)
          ? actor.snapshot.platform_tools.filter((tool): tool is string => typeof tool === "string")
          : [];
        const base = { accepted: true, ...readResult, operation };
        return attachAgentResponseNote(base, buildAgentOperationNote({
          operationId: operation,
          statusCode: 200,
          body: base,
          allowedOperationIds: allowedTools,
          input,
        }));
      }
      const key = context.idempotencyKey!;
      const eventId = knowledgeEventId(actor.jobId, key);
      const receiptId = randomUUID();
      const inputDigest = sha256(canonical(input));
      const [existing] = await db`SELECT operation,input_digest,result_json FROM project_knowledge_receipts WHERE job_id=${actor.jobId} AND idempotency_key=${key}`;
      if (existing) {
        if (existing.operation !== operation || existing.input_digest !== inputDigest) throw new KnowledgeOperationError("KNOWLEDGE_IDEMPOTENCY_CONFLICT", "Idempotency key has a different operation or input", "model_correctable", "This key already owns a knowledge receipt. If authorized, use get_knowledge_receipt with the original idempotency_key to reconcile it; otherwise report the conflict to Scheduler. Do not change keys to replay an accepted or unknown effect.");
        return existing.result_json as Record<string, unknown>;
      }
      const suggestions = operation === "record_skill_choice" ? await prepareSkillSuggestions(db, actor) : undefined;
      let prepared: { manifest?: KnowledgeInputManifestEntry[] } = {};
      let feedbackInput: PreparedKnowledgeFeedback | undefined;
      const recipe = operation === "request_project_knowledge"
        ? await frozenGovernorRecipe(db, actor) : undefined;
      let candidate: PreparedCandidate | undefined;
      let reviewCandidate: { hash: string; title: string; keywords: string[] } | undefined;
      let trialEvidence: Awaited<ReturnType<typeof prepareTrialEvidence>> = new Map();
      if (operation === "request_project_knowledge") {
        const refs = input.source_refs as Array<{ kind: "asset" | "fact" | "evidence"; ref: string; content_hash: string }>;
        prepared = { manifest: await Promise.all(refs.map((ref, index) => resolveKnowledgeSource(db, actor, ref, { fieldName: "source_refs", index }))) };
      }
      if (operation === "record_knowledge_feedback") {
        feedbackInput = await prepareKnowledgeFeedback(db, actor, input as never);
        const refs = input.evidence_refs as Array<{ kind: "asset" | "fact" | "evidence"; ref: string; content_hash: string }>;
        await Promise.all(refs.map((ref, index) => resolveKnowledgeSource(db, actor, ref, { fieldName: "evidence_refs", index })));
      }
      if (operation === "propose_project_knowledge" && input.candidate) candidate = await writeKnowledgeBlob(db, input.candidate);
      if (operation === "submit_knowledge_evaluation") trialEvidence = await prepareTrialEvidence(db, input as never);
      if (operation === "review_project_knowledge" && input.decision === "approve") {
        const [row] = await db`SELECT v.id,v.content_sha256 FROM project_knowledge_job_assignments a
          JOIN project_knowledge_proposals p ON p.id=a.proposal_id AND p.project_id=a.project_id
          JOIN project_knowledge_versions v ON v.id=p.candidate_version_id AND v.project_id=p.project_id
          WHERE a.job_id=${actor.jobId} AND a.project_id=${actor.projectId} AND a.stage='reviewer' AND a.proposal_id=${input.proposal_ref as string}`;
        if (row) {
          const content = await readKnowledgeVersionContent(db, String(row.id));
          reviewCandidate = { hash: String(row.content_sha256), title: content.title, keywords: content.keywords };
        }
      }
      const ingestion = createEventIngestionApplication(db, async (tx, jobId, envelope, ingest) => {
        if (envelope.type !== "knowledge" || jobId !== actor.jobId || ingest?.jobStatusAtLock !== "running" || ingest.attemptId !== actor.attemptId) return reject("KNOWLEDGE_JOB_INACTIVE", "Job changed before knowledge settlement");
        // The ingestion transaction already owns the Job lock. An earlier read
        // outside this boundary cannot reserve a key against concurrent completion.
        const [revision] = await tx`SELECT id FROM events WHERE job_id=${jobId} AND event_id=${key} AND type='plan' AND payload_json ? 'revision'`;
        if (revision) throw new KnowledgeOperationError("KNOWLEDGE_IDEMPOTENCY_CONFLICT", "Idempotency key belongs to a Plan revision", "permanent_failure", "Stop this knowledge proposal; the key belongs to a Plan revision, not a knowledge receipt. Preserve the original Plan request and report its key ownership conflict to Scheduler; do not replay with a new key.");
        if (await readControlReceiptByKey(tx, jobId, key)) {
          throw new KnowledgeOperationError("KNOWLEDGE_IDEMPOTENCY_CONFLICT", "Idempotency key belongs to a control receipt", "permanent_failure", "Stop this knowledge proposal; the key belongs to a control receipt, not a knowledge receipt. Preserve the original control request and report its key ownership conflict to Scheduler; do not replay with a new key.");
        }
        const [current] = await tx`SELECT lease_expires_at,agent_snapshot_json FROM jobs WHERE id=${jobId}`;
        if (!current || !current.lease_expires_at || new Date(current.lease_expires_at as string).getTime() <= Date.now()) return reject("KNOWLEDGE_JOB_INACTIVE", "Job lease expired");
        const [attempt] = await tx`SELECT id FROM job_attempts WHERE id=${actor.attemptId} AND status='active' AND NOT cancel_requested`;
        if (!attempt) return reject("KNOWLEDGE_JOB_INACTIVE", "Attempt is no longer active");
        const tools = (current.agent_snapshot_json as Record<string, unknown>).platform_tools;
        if (!Array.isArray(tools) || !tools.includes(operation)) return reject("KNOWLEDGE_SCOPE_DENIED", "Operation was removed from Job allowlist");
        let result: Record<string, unknown>;
        if (operation === "record_skill_choice") {
          result = await recordSkillChoice(tx, actor, input as never, suggestions!);
        } else if (operation === "request_project_knowledge") {
          await recheckKnowledgeSources(tx, actor, input.source_refs as never, { fieldName: "source_refs" });
          const work = await enqueueKnowledgeWork(tx, { actor, governanceHash, trigger: input.source_refs, manifest: prepared.manifest!, recipe, reason: String(input.reason) });
          result = { work_ref: work, status: "pending" };
        } else if (operation === "propose_project_knowledge") {
          result = await proposeKnowledge(tx, actor, input as never, candidate, governanceHash, key, inputDigest);
        } else if (operation === "submit_knowledge_evaluation") {
          result = await evaluateKnowledge(tx, actor, input as never, trialEvidence);
        } else if (operation === "review_project_knowledge") {
          result = await reviewKnowledge(tx, actor, input as never, reviewCandidate);
        } else if (operation === "record_knowledge_feedback") {
          await recheckKnowledgeSources(tx, actor, input.evidence_refs as never, { fieldName: "evidence_refs" });
          result = await recordKnowledgeFeedback(tx, actor, input as never, feedbackInput);
        } else return reject("KNOWLEDGE_OPERATION_INVALID", "Knowledge mutation is not implemented");
        result = { accepted: true, operation, receipt_ref: receiptId, ...result };
        const allowedTools = tools.filter((tool): tool is string => typeof tool === "string");
        result = attachAgentResponseNote(result, buildAgentOperationNote({
          operationId: operation,
          statusCode: 200,
          body: result,
          allowedOperationIds: allowedTools,
          input,
        }));
        await tx`INSERT INTO project_knowledge_receipts(id,project_id,job_id,attempt_id,operation,idempotency_key,input_digest,event_id,result_json)
          VALUES(${receiptId},${actor.projectId},${actor.jobId},${actor.attemptId},${operation},${key},${inputDigest},${eventId},${tx.json(result as never)})`;
      }, { maxPayloadBytes: 180 * 1024 });
      await ingestion.ingestEvent(actor.jobId, { v: 1, event_id: eventId, type: "knowledge", payload: { operation: operation as never, input } });
      const [settled] = await db`SELECT operation,input_digest,result_json FROM project_knowledge_receipts WHERE job_id=${actor.jobId} AND idempotency_key=${key}`;
      if (!settled) throw new KnowledgeOperationError("KNOWLEDGE_RECEIPT_MISSING", "Knowledge event has no durable settlement", "unknown_external_effect", "Stop automatic replay and preserve the original Idempotency-Key; ask Scheduler to reconcile the durable event and receipt before submitting another proposal.");
      if (settled.operation !== operation || settled.input_digest !== inputDigest) throw new KnowledgeOperationError("KNOWLEDGE_IDEMPOTENCY_CONFLICT", "Idempotency key has a different operation or input", "model_correctable", "This key already owns a knowledge receipt. If authorized, use get_knowledge_receipt with the original idempotency_key to reconcile it; otherwise report the conflict to Scheduler. Do not change keys to replay an accepted or unknown effect.");
      return settled.result_json as Record<string, unknown>;
    },
  };
}
