import { KNOWLEDGE_OPERATION_IDS, ListAvailableSkillsPayload, PullSkillPayload, SearchSkillsPayload, TASK_KNOWLEDGE_SUGGESTION_OPERATION } from "@deepsonar/shared-types";
import type { PlatformRuntimeHandlerContext } from "../platform-api/registry.js";
import { PlatformRuntimeHandlerError } from "../platform-api/registry.js";
import { availableSkillEntries, filterAndRankAvailableSkills, type AvailableSkill } from "../../skill-sources.js";
import { loadJobSkillCatalog, pullFrozenJobSkill, JobSkillCatalogError, type FrozenJobSkillCatalog } from "../../job-skill-catalog.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { createProjectKnowledgeApplication, recordKnowledgeUsage, KnowledgeOperationError } from "./application.js";
import { computeEvidenceSourceHash, computeFactSourceHash } from "./inputs.js";
import { buildKnowledgeFeedbackHint } from "./feedback-hint.js";
import { buildPullSkillNote, buildSkillCatalogNote } from "../platform-api/agent-note.js";
import { submitTaskKnowledgeSuggestion } from "./closeout-intake.js";
import { projectSkillMetadata, projectSkillSelector, pullProjectSkill, visibleKnowledgeEntries, type FrozenKnowledgeCatalog } from "./catalog-snapshot.js";
import { SKILL_AUDIT_ACTIONS } from "./skill-observability.js";
import type { KnowledgeDb } from "./types.js";
import { EventRateLimitError } from "../event-ingestion/rate-limit.js";

const SKILL_PULL_DENIED_CODES = new Set([
  "KNOWLEDGE_SCOPE_DENIED",
  "KNOWLEDGE_REVOKED",
  "JOB_SKILL_SCOPE_MISMATCH",
]);

/** #1873 / #1850：尽力写入无敏感词的过程审计证据，写入失败仅告警，绝不阻塞业务调用。 */
async function recordSkillRuntimeAudit(
  db: KnowledgeDb,
  entry: {
    readonly action: string;
    readonly projectId: string;
    readonly jobId: string;
    readonly result: "ok" | "denied" | "error";
    readonly errorCode?: string | null;
    readonly after?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    const afterParam = entry.after === undefined
      ? null
      : typeof db.json === "function"
        ? db.json(entry.after as never)
        : (entry.after as never);
    await db`
      INSERT INTO audit_logs (
        actor_type, actor_id, action, project_id,
        resource_type, resource_id, after_json, result, error_code
      ) VALUES (
        'system', 'scheduler', ${entry.action}, ${entry.projectId},
        'job', ${entry.jobId}, ${afterParam}, ${entry.result}, ${entry.errorCode ?? null}
      )`;
  } catch (error) {
    warnSwallowedError("project-knowledge", `skill_runtime_audit_${entry.action}`, error, {
      jobId: entry.jobId,
      projectId: entry.projectId,
    });
  }
}

export const KNOWLEDGE_SOURCE_REF_OPERATIONS = [
  TASK_KNOWLEDGE_SUGGESTION_OPERATION,
  "record_knowledge_feedback",
  "request_project_knowledge",
] as const;

export function shouldEmitKnowledgeSourceRefs(controlToolNames: readonly string[]): boolean {
  return KNOWLEDGE_SOURCE_REF_OPERATIONS.some((op) => controlToolNames.includes(op));
}

/** Return only published references from this exact Fact submission and Attempt. */
export async function readTaskSuggestionFactRefs(db: KnowledgeDb, owner: {
  jobId: string; projectId: string; canvasId: string; attemptId: string; eventId: string;
}): Promise<{ knowledge_source_refs: { kind: "fact" | "evidence"; ref: string; content_hash: string }[] } | undefined> {
  try {
    const [fact] = await db<{
      artifact_id: string;
      node_id: string;
      body_json: unknown;
      verification_status: string | null;
    }[]>`SELECT a.id AS artifact_id, a.node_id, n.body_json, n.verification_status
      FROM artifacts a JOIN canvas_nodes n ON n.id=a.node_id AND n.job_id=a.job_id AND n.canvas_id=a.canvas_id
      JOIN events e ON e.job_id=a.job_id AND e.event_id=a.source_event_id AND e.type='fact'
      WHERE a.job_id=${owner.jobId} AND a.project_id=${owner.projectId} AND a.canvas_id=${owner.canvasId}
        AND a.source_event_id=${owner.eventId} AND e.attempt_id=${owner.attemptId}
        AND a.status='submitted' AND n.node_type='fact' LIMIT 1`;
    if (!fact) return undefined;
    const evidences = await db<{
      id: string;
      statement: string;
      payload_json: unknown;
      sha256: string | null;
    }[]>`SELECT ae.id, ae.statement, ae.payload_json, ae.sha256
      FROM artifact_evidence ae
      WHERE ae.artifact_id=${fact.artifact_id}
      ORDER BY ae.ordinal LIMIT 4`;
    return {
      knowledge_source_refs: [
        {
          kind: "fact",
          ref: fact.node_id,
          content_hash: computeFactSourceHash({
            id: fact.node_id,
            body_json: fact.body_json,
            verification_status: fact.verification_status,
          }),
        },
        ...evidences.map((ev) => ({
          kind: "evidence" as const,
          ref: ev.id,
          content_hash: computeEvidenceSourceHash({
            id: ev.id,
            statement: ev.statement,
            payload_json: ev.payload_json,
            sha256: ev.sha256,
          }),
        })),
      ],
    };
  } catch {
    // The Fact already committed. A failed reference lookup must not reject it.
    return undefined;
  }
}

export function createKnowledgeRuntime(input: {
  db: KnowledgeDb;
  governanceHash: string;
  taskSuggestionContext?: () => { attemptId: string | null | undefined; secrets: readonly string[] };
}) {
  const application = createProjectKnowledgeApplication(input);
  return async (context: PlatformRuntimeHandlerContext): Promise<Record<string, unknown> | undefined> => {
    const operation = context.operationId;
    if (!(KNOWLEDGE_OPERATION_IDS as readonly string[]).includes(operation)
      && !["list_available_skills", "search_skills", "pull_skill"].includes(operation)) return undefined;
    try {
      if (operation === TASK_KNOWLEDGE_SUGGESTION_OPERATION) {
        if (!input.taskSuggestionContext) throw new PlatformRuntimeHandlerError("OPERATION_HANDLER_NOT_REGISTERED", "Task suggestion requires a running business session");
        return await submitTaskKnowledgeSuggestion(context, input.db, input.taskSuggestionContext());
      }
      if ((KNOWLEDGE_OPERATION_IDS as readonly string[]).includes(operation)) return await application.invoke(context);
      const [job] = await input.db`SELECT j.agent_snapshot_json,a.id AS attempt_id FROM jobs j
        JOIN LATERAL (SELECT id,status,cancel_requested FROM job_attempts WHERE job_id=j.id ORDER BY attempt_no DESC LIMIT 1) a ON true
        WHERE j.id=${context.jobId} AND j.project_id=${context.projectId} AND j.status='running'
          AND j.lease_expires_at>now() AND a.status='active' AND NOT a.cancel_requested`;
      if (!job) throw new KnowledgeOperationError("KNOWLEDGE_JOB_INACTIVE", "Job or Attempt is no longer active");
      const snapshot = job.agent_snapshot_json as { platform_tools?: string[]; job_skill_catalog?: FrozenJobSkillCatalog; project_knowledge_catalog?: FrozenKnowledgeCatalog };
      if (!snapshot.platform_tools?.includes(operation)) {
        if (operation === "pull_skill") {
          await recordSkillRuntimeAudit(input.db, {
            action: SKILL_AUDIT_ACTIONS.pullDenied,
            projectId: context.projectId,
            jobId: context.jobId,
            result: "denied",
            errorCode: "KNOWLEDGE_SCOPE_DENIED",
            after: { operation, request_count: 1 },
          });
        }
        throw new KnowledgeOperationError("KNOWLEDGE_SCOPE_DENIED", "Operation is not allowed for this Job");
      }
      if (operation === "pull_skill") {
        let selectorKind: "project" | "external" | "unknown" = "unknown";
        let authorizedSelector: string | null = null;
        let parsedRequest = false;
        try {
          const payload = PullSkillPayload.parse(context.input);
          parsedRequest = true;
          selectorKind = payload.selector.startsWith("project:") ? "project" : "external";
          let skill, entry;
          let requiredSkills: AvailableSkill[] | undefined;
          if (payload.selector.startsWith("project:")) {
            try {
              const result = await pullProjectSkill(input.db, context.projectId, snapshot.project_knowledge_catalog, payload.selector, payload.expected_content_hash);
              skill = result.skill;
              entry = result.entry;
              authorizedSelector = skill.selector;
            } catch (projectErr) {
              // 仅当已通过可见性与撤销校验（哈希不匹配）时，记录冻结目录内的规范标识。
              if (projectErr instanceof KnowledgeOperationError && projectErr.error_code === "KNOWLEDGE_HASH_MISMATCH") {
                const matchedEntry = snapshot.project_knowledge_catalog?.entries?.find(
                  (item) => item.kind === "skill" && projectSkillSelector(item) === payload.selector,
                );
                if (matchedEntry) authorizedSelector = projectSkillSelector(matchedEntry);
              }
              throw projectErr;
            }
          } else {
            const sources = await loadJobSkillCatalog(input.db as never, context.projectId, snapshot.job_skill_catalog);
            // 仅当请求 selector 精确命中冻结授权目录时，才允许写入规范标识。
            const matchedExternal = availableSkillEntries(sources).find((item) => item.selector === payload.selector);
            if (matchedExternal) authorizedSelector = matchedExternal.selector;
            const result = pullFrozenJobSkill(snapshot.job_skill_catalog!, sources, payload.selector, payload.expected_content_hash);
            if (!result.ok) throw new KnowledgeOperationError(result.error_code, result.message);
            skill = result.skill;
            authorizedSelector = skill.selector;
            requiredSkills = result.required_skills && result.required_skills.length > 0 ? result.required_skills : undefined;
          }
          const usage_ref = await recordKnowledgeUsage(input.db, {
            jobId: context.jobId, projectId: context.projectId, attemptId: String(job.attempt_id),
            selector: skill.selector, contentHash: skill.content_hash,
            ...(entry ? { ownerProjectId: entry.owner_project_id, versionId: entry.version_id } : {}),
          });
          await recordSkillRuntimeAudit(input.db, {
            action: SKILL_AUDIT_ACTIONS.pullRequested,
            projectId: context.projectId,
            jobId: context.jobId,
            result: "ok",
            after: {
              operation,
              request_count: 1,
              selector_kind: selectorKind,
              selector: skill.selector,
              selector_verified: true,
            },
          });
          const allowedTools = snapshot.platform_tools ?? [];
          const feedback_hint = buildKnowledgeFeedbackHint(usage_ref, allowedTools);
          return {
            accepted: true,
            operation,
            skill,
            usage_ref,
            ...(requiredSkills ? { required_skills: requiredSkills } : {}),
            ...(feedback_hint ? { feedback_hint } : {}),
            note: buildPullSkillNote(allowedTools, true, { requiredSkillCount: requiredSkills?.length ?? 0 }),
          };
        } catch (pullError) {
          const errorCode = pullError instanceof KnowledgeOperationError || pullError instanceof JobSkillCatalogError
            ? pullError.error_code
            : "SKILL_PULL_FAILED";
          const isDenied = SKILL_PULL_DENIED_CODES.has(errorCode);
          // 拒绝或未授权输入绝不写入原始 selector，防止伪造或越权标识进入审计与观测投影。
          const safeSelectorFields = !isDenied && authorizedSelector
            ? { selector: authorizedSelector, selector_verified: true }
            : {};
          if (parsedRequest) {
            await recordSkillRuntimeAudit(input.db, {
              action: SKILL_AUDIT_ACTIONS.pullRequested,
              projectId: context.projectId,
              jobId: context.jobId,
              result: isDenied ? "denied" : "error",
              errorCode,
              after: {
                operation,
                request_count: 1,
                selector_kind: selectorKind,
                ...safeSelectorFields,
              },
            });
          }
          await recordSkillRuntimeAudit(input.db, {
            action: isDenied ? SKILL_AUDIT_ACTIONS.pullDenied : SKILL_AUDIT_ACTIONS.pullFailed,
            projectId: context.projectId,
            jobId: context.jobId,
            result: isDenied ? "denied" : "error",
            errorCode,
            after: {
              operation,
              selector_kind: selectorKind,
              ...safeSelectorFields,
            },
          });
          throw pullError;
        }
      }
      const payload = operation === "search_skills" ? SearchSkillsPayload.parse(context.input) : ListAvailableSkillsPayload.parse(context.input);
      const sources = await loadJobSkillCatalog(input.db as never, context.projectId, snapshot.job_skill_catalog);
      const project = (await visibleKnowledgeEntries(input.db, context.projectId, snapshot.project_knowledge_catalog))
        .filter((entry) => entry.kind === "skill").map(projectSkillMetadata);
      const query = "query" in payload ? payload.query : undefined;
      const all = filterAndRankAvailableSkills([...availableSkillEntries(sources), ...project], query);
      const offset = "offset" in payload ? payload.offset ?? 0 : 0, limit = payload.limit ?? 20;
      const page = all.slice(offset, offset + limit);
      const allowedTools = snapshot.platform_tools ?? [];
      await recordSkillRuntimeAudit(input.db, {
        action: all.length > 0 ? SKILL_AUDIT_ACTIONS.queryMatched : SKILL_AUDIT_ACTIONS.queryNoMatch,
        projectId: context.projectId,
        jobId: context.jobId,
        result: "ok",
        after: {
          operation,
          matched_count: all.length,
          returned_count: page.length,
          has_query: Boolean(query?.trim()),
          ...(all.length > 0 ? { returned_selectors: page.map((item) => item.selector) } : {}),
        },
      });
      return {
        accepted: true,
        operation,
        skills: page,
        total: all.length,
        offset,
        limit,
        next_offset: offset + limit < all.length ? offset + limit : null,
        note: buildSkillCatalogNote(allowedTools, { total: all.length }),
      };
    } catch (error) {
      if (operation === TASK_KNOWLEDGE_SUGGESTION_OPERATION && error instanceof EventRateLimitError) {
        throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
          statusCode: 429, errorCode: error.code, retryable: true, details: { ...error.metadata },
        });
      }
      if (error instanceof KnowledgeOperationError || error instanceof JobSkillCatalogError) {
        throw new PlatformRuntimeHandlerError("OPERATION_REJECTED", error.message, {
          statusCode: error instanceof JobSkillCatalogError ? 409 : 422,
          errorCode: error.error_code,
          retryable: error instanceof KnowledgeOperationError && error.category === "transient_retryable",
          category: error instanceof KnowledgeOperationError ? error.category : "permanent_failure",
          next_action: error instanceof KnowledgeOperationError ? error.next_action
            : "Stop Skill access and report the frozen catalog failure to Scheduler; do not replace the snapshot or bypass its authorization.",
          ...(error instanceof KnowledgeOperationError && error.path ? { path: error.path } : {}),
        });
      }
      throw error;
    }
  };
}
