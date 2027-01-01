import { CONTROL_REQUEST_BODY_MAX_BYTES, ControlToolInputSchemasJson, RepairFeedbackJsonSchema } from "@deepsonar/shared-types";
import { buildCapabilitiesNote, buildOpenApiNote } from "./agent-note.js";

/** JSON Schema shape used by the dynamic Job-scoped OpenAPI projection. */
export type ControlJsonSchema = Record<string, unknown>;

export interface PlatformOperationDefinition {
  operationId: string;
  summary: string;
  description: string;
  inputSchema: ControlJsonSchema;
  readOnly: boolean;
  eventType: string | null;
}

const OPERATION_DESCRIPTIONS: Record<string, { summary: string; description: string; readOnly: boolean; eventType: string | null }> = {
  submit_task_knowledge_suggestion: { summary: "Record a same-session task knowledge suggestion", description: "Record one optional suggestion set before Job completion. Include up to two items with up to four authorized current-Attempt Fact or Evidence references each, at most 4096 UTF-8 bytes for the items. For revisions, pass target.usage_ref returned by reading or pulling project knowledge in this Attempt. The Scheduler binds it to the exact version. This operation only records suggestions and creates no work.", readOnly: false, eventType: "knowledge" },
  suggest_project_skills: { summary: "Suggest conditional project Skills", description: "Match exact authorized Skill versions against author declarations and current Job observations. Target is caller-declared; effectiveness and exposure remain unknown.", readOnly: true, eventType: null },
  record_skill_choice: { summary: "Record an agent Skill choice declaration", description: "Recompute authorized suggestions and persist a selection/rejection declaration with a durable receipt. This neither pulls a Skill nor proves execution or benefit.", readOnly: false, eventType: "knowledge" },
  request_project_knowledge: { summary: "Request bounded project knowledge work", description: "Freeze authorized current-Job sources and enqueue durable governance work.", readOnly: false, eventType: "knowledge" },
  search_project_knowledge: { summary: "Search the frozen authorized knowledge catalog", description: "Return only Job-frozen metadata (including bounded summary) intersected with current revocations, before pagination. Omit query to paginate through the frozen catalog, or pass space-separated CJK/English terms in query for tokenized relevance ranking. Copy item_id->item_ref, version, and hash->expected_hash when calling read_project_knowledge. Searching is not use and never produces feedback by itself; only a version you actually applied, after reading it, may be rated.", readOnly: true, eventType: null },
  read_project_knowledge: { summary: "Read one frozen Memory version", description: "Read exact hash and version in this project's Job snapshot. Returns usage_ref and, when authorized for record_knowledge_feedback, a non-blocking feedback_hint. Call record_knowledge_feedback only when you actually applied this version and can cite checkable evidence: pass the returned usage_ref, the allowed outcome, next_action, non-empty reason, and at least one real evidence_ref (with content_hash). If the effect is unclear or you have no such evidence, do not call the tool — a missing rating is recorded as unknown by the platform, never as a guessed outcome. A feedback failure never blocks the task.", readOnly: true, eventType: null },
  // #1219 迁移窗口：旧名的只读别名，沿用同一摘要与只读语义（只在旧快照的 Job 上出现）。
  read_project_memory: { summary: "Read one frozen Memory version (legacy alias)", description: "Legacy read-only alias kept for Jobs whose frozen snapshot already allowed it; it resolves to read_project_knowledge with the same project, version and revocation checks and the same post-use rating rule. New Jobs and role configs use read_project_knowledge.", readOnly: true, eventType: null },
  read_knowledge_input: { summary: "Read an assigned governance input", description: "Read only the frozen manifest for the current work and stage.", readOnly: true, eventType: null },
  propose_project_knowledge: { summary: "Propose a knowledge change", description: "Assigned maker only. Creates immutable candidate content and a durable receipt.", readOnly: false, eventType: "knowledge" },
  submit_knowledge_evaluation: { summary: "Submit isolated trial evaluation", description: "Assigned evaluator only; results bind exact case, arm, Job, Attempt and evidence.", readOnly: false, eventType: "knowledge" },
  review_project_knowledge: { summary: "Review and settle a proposal", description: "Independent assigned reviewer; activation requires complete evaluations and stable baseline.", readOnly: false, eventType: "knowledge" },
  record_knowledge_feedback: { summary: "Record feedback on an actual usage", description: "Persist feedback on this Job's usage without creating work. Call it only for a version you actually applied in this Attempt, with the returned usage_ref and at least one real evidence_ref; set adopted=true only when this task actually applied the exact version (read-only/suggestion feedback omits adopted or sets false and never triggers auto-retirement); outcome must be one of the allowed values (success/failure/inapplicable) — there is no 'unknown' value to submit, and omitting the call is how unknown is recorded. A missing rating must never be inferred from task success or failure. Authorized successful sources later join project collection under its accumulation, cooldown and failure gates.", readOnly: false, eventType: "knowledge" },
  get_knowledge_receipt: { summary: "Read a durable knowledge receipt", description: "Read only this Job's receipts; terminal-history access uses project management authentication.", readOnly: true, eventType: null },
  list_available_roles: {
    summary: "List roles available to the current Hub Job",
    description: "Return the Scheduler-governed role catalog visible to this Job.",
    readOnly: true,
    eventType: null,
  },
  list_available_runtime_images: {
    summary: "List runtime images available to the current Hub Job",
    description: "Return the live platform-enabled, trusted runtime image catalog visible to this Hub Job: image_key, display fields, compatible_agent_clis, purpose/tool_summary/not_included/suited_roles/suited_evidence/selection_hints/capabilities, and readiness. Entries never include executable OCI refs or digests. Hub must match task needs to these fields and copy image_key verbatim.",
    readOnly: true,
    eventType: null,
  },
  submit_runtime_tool_request: {
    summary: "Submit a non-blocking runtime image tool request",
    description: "Record a request for a missing CLI tool, Python package, script, or security tool on a runtime image. Duplicate requests for the same (target_image_key, normalized_tool_key) automatically merge and upvote; repeated calls from the same Job are deduplicated. Requests never auto-install tools and failures never block the Job.",
    readOnly: false,
    eventType: null,
  },
  list_available_agent_clis: {
    summary: "List Agent CLIs available to the current Hub Job",
    description: "Return the project-enabled Agent CLI allowlist (pi / dsh) with soft-default markers and pi_extensions. Only propose available IDs for a listed available_image_keys entry. Hub may propose agent_cli from this catalog; omitting lets authorized provider/model candidates determine the CLI, with explicit project/global preferences used only to resolve cross-CLI ambiguity.",
    readOnly: true,
    eventType: null,
  },
  list_available_providers: {
    summary: "List Providers available to the current Hub Job",
    description: "Return project-enabled, active LLM Provider credentials (credential_id, provider, compatible_agent_clis, concurrency summary). Hub may propose only the provider plugin and model requirements, never credential_id; Scheduler resolves credentials and owns concurrency gates.",
    readOnly: true,
    eventType: null,
  },
  list_available_skill_sources: {
    summary: "List Skill sources available to the current Hub Job",
    description: "Return trusted and enabled Skill source summaries. Agents use list_available_skills/search_skills followed by pull_skill to fetch a selected business Skill during the Job; RoleConfig.modules_json does not preload business Skills.",
    readOnly: true,
    eventType: null,
  },
  list_available_skills: {
    summary: "List business Skills the current Job can pull",
    description: "Return concrete Skill selectors, descriptions, commit hashes, and content hashes from platform-trusted and enabled Skill sources. This is the Agent pull catalog, not a RoleConfig preload.",
    readOnly: true,
    eventType: null,
  },
  search_skills: {
    summary: "Search business Skills the current Job can pull",
    description: "Search concrete Skill modules by selector, name, plugin, or description. Use a returned selector and content hash with pull_skill.",
    readOnly: true,
    eventType: null,
  },
  pull_skill: {
    summary: "Pull one business Skill for the current Agent",
    description: "Fetch the bounded Skill files for a selector returned by list_available_skills or search_skills. The content hash must match; the Agent then reads SKILL.md and any referenced files. If SKILL.md frontmatter declares same-source requires/depends_on skills present in the same frozen catalog source, the response includes non-blocking required_skills metadata without auto-pulling or recording usage — inspect their descriptions and call pull_skill as needed. Returns usage_ref and, when authorized for record_knowledge_feedback, a non-blocking feedback_hint — call record_knowledge_feedback only if you actually applied the Skill with checkable evidence (missing ratings stay unknown and never block completion). This does not install packages or grant platform permissions.",
    readOnly: true,
    eventType: null,
  },
  list_capabilities: {
    summary: "List Capability Packs visible to the current Job",
    description: "Return summaries of builtin, trusted-module, and RoleConfig-projected Capability Packs. Results are id/version/digest/scope/summary only; call describe_capability for the full machine contract.",
    readOnly: true,
    eventType: null,
  },
  search_capabilities: {
    summary: "Search Capability Packs visible to the current Job",
    description: "Return Capability Pack summaries matching a query against id, summary, capabilities, or selector. Does not inject SKILL.md bodies.",
    readOnly: true,
    eventType: null,
  },
  describe_capability: {
    summary: "Describe one Capability Pack machine contract",
    description: "Return the frozen Capability Pack manifest for an id, optionally pinned by version or digest. Unknown ids return RepairFeedback instead of a contract.",
    readOnly: true,
    eventType: null,
  },
  validate_composition: {
    summary: "Validate a Capability Pack composition",
    description: "Lint a pack_manifest and optional module selectors against the current Job freeze. Rejects permission or egress expansion and returns RepairFeedback for missing, conflicting, or untrusted modules.",
    readOnly: true,
    eventType: null,
  },
  preview_materialization: {
    summary: "Preview Capability Pack materialization",
    description: "Resolve selectors, compute the frozen digest, and project permissions without activating a pack or changing RoleConfig.",
    readOnly: true,
    eventType: null,
  },
  list_shared_assets: {
    summary: "List shared assets available to the current Job",
    description: "Return live-authorized entries from this Job's frozen shared asset candidate catalog with optional scope, prefix, tokenized CJK/English keyword query, exact labels, lifecycle (canvas_artifact/project_reusable), artifact role, domain tags, single-track classification filters (kinds/platforms), soft ranking preferences (prefer: kinds/platforms/roles/tags/keywords), sort (relevance/heat/key/newest), and revision-bound pagination (limit/offset/cursor). Only entries confirmed delivered in this Attempt include read_path/mount_path; undelivered candidates never expose read_path and require request_shared_asset when authorized.",
    readOnly: true,
    eventType: null,
  },
  request_shared_asset: {
    summary: "Request on-demand read-only delivery of one frozen shared asset version",
    description: "Propose an exact (version_id, content_sha256) pair from this Job's frozen candidate list for host-verified atomic delivery into the read-only published subtree. Re-validates live scope, platform policy, active status, Attempt lease, and per-Attempt file/byte/concurrency quotas. Duplicate or concurrent requests for the same version in the same Attempt deduplicate on a single job_attempt_effects row (replay_policy=never). Use GET ?receipt_key=<uuid> for read-only status/reconciliation lookup; never auto-replay unknown or effect_pending deliveries.",
    readOnly: false,
    eventType: null,
  },
  graph_query: {
    summary: "Query the current Job canvas graph or project-scoped finding summaries on demand",
    description: "Return a bounded read-only projection of this Job's canvas (overview, index, node, edges, findings, finding_detail, evidence, intents, plan_objective, plan_gap, or delta with since_revision). For kind=findings, optional scope='project' with query/location returns bounded project-wide read-only finding summaries (id/title/location/verify_status/disposition/canonical_finding_id, without full summaries) for Hub first-round planning and pre-emit deduplication across canvases; cross-canvas items never enter referable_ids. For kind=finding_detail with scope='project' and finding_id, returns one bounded secret-stripped structured finding detail (aligned with task-compose whitelist, preferring latest succeeded finding report, never exposing raw_json or writing referable_ids). Both findings and finding_detail with scope='project' fail closed for verify (including verify_finding), review and independent_review jobs (422). Use kind='findings' with scope='canvas' instead. Before the first Plan v2 submission, read plan_objective to obtain the complete current user objective, revision, completion policy, and budget; it accepts no selectors and refuses a partial result when the remaining Job budget cannot fit the complete tuple. plan_gap reads an accepted Plan and its criterion pages; its read proofs and plan_basis govern existing Intent or completion proposals. delta returns incremental changes since since_revision (including human disposition changes) under the frozen Job GraphScope; always advance the cursor using delivered_revision (or next_cursor when has_more=true), never jump to upper_revision on truncated pages, and resync via overview when resync_required=true or graph_query_cursor_gap is returned. Incomplete delta pages (has_more=true or resync_required=true) omit hub_decision_revision and never fall back to an out-of-snapshot revision read; only the final complete page emits the same-snapshot hub_decision_revision. Scope is frozen to the Job snapshot; canvas_id and project_id are not accepted. Use overview first, then delta or bounded queries; do not try to pull the whole graph in one call.",
    readOnly: true,
    eventType: null,
  },
  list_coverage_frontier: {
    summary: "List the current canvas or project-wide coverage frontier items",
    description: "Return paginated coverage frontier items and five-state counts (untested, in_progress, tested, blocked, ruled_out). Defaults to scope='canvas' (limit<=100); optional read-only scope='project' (limit<=200, optional q search on item_key/title) returns project-wide items, five-state summary, and cross-canvas dedupe_hints for non-blind jobs. Project queries fail closed for verify, review and independent_review jobs (422); canvas_id and project_id are never accepted.",
    readOnly: true,
    eventType: null,
  },
  upsert_coverage_items: {
    summary: "Register or transition coverage frontier items in the current canvas",
    description: "Batch upsert up to 50 canonical coverage frontier items for this Job's canvas under row locks. Scheduler validates allowed status transitions and ensures any evidence_fact_id belongs to a Fact node in the same canvas; coverage frontier never replaces goal_review or independent Verify.",
    readOnly: false,
    eventType: "coverage",
  },
  publish_shared_asset: {
    summary: "Publish a shared asset proposal",
    description: "Submit a shared asset proposal (with optional summary, labels, lifecycle, role, and domain tags) for Scheduler validation and persistence. Only scope=project publishes inside a canvas default to lifecycle=canvas_artifact; scope=finding and scope=platform forbid canvas_artifact and persist as project_reusable.",
    readOnly: false,
    eventType: "shared_asset_publish",
  },
  list_workspace_snapshots: {
    summary: "List active read-only Canvas workspace snapshots visible to this Job",
    description: "Return bounded read-only summaries (snapshot_id, kind, snapshot_version, content_sha256, mount_path, origin, file_count, sizes) of active workspace snapshots in this Job's frozen canvas. Automatically enforces independent-reviewer blind boundaries (omitting analysis_context and agent-origin build_and_index_cache for review/verify/system roles) and never exposes storage blob URIs or credentials. canvas_id and project_id are not accepted.",
    readOnly: true,
    eventType: null,
  },
  publish_workspace_snapshot: {
    summary: "Publish a read-only Canvas workspace snapshot (source_baseline / build_and_index_cache / analysis_context)",
    description: "Propose a /workspace relative directory for Scheduler-hosted validation, credential exclusion, deterministic tar.gz packaging, and immutable Canvas-scoped persistence.",
    readOnly: false,
    eventType: null,
  },
  emit_progress: {
    summary: "Emit incremental progress",
    description: "Submit an incremental progress event to the current Job.",
    readOnly: false,
    eventType: "progress",
  },
  emit_fact: {
    summary: "Emit a fact proposal",
    description: "Submit a fact proposal to the current Job canvas. Independent review/test jobs submit formal verification exclusively via verification.vulnology using supported rule/cwe enums from this schema, non-empty verified evidence, and managed cas_blob or frozen workspace sources for formal_verified=true. Jobs authorized for submit_task_knowledge_suggestion, record_knowledge_feedback, or request_project_knowledge may receive knowledge_source_refs containing current-Attempt Fact and Evidence {kind, ref, content_hash} references from the accepted submission.",
    readOnly: false,
    eventType: "fact",
  },
  emit_finding: {
    summary: "Emit a finding proposal",
    description: "Submit a finding proposal to the current Job canvas. Before emitting, only non-blind jobs authorized for graph_query should check project-scoped existing findings (including prior canvases and refuted/rejected_fp records) via graph_query(kind='findings', scope='project', query=..., location=...). security.vulnerability candidates must include at least one locatable empirical evidence reference (evidence_refs, linked handles, or deterministic_poc) and ground severity_rationale/confirm impact in observed_impact rather than unverified potential_impact; correctable rejections return RepairFeedback without ending the Job. On acceptance, the response includes finding_id and non-blocking duplicate_candidates hints from the current project. Composite findings may optionally pass derived_from_finding_ids (1-8 unique UUIDs within the current canvas or frozen compose seeds); source findings stay immutable and the new composite finding enters independent Fact-first Verify.",
    readOnly: false,
    eventType: "finding",
  },
  submit_hub_decision: {
    summary: "Submit a Hub decision proposal",
    description: "Submit the current Hub round's complete or intent decision. When using payload_file, payload_file must be the only top-level field; put expected_revision and plan_basis inside the JSON file. With plan_basis (including payload_file), acceptance returns a durable persisted_deferred receipt. GET receipt_key reads it without execution; unchanged POST may restore only the original active Attempt.",
    readOnly: false,
    eventType: "hub_decision",
  },
  submit_plan: {
    summary: "Submit a versioned execution plan",
    description: "Submit the current v2 execution route. Requires a user-owned objective/revision, an explicit execution_route CAS, and immutable goal/completion/budget identity; the Scheduler validates canonical references, dependencies, lifetime limits and dispatched-task hashes, then materializes ready PlanTasks through the existing Hub Intent/Job path in the same transaction. v1 is immutable history and is rejected for new submissions. A committed proposal is recoverable by the same key or GET receipt_key; receipt recovery never starts a second executor.",
    readOnly: false,
    eventType: "plan",
  },
  submit_plan_result: {
    summary: "Submit a plan execution result",
    description: "Submit a version-matched PlanResult outcome: continue, complete, blocked, or needs_human. v2 identity must match the current user objective, route and raw Plan SHA. The model result is only a proposal: dependency release requires successful current Job/Attempt Fact or Finding Artifact/Evidence, and complete remains subject to existing Verify/report gates. blocked/needs_human persist a Scheduler stop without replaying effects.",
    readOnly: false,
    eventType: "plan_result",
  },
  mark_job_done: {
    summary: "Mark the current Job done",
    description: "Submit the final Job summary (only summary is accepted for non-verify Jobs; verify Jobs require verdict) with X-DeepSonar-Proposal-Revision (initial 0). Corrected semantics require a new key and next revision; transport retries retain key/revision/payload. Acceptance returns a durable persisted_deferred receipt, not settlement. GET this operation without receipt_key returns execution_state (Scheduler current advice, not a grant); GET receipt_key returns immutable history. History never authorizes continued execution. Requests still require an active Job capability.",
    readOnly: false,
    eventType: "done",
  },
  request_human: {
    summary: "Request human intervention",
    description: "Request human intervention with a structured subject and required strict guidance. Guidance must state the missing input, impact, and concrete decision; list executable steps; give a reply format and available choices; and explain the post-reply plan. The four trimmed guidance fields are question (8-240), required_action (8-2000), reply_instructions (8-2000), and after_reply (8-1000). Missing or unknown fields are rejected. Optionally include openui_form (OpenUI Lang with root = InterventionForm(...), max 16000 chars) to render a structured input form without collecting plaintext secrets (only *_ref / *_id / *_name fields may reference credentials). Never echo secrets or invent configuration entry points. Replies do not expand permissions, acknowledge a message, or mark work complete; platform blockers must not be framed as user business decisions.",
    readOnly: false,
    eventType: "human",
  },
  ack_human_message: {
    summary: "Acknowledge an injected human message",
    description: "Explicitly acknowledge a human message targeted to the current Job. Text output never implies acknowledgement.",
    readOnly: false,
    eventType: "human_message_ack",
  },
  propose_next_tasks: {
    summary: "Propose independent next tasks for a project goal round",
    description: "Goal dispatcher system role only. Submit up to allowed_dispatch_count non-duplicate tasks to advance the active project goal round. Optional fields (allow_egress, task_contract, environment, shared_asset_inputs) are frozen at canvas creation and cannot be patched retroactively; omit allow_egress to inherit project_runtime_policy.allow_egress. Explicitly setting allow_egress=false disables egress-requiring runtime images and blocks canvases lacking local source/shared assets/snapshots; requesting allow_egress=true when project policy forbids egress is rejected. Scheduler re-validates round revision, autopilot switch, live free slots, TaskContract preflight, and shared asset inputs inside one transaction; correctable errors return RepairFeedback.",
    readOnly: false,
    eventType: null,
  },
  supersede_blocked_task: {
    summary: "Archive and recreate a self-dispatched waiting_human task blocked by immutable misconfiguration",
    description: "Goal dispatcher system role only. Within existing project authorization, atomically cancel and archive a self-dispatched waiting_human canvas (with open human_requests, zero active jobs, and zero unsettled external effects), let the DB trigger close its open human_requests, and dispatch a corrected replacement canvas. Enforces a hard lineage cap (max 1 supersede per root canvas) and forbids authorization expansion (e.g. allow_egress=true when project allow_egress=false). Correctable errors return RepairFeedback.",
    readOnly: false,
    eventType: null,
  },
  enter_idle_sleep: {
    summary: "Put the project goal autopilot into idle sleep or mark goal achieved",
    description: "Goal dispatcher system role only. Record sleep reason (goal_achieved, waiting_human, or insufficient_inputs) bound to the current project state fingerprint so identical project state triggers zero additional LLM evaluations. goal_achieved requires structured achievement_basis (finding_threshold or deliverable_completed) verified against live SQL under row lock; waiting_human and insufficient_inputs forbid achievement_basis. Stale goal revisions never mutate a newer revision.",
    readOnly: false,
    eventType: null,
  },
};

function cloneSchema(value: ControlJsonSchema): ControlJsonSchema {
  // The shared JSON schemas are also used by the local MCP server. Never hand
  // those objects to an HTTP response where a caller could mutate the module
  // singleton and change a later Job's projection.
  return JSON.parse(JSON.stringify(value)) as ControlJsonSchema;
}

const definitions = Object.fromEntries(
  Object.entries(ControlToolInputSchemasJson).map(([operationId, inputSchema]) => {
    const metadata = OPERATION_DESCRIPTIONS[operationId] ?? {
      summary: operationId,
      description: "DeepSonar platform control operation.",
      readOnly: false,
      eventType: null,
    };
    return [
      operationId,
      Object.freeze({
        operationId,
        summary: metadata.summary,
        description: metadata.description,
        inputSchema: cloneSchema(inputSchema as ControlJsonSchema),
        readOnly: metadata.readOnly,
        eventType: metadata.eventType,
      } satisfies PlatformOperationDefinition),
    ];
  }),
) as Record<string, PlatformOperationDefinition>;

/** Canonical API operation registry. It is intentionally independent of the
 * existing MCP server implementation; both consume shared-types schemas. */
export const PLATFORM_OPERATION_REGISTRY: Readonly<Record<string, PlatformOperationDefinition>> = Object.freeze(definitions);

export const PLATFORM_OPERATION_IDS = Object.freeze(Object.keys(PLATFORM_OPERATION_REGISTRY));

const MARK_JOB_DONE_RECEIPT_GUIDANCE =
  "with X-DeepSonar-Proposal-Revision (initial 0). Corrected semantics require a new key and next revision; transport retries retain key/revision/payload. Acceptance returns a durable persisted_deferred receipt, not settlement. GET this operation without receipt_key returns execution_state (Scheduler current advice, not a grant); GET receipt_key returns immutable history. History never authorizes continued execution. Requests still require an active Job capability.";

const MARK_JOB_DONE_NON_VERIFY_DESCRIPTION =
  `Submit the final Job summary (only summary is accepted for non-verify Jobs; do not provide verdict or missing_evidence) ${MARK_JOB_DONE_RECEIPT_GUIDANCE}`;

const MARK_JOB_DONE_VERIFY_DESCRIPTION =
  `Submit the final verification summary and required verdict (include non-empty missing_evidence only when verdict is "rework"; omit missing_evidence for other verdicts). Only use needs_human for risk acceptance with category=risk_acceptance and one single_decision ${MARK_JOB_DONE_RECEIPT_GUIDANCE}`;

export function isVerifyJobType(jobType?: string | null): boolean {
  return jobType === "verify_finding" || jobType === "verify";
}

function projectMarkJobDoneOperation(
  definition: PlatformOperationDefinition,
  jobType?: string | null,
): PlatformOperationDefinition {
  const inputSchema = cloneSchema(definition.inputSchema);
  const rawProps = inputSchema.properties;
  const properties = rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)
    ? { ...(rawProps as Record<string, unknown>) }
    : {};
  const rawRequired = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((item): item is string => typeof item === "string")
    : [];

  if (jobType !== "report") { delete properties.report_citations; delete properties.openui; }
  if (isVerifyJobType(jobType)) {
    const missingEvidence = properties.missing_evidence;
    if (missingEvidence && typeof missingEvidence === "object" && !Array.isArray(missingEvidence)) {
      properties.missing_evidence = {
        ...(missingEvidence as Record<string, unknown>),
        minItems: 1,
        description: "Required non-empty array only when verdict is \"rework\"; omit for other verdicts.",
      };
    }
    inputSchema.properties = properties;
    inputSchema.required = rawRequired.includes("verdict") ? rawRequired : [...rawRequired, "verdict"];
    inputSchema.additionalProperties = false;
    return {
      ...definition,
      description: MARK_JOB_DONE_VERIFY_DESCRIPTION,
      inputSchema,
    };
  }

  delete properties.verdict;
  delete properties.category;
  delete properties.single_decision;
  delete properties.missing_evidence;
  inputSchema.properties = properties;
  inputSchema.required = rawRequired.filter((field) => field !== "verdict" && field !== "missing_evidence");
  inputSchema.additionalProperties = false;
  return {
    ...definition,
    description: jobType === "report"
      ? `提交 summary（Markdown）与可选 openui（OpenUI Lang 只读交互报告，根节点必须为 ReportDocument）。只在报告实际引用共享文件时，附上 report_citations，填写本版 report_version，并从 shared_asset_sources 逐项复制 version_id 与 content_sha256 到 assets。section 取 technical_context（技术资料）或 summary（仅草稿），只保留最终交付区块的引用。${MARK_JOB_DONE_RECEIPT_GUIDANCE}`
      : MARK_JOB_DONE_NON_VERIFY_DESCRIPTION,
    inputSchema,
  };
}

export function getPlatformOperation(
  operationId: string,
  options?: { jobType?: string | null },
): PlatformOperationDefinition | null {
  const definition = PLATFORM_OPERATION_REGISTRY[operationId];
  if (!definition) return null;
  const cloned: PlatformOperationDefinition = {
    ...definition,
    inputSchema: cloneSchema(definition.inputSchema),
  };
  return operationId === "mark_job_done"
    ? projectMarkJobDoneOperation(cloned, options?.jobType)
    : cloned;
}

export function isReadOnlyPlatformOperation(operationId: string): boolean {
  return PLATFORM_OPERATION_REGISTRY[operationId]?.readOnly === true;
}

export function operationIdsFromSnapshot(snapshot: unknown): string[] {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return [];
  const values = (snapshot as Record<string, unknown>).platform_tools;
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!PLATFORM_OPERATION_REGISTRY[value] || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export type CapabilitiesProjectionView = "full" | "compact";

export interface PlatformCapabilitiesOperationFull {
  operation_id: string;
  summary: string;
  description: string;
  read_only: boolean;
  event_type: string | null;
  input_schema: ControlJsonSchema;
  input_schema_url: string;
  invoke_url: string;
}

export interface PlatformCapabilitiesOperationCompact {
  operation_id: string;
  summary: string;
  read_only: boolean;
  event_type: string | null;
  required_fields: string[];
}

export interface PlatformCapabilitiesProjection {
  view?: "full";
  job_id: string;
  project_id: string;
  canvas_id: string | null;
  expires_at: string;
  operation_ids: string[];
  operations: PlatformCapabilitiesOperationFull[];
  openapi_url: string;
  note: string;
}

export interface PlatformCapabilitiesCompactProjection {
  view: "compact";
  job_id: string;
  project_id: string;
  canvas_id: string | null;
  expires_at: string;
  operation_url_template: string;
  operation_ids: string[];
  operations: PlatformCapabilitiesOperationCompact[];
  openapi_url: string;
  note: string;
}

export type AnyPlatformCapabilitiesProjection =
  | PlatformCapabilitiesProjection
  | PlatformCapabilitiesCompactProjection;

/** 解析 GET /capabilities 查询参数，默认 full；遇到非法 view/compact 返回 null 触发 400。 */
export function parseCapabilitiesView(query: unknown): CapabilitiesProjectionView | null {
  if (!query || typeof query !== "object" || Array.isArray(query)) return "full";
  const record = query as Record<string, unknown>;
  if (record.view !== undefined) {
    if (record.view === "full" || record.view === "compact") return record.view;
    return null;
  }
  if (record.compact !== undefined) {
    if (record.compact === true || record.compact === "true" || record.compact === "1") return "compact";
    if (record.compact === false || record.compact === "false" || record.compact === "0" || record.compact === "") return "full";
    return null;
  }
  return "full";
}

function requiredFieldsFromSchema(schema: ControlJsonSchema): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string")
    : [];
}

function buildCompactCapabilitiesNote(operationIds: readonly string[], jobType?: string | null): string {
  const verifyHint = isVerifyJobType(jobType)
    ? "结束前调用 mark_job_done（summary+verdict）。"
    : "结束前调用 mark_job_done（summary）。";
  return `精简视图（${operationIds.length} 项，按 operation_url_template 展开 URL）：GET 查 Schema，POST 携带 Idempotency-Key 调用。${verifyHint}note 不授新权限。`;
}

const JOB_PATH = "/control/v1/jobs/{jobId}";
const CAPABILITIES_PATH = `${JOB_PATH}/capabilities`;
const OPENAPI_PATH = `${JOB_PATH}/openapi.json`;

function errorSchema() {
  return {
    type: "object",
    additionalProperties: true,
    properties: {
      accepted: { type: "boolean" },
      error: { type: "string" },
      error_code: { type: "string" },
      retryable: { type: "boolean" },
      path: { type: "string" },
      note: { type: "string" },
      repair: RepairFeedbackJsonSchema,
    },
    required: ["error", "note"],
  };
}

function operationFullSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["operation_id", "summary", "description", "read_only", "event_type", "input_schema", "input_schema_url", "invoke_url"],
    properties: {
      operation_id: { type: "string" },
      summary: { type: "string" },
      description: { type: "string" },
      read_only: { type: "boolean" },
      event_type: { type: "string", nullable: true },
      input_schema: { type: "object", additionalProperties: true },
      input_schema_url: { type: "string" },
      invoke_url: { type: "string" },
    },
  };
}

function operationCompactSchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["operation_id", "summary", "read_only", "event_type", "required_fields"],
    properties: {
      operation_id: { type: "string" },
      summary: { type: "string" },
      read_only: { type: "boolean" },
      event_type: { type: "string", nullable: true },
      required_fields: { type: "array", items: { type: "string" } },
    },
  };
}

export interface CapabilitiesProjectionInput {
  jobId: string;
  jobType?: string | null;
  projectId: string;
  canvasId: string | null;
  expiresAt: Date | string;
  operationIds: readonly string[];
  view?: CapabilitiesProjectionView;
}

export function buildCapabilitiesProjection(
  input: CapabilitiesProjectionInput & { view: "compact" },
): PlatformCapabilitiesCompactProjection;
export function buildCapabilitiesProjection(
  input: CapabilitiesProjectionInput & { view?: "full" },
): PlatformCapabilitiesProjection;
export function buildCapabilitiesProjection(
  input: CapabilitiesProjectionInput,
): AnyPlatformCapabilitiesProjection;
export function buildCapabilitiesProjection(
  input: CapabilitiesProjectionInput,
): AnyPlatformCapabilitiesProjection {
  const base = `/control/v1/jobs/${encodeURIComponent(input.jobId)}`;
  const definitions = input.operationIds
    .map((operationId) => getPlatformOperation(operationId, { jobType: input.jobType }))
    .filter((definition): definition is PlatformOperationDefinition => definition !== null);
  const operationIds = definitions.map((definition) => definition.operationId);
  if (input.view === "compact") {
    const operations: PlatformCapabilitiesOperationCompact[] = definitions.map((definition) => ({
      operation_id: definition.operationId,
      summary: definition.summary,
      read_only: definition.readOnly,
      event_type: definition.eventType,
      required_fields: requiredFieldsFromSchema(definition.inputSchema),
    }));
    return {
      view: "compact",
      job_id: input.jobId,
      project_id: input.projectId,
      canvas_id: input.canvasId,
      expires_at: new Date(input.expiresAt).toISOString(),
      operation_url_template: `${base}/operations/{operation_id}`,
      operation_ids: operationIds,
      operations,
      openapi_url: `${base}/openapi.json`,
      note: buildCompactCapabilitiesNote(operationIds, input.jobType),
    };
  }
  const operations: PlatformCapabilitiesOperationFull[] = definitions.map((definition) => ({
    operation_id: definition.operationId,
    summary: definition.summary,
    description: definition.description,
    read_only: definition.readOnly,
    event_type: definition.eventType,
    input_schema: cloneSchema(definition.inputSchema),
    input_schema_url: `${base}/operations/${encodeURIComponent(definition.operationId)}`,
    invoke_url: `${base}/operations/${encodeURIComponent(definition.operationId)}`,
  }));
  return {
    view: "full",
    job_id: input.jobId,
    project_id: input.projectId,
    canvas_id: input.canvasId,
    expires_at: new Date(input.expiresAt).toISOString(),
    operation_ids: operationIds,
    operations,
    openapi_url: `${base}/openapi.json`,
    note: buildCapabilitiesNote(operationIds, input.jobType),
  };
}

export function buildPlatformOpenApiDocument(input: {
  jobId: string;
  jobType?: string | null;
  operationIds: readonly string[];
}): Record<string, unknown> {
  const allowed = input.operationIds
    .map((operationId) => getPlatformOperation(operationId, { jobType: input.jobType }))
    .filter((definition): definition is PlatformOperationDefinition => definition !== null);
  const operationSchemas = Object.fromEntries(
    allowed.map((definition) => [definition.operationId, definition.inputSchema]),
  );
  const paths: Record<string, unknown> = {
    [CAPABILITIES_PATH]: {
      get: {
        operationId: "discoverJobCapabilities",
        summary: "Discover the current Job capability projection",
        security: [{ capabilityBearer: [] }],
        parameters: [
          { name: "jobId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          {
            name: "view",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["full", "compact"], default: "full" },
            description: "Projection density: full returns complete input_schema, descriptions, and per-operation URLs; compact returns a lightweight index with required_fields and a top-level operation_url_template for on-demand schema fetch via GET /operations/:operationId.",
          },
        ],
        responses: {
          "200": {
            description: "Allowed operations for this Job",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    {
                      type: "object",
                      required: ["job_id", "project_id", "expires_at", "operation_ids", "operations", "openapi_url", "note"],
                      properties: {
                        view: { type: "string", enum: ["full"] },
                        job_id: { type: "string", format: "uuid" },
                        project_id: { type: "string", format: "uuid" },
                        canvas_id: { type: "string", nullable: true },
                        expires_at: { type: "string", format: "date-time" },
                        operation_ids: { type: "array", items: { type: "string" } },
                        operations: { type: "array", items: operationFullSchema() },
                        openapi_url: { type: "string" },
                        note: { type: "string" },
                      },
                    },
                    {
                      type: "object",
                      required: ["view", "job_id", "project_id", "expires_at", "operation_url_template", "operation_ids", "operations", "openapi_url", "note"],
                      properties: {
                        view: { type: "string", enum: ["compact"] },
                        job_id: { type: "string", format: "uuid" },
                        project_id: { type: "string", format: "uuid" },
                        canvas_id: { type: "string", nullable: true },
                        expires_at: { type: "string", format: "date-time" },
                        operation_url_template: { type: "string" },
                        operation_ids: { type: "array", items: { type: "string" } },
                        operations: { type: "array", items: operationCompactSchema() },
                        openapi_url: { type: "string" },
                        note: { type: "string" },
                      },
                    },
                  ],
                },
              },
            },
          },
          "400": { description: "Invalid capabilities view parameter", content: { "application/json": { schema: errorSchema() } } },
          "401": { description: "Capability token is missing, invalid, expired, or revoked", content: { "application/json": { schema: errorSchema() } } },
          "409": { description: "Job is no longer active", content: { "application/json": { schema: errorSchema() } } },
        },
      },
    },
    [OPENAPI_PATH]: {
      get: {
        operationId: "discoverJobOpenApi",
        summary: "Discover the current Job OpenAPI projection",
        security: [{ capabilityBearer: [] }],
        responses: {
          "200": { description: "Dynamic Job-scoped OpenAPI document", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
  };

  for (const definition of allowed) {
    const concretePath = `${JOB_PATH}/operations/${definition.operationId}`;
    paths[concretePath] = {
      get: {
        operationId: `describe_${definition.operationId}`,
        summary: `Describe ${definition.operationId}`,
        security: [{ capabilityBearer: [] }],
        parameters: [
          { name: "jobId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          ...(["mark_job_done", "submit_hub_decision", "request_human"].includes(definition.operationId) ? [{ name: "receipt_key", in: "query", required: false, schema: { type: "string", format: "uuid" }, description: "Read the original durable result only; this does not restore live state. A 404 receipt lookup does not prove no side effects occurred and never authorizes replaying with a new Idempotency-Key. After response loss and persisted_deferred lookup, POST the unchanged original key/payload (and completion revision when applicable) to restore only the original active Attempt handler. Plan receipts require plan_basis on the accepted proposal. Requires the active Job capability." }] : []),
          ...(definition.operationId === "request_shared_asset" ? [{ name: "receipt_key", in: "query", required: false, schema: { type: "string", format: "uuid" }, description: "Read-only lookup and reconciliation status for a prior request_shared_asset Idempotency-Key in this Job/Attempt. Returns read_path only when delivery is settled as delivered; effect_pending/unknown entries never auto-replay." }] : []),
        ],
        responses: {
          "200": {
            description: ["mark_job_done", "submit_hub_decision", "request_human", "request_shared_asset"].includes(definition.operationId) ? "Operation contract without receipt_key; original durable result or reconciliation status with receipt_key" : "Operation contract",
            content: {
              "application/json": {
                schema: ["mark_job_done", "submit_hub_decision", "request_human", "request_shared_asset"].includes(definition.operationId) ? { type: "object", additionalProperties: true } : {
                  type: "object",
                  required: ["operation_id", "summary", "description", "input_schema", "read_only", "note"],
                  properties: {
                    operation_id: { type: "string", const: definition.operationId },
                    summary: { type: "string" },
                    description: { type: "string" },
                    read_only: { type: "boolean" },
                    event_type: { type: "string", nullable: true },
                    input_schema: definition.inputSchema,
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          "403": { description: "Operation is not in the token allowlist", content: { "application/json": { schema: errorSchema() } } },
        },
      },
      post: {
        // The POST operationId is deliberately identical to the existing MCP
        // tool name so adapters can choose either transport by logical name.
        operationId: definition.operationId,
        summary: definition.summary,
        description: definition.description,
        security: [{ capabilityBearer: [] }],
        parameters: [
          { name: "jobId", in: "path", required: true, schema: { type: "string", format: "uuid" } },
          { name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", format: "uuid" } },
          { name: "X-DeepSonar-Event-Id", in: "header", required: false, schema: { type: "string", format: "uuid" }, description: "For mark_job_done and Plan decisions this must equal Idempotency-Key when supplied." },
          ...(definition.operationId === "mark_job_done" ? [{ name: "X-DeepSonar-Proposal-Revision", in: "header", required: true, schema: { type: "integer", minimum: 0, maximum: 9999 }, description: "Initial 0; use the next revision from rejection feedback for corrected semantics, retaining the original revision for transport retries." }] : []),
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: definition.inputSchema,
            },
          },
        },
        responses: {
          "200": { description: definition.operationId === "mark_job_done" ? "Durable completion receipt: accepted, operation, receipt_ref, receipt_status=persisted_deferred, proposal_revision, note. This is not effect settlement." : "Handler result with next-action note", content: { "application/json": { schema: { type: "object", additionalProperties: true, properties: { note: { type: "string" } } } } } },
          "400": { description: "Input or idempotency key is invalid", content: { "application/json": { schema: errorSchema() } } },
          "403": { description: "Operation is not in the token allowlist", content: { "application/json": { schema: errorSchema() } } },
          "409": { description: "Idempotency key conflicts or Job is no longer active", content: { "application/json": { schema: errorSchema() } } },
          "413": { description: `请求体超过 ${CONTROL_REQUEST_BODY_MAX_BYTES} 字节。CONTROL_BODY_TOO_LARGE（model_correctable，retryable=false）：本次操作未执行，缩小请求后用新的 Idempotency-Key 重提。`, content: { "application/json": { schema: errorSchema() } } },
          "422": { description: "Scheduler semantic validation rejected the operation", content: { "application/json": { schema: errorSchema() } } },
          "429": { description: "Scheduler semantic-event budget is temporarily exhausted", content: { "application/json": { schema: errorSchema() } } },
          "500": { description: "Runtime handler failed without a business rejection", content: { "application/json": { schema: errorSchema() } } },
          "503": { description: "运行处理器未注册、服务暂不可用或回执待核实。DATABASE_CONFLICT_EXHAUSTED 表示本次事务已整体回滚（transient_retryable），可稍后用原 Idempotency-Key 和相同请求重试。其他错误按 retryable 和修复反馈处理。", content: { "application/json": { schema: errorSchema() } } },
        },
      },
    };
  }

  // The operation schema is only reachable through the allowlisted operation
  // path. Keep a compact vendor extension for clients that want to inspect all
  // schemas without exposing a management API.
  const allowedOperationIds = [...input.operationIds].filter((operationId) => Boolean(PLATFORM_OPERATION_REGISTRY[operationId]));
  const openApiNote = buildOpenApiNote(allowedOperationIds);
  return {
    openapi: "3.0.3",
    info: { title: "DeepSonar Job Control API", version: "1", description: openApiNote },
    paths,
    components: {
      securitySchemes: {
        capabilityBearer: { type: "http", scheme: "bearer", bearerFormat: "deepsonarcap_*" },
      },
      schemas: operationSchemas,
    },
    "x-deepsonar-job-id": input.jobId,
    "x-deepsonar-allowed-operation-ids": allowedOperationIds,
    "x-deepsonar-note": openApiNote,
  };
}

export const PLATFORM_CONTROL_ROUTE_PATHS = Object.freeze({
  capabilities: "/control/v1/jobs/:jobId/capabilities",
  openapi: "/control/v1/jobs/:jobId/openapi.json",
  operation: "/control/v1/jobs/:jobId/operations/:operationId",
});
