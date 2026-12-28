import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { ControlInputError } from "../../control-input.js";
import type { sql } from "../../db.js";
import {
  PLAN_OUTPUT_ATTEMPT_MAX_BYTES,
  PLAN_OUTPUT_FILE_MAX_BYTES,
  type RetainedPlanOutputArtifact,
} from "../../evidence.js";
import { criterionEvidenceBudget, type EvidenceReadBudget } from "./criterion-evidence.js";
import { contentSha256 } from "./criterion-model.js";
import { taskContext, type TaskContext } from "./execution.js";
import { PlanTaskOutput } from "./execution-output.js";

const HEX_SHA256_RE = /^[a-f0-9]{64}$/;
const FORBIDDEN_WORKSPACE_ROOTS = new Set([
  ".deepsonar",
  ".deepsonar-home",
  ".claude",
  ".codex",
  ".opencode",
]);

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function expectedOutputsFromPayload(jobPayloadJson: unknown): string[] {
  const intent = asRecord(asRecord(jobPayloadJson).intent);
  const raw = intent.expected_outputs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function formatPlanOutputTemplate(ctx: TaskContext, expectedOutputs: readonly string[]): string {
  return JSON.stringify({
    title: "输出摘要标题",
    description: "说明本轮实际执行步骤、覆盖范围、产出文件与仍未知边界。",
    artifact: {
      evidence: [{
        statement: "保留的执行输出文件",
        uri: "/workspace/output.md",
        sha256: "<64位小写hex>",
      }],
      extensions: {
        "plan.output": {
          v: 2,
          objective_id: ctx.objective_id,
          objective_revision: ctx.objective_revision,
          task_id: ctx.task_id,
          task_sha256: ctx.task_sha256,
          expected_outputs: [...expectedOutputs],
        },
      },
    },
  });
}

/** 生成 Plan v2 子任务运行时提示，统一指引 Worker 通过 emit_fact 交付 /workspace 留存文件。 */
export function buildPlanTaskWorkerPrompt(
  workerPrompt: string,
  planTask: {
    taskId: string;
    taskContext: Record<string, unknown>;
    expectedOutputs: readonly string[];
  },
): string {
  const contract = {
    extension: "plan.output",
    v: 2,
    objective_id: planTask.taskContext.objective_id,
    objective_revision: planTask.taskContext.objective_revision,
    task_id: planTask.taskId,
    task_sha256: planTask.taskContext.task_sha256,
    expected_outputs: planTask.expectedOutputs,
  };
  const maxFileMiB = PLAN_OUTPUT_FILE_MAX_BYTES / (1024 * 1024);
  const maxAttemptMiB = PLAN_OUTPUT_ATTEMPT_MAX_BYTES / (1024 * 1024);
  return `${workerPrompt}

Scheduler PlanTask output contract (association only; never completion authority):
${JSON.stringify(contract)}
Save each named output file under /workspace/... (1B..${maxFileMiB}MiB per file, <= ${maxAttemptMiB}MiB total per Attempt). Submit every expected output through **emit_fact** (NOT emit_finding) with artifact.extensions["plan.output"] containing v, objective_id, objective_revision, task_id, task_sha256, and the exact covered expected_outputs. Attach artifact.evidence items with the /workspace/... uri and its exact 64-lowercase-hex sha256 (do not use placeholder strings). The platform retains those bytes under the current Attempt before accepting emit_fact and returns RepairFeedback if anything fails. Still report confirmed vulnerabilities with emit_finding; negative or no-vulnerability results must also be saved to /workspace/... and submitted via emit_fact. A done summary, missing bytes, or a different output label cannot fulfill a dependency.
Dependency output references:
${JSON.stringify(planTask.taskContext.dependency_outputs ?? [])}`;
}

/** emit_finding 严格 schema 不支持 artifact；提前返回可修正反馈指向 emit_fact。 */
export function assertEmitFindingHasNoPlanOutput(rawPayload: unknown): void {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) return;
  if (!Object.prototype.hasOwnProperty.call(rawPayload, "artifact")) return;
  throw new ControlInputError(
    "invalid_payload",
    "emit_finding 不支持 artifact 字段。Plan v2 的 artifact.extensions[\"plan.output\"] 输出必须改用 emit_fact 提交；漏洞候选本体仍用 emit_finding 提交。",
    "artifact",
  );
}

function normalizeWorkspaceEvidencePath(uri: string): string | null {
  if (!uri || uri.includes("\\") || uri.includes("\0")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(uri)) return null;
  const rel = uri.startsWith("/workspace/") ? uri.slice("/workspace/".length) : (uri.startsWith("/") ? "" : uri);
  if (!rel) return null;
  const segments = rel.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  const top = segments[0]!;
  if (FORBIDDEN_WORKSPACE_ROOTS.has(top) || top.startsWith(".deepsonar-credentials-")) return null;
  return `/workspace/${segments.join("/")}`;
}

async function boundedReadFile(
  filePath: string,
  rootDir: string,
  maxBytes: number,
  budget: EvidenceReadBudget,
): Promise<Buffer> {
  const resolved = await realpath(filePath);
  if (resolved !== path.resolve(filePath) || !resolved.startsWith(rootDir + path.sep)) {
    throw new Error("scope");
  }
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes || info.size + 1 > budget.bytes) {
      throw new Error("budget");
    }
    budget.bytes -= info.size + 1;
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = await handle.read(buffer, offset, buffer.length - offset, null);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    if (offset !== info.size) throw new Error("changed");
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function inspectPreFinalizedAttemptEvidence(
  jobId: string,
  attemptId: string,
  evidence: readonly { id: string; uri: string | null; sha256: string | null }[],
  budget: EvidenceReadBudget,
  blobDir?: string,
): Promise<{ ids: string[]; digests: string[]; reasons: string[] }> {
  if (!evidence.length || evidence.length > 8) {
    return { ids: [], digests: [], reasons: ["evidence_missing_or_over_limit"] };
  }
  const reasons: string[] = [];
  const digests: string[] = [];
  try {
    const blobRoot = await realpath(blobDir ?? (await import("../../config.js")).config.storage.blobDir);
    const jobRoot = await realpath(path.join(blobRoot, "jobs", jobId));
    if (jobRoot !== path.join(blobRoot, "jobs", jobId)) throw new Error("scope");
    const raw = await boundedReadFile(path.join(jobRoot, "manifest.json"), jobRoot, 256 * 1024, budget);
    const manifest = JSON.parse(raw.toString("utf8"));
    if (
      manifest.job_id !== jobId
      || manifest.inflight
      || manifest.synthetic
      || manifest.capture_error
      || manifest.truncated
      || !Array.isArray(manifest.files)
    ) {
      throw new Error("manifest");
    }
    for (const item of evidence) {
      const uri = item.uri ?? "";
      const relative = uri.startsWith(`jobs/${jobId}/`) ? uri.slice(`jobs/${jobId}/`.length) : uri;
      if (
        !relative.startsWith(`attempts/${attemptId}/`)
        || relative.includes("\\")
        || relative.split("/").some((part) => part === ".." || part === "." || !part)
      ) {
        reasons.push("evidence_scope_mismatch");
        continue;
      }
      const files = manifest.files.filter((file: { path?: unknown }) => file.path === relative);
      if (
        files.length !== 1
        || files[0].inflight
        || !HEX_SHA256_RE.test(item.sha256 ?? "")
        || files[0].sha256 !== item.sha256
      ) {
        reasons.push("evidence_manifest_mismatch");
        continue;
      }
      const bytes = await boundedReadFile(path.join(jobRoot, relative), jobRoot, PLAN_OUTPUT_FILE_MAX_BYTES, budget);
      const digest = sha256Hex(bytes);
      digests.push(digest);
      if (digest !== item.sha256 || bytes.length !== files[0].bytes) {
        reasons.push("evidence_content_mismatch");
      }
    }
  } catch {
    reasons.push("evidence_unavailable_or_budget_exceeded");
  }
  return { ids: evidence.map((item) => item.id), digests, reasons: [...new Set(reasons)] };
}

function mapWorkspaceReadError(error: unknown, workspacePath: string, index: number): ControlInputError {
  const detail = error instanceof Error ? error.message : String(error);
  const field = `artifact.evidence.${index}.uri`;
  if (detail.includes("asset_file_too_large")) {
    return new ControlInputError(
      "invalid_payload",
      `证据文件 ${workspacePath} 超过单文件 2MiB 上限；请拆分或精简后重新提交 emit_fact。`,
      field,
    );
  }
  if (detail.includes("shared_asset_source_path_forbidden")) {
    return new ControlInputError(
      "invalid_payload",
      `禁止读取受保护控制目录文件 ${workspacePath}；请将输出保存在 /workspace 普通子目录后重新提交 emit_fact。`,
      field,
    );
  }
  if (detail.includes("shared_asset_source_not_regular_file")) {
    return new ControlInputError(
      "invalid_payload",
      `证据路径 ${workspacePath} 必须是普通文件且不得为符号链接；请写入普通文件后重新提交 emit_fact。`,
      field,
    );
  }
  return new ControlInputError(
    "invalid_payload",
    `无法读取工作区证据文件 ${workspacePath}；请确认文件已写入 /workspace 且非空、不超过 2MiB 后重新提交 emit_fact。`,
    field,
  );
}

function mapRetainError(error: unknown, workspacePath: string, index: number): ControlInputError {
  const code = String((error as { code?: string })?.code ?? "");
  const field = `artifact.evidence.${index}.uri`;
  if (code === "PLAN_OUTPUT_SECRET_DETECTED") {
    return new ControlInputError(
      "invalid_payload",
      `证据文件 ${workspacePath} 包含本 Job 受保护凭据或令牌原值；请移除敏感信息并重新计算 sha256 后再提交 emit_fact。`,
      field,
    );
  }
  if (code === "PLAN_OUTPUT_BUDGET_EXCEEDED") {
    return new ControlInputError(
      "invalid_payload",
      `本次 Attempt 的 plan_output 留存配额已超限（最多 32 个文件、合计 8MiB）；请精简或合并输出文件后再提交 emit_fact。`,
      field,
    );
  }
  if (code === "PLAN_OUTPUT_INVALID_SIZE") {
    return new ControlInputError(
      "invalid_payload",
      `证据文件 ${workspacePath} 大小必须介于 1 字节与 2MiB 之间。`,
      field,
    );
  }
  throw error;
}

/**
 * 在 emit_fact 落库前校验 Plan v2 plan.output 契约，并将 /workspace/... 证据文件
 * 留存到宿主当前 Attempt 的 outputs 目录与 manifest.json。
 */
export async function prepareRuntimePlanOutputFact(input: {
  jobId: string;
  attemptId: string;
  jobPayloadJson: unknown;
  factPayload: unknown;
  readWorkspaceFile(filePath: string, maxBytes: number): Promise<Buffer>;
  retainArtifact(artifact: { name: string; content: Buffer }): Promise<RetainedPlanOutputArtifact>;
  blobDir?: string;
}): Promise<unknown> {
  const payload = asRecord(input.factPayload);
  const artifact = asRecord(payload.artifact);
  const extensions = asRecord(artifact.extensions);
  if (!Object.prototype.hasOwnProperty.call(extensions, "plan.output")) {
    return input.factPayload;
  }

  const ctx = taskContext(asRecord(input.jobPayloadJson).plan_context);
  if (!ctx) {
    throw new ControlInputError(
      "invalid_payload",
      "当前 Job 不是 Plan v2 子任务，不得提交 artifact.extensions[\"plan.output\"]。",
      "artifact.extensions.plan.output",
    );
  }

  const allowedOutputs = expectedOutputsFromPayload(input.jobPayloadJson);
  const parsedBinding = PlanTaskOutput.safeParse(extensions["plan.output"]);
  if (!parsedBinding.success) {
    throw new ControlInputError(
      "invalid_payload",
      `artifact.extensions["plan.output"] 参数不符合契约。请按以下模板修正后用新 Idempotency-Key 重提 emit_fact：${formatPlanOutputTemplate(ctx, allowedOutputs)}`,
      "artifact.extensions.plan.output",
    );
  }
  const binding = parsedBinding.data;
  if (
    binding.objective_id !== ctx.objective_id
    || binding.objective_revision !== ctx.objective_revision
    || binding.task_id !== ctx.task_id
    || binding.task_sha256 !== ctx.task_sha256
  ) {
    throw new ControlInputError(
      "invalid_payload",
      `plan.output 身份字段与当前 PlanTask 不一致。必须原样填写 objective_id=${ctx.objective_id}、objective_revision=${ctx.objective_revision}、task_id=${ctx.task_id}、task_sha256=${ctx.task_sha256}。`,
      "artifact.extensions.plan.output",
    );
  }
  const allowedSet = new Set(allowedOutputs);
  if (allowedSet.size > 0 && binding.expected_outputs.some((name) => !allowedSet.has(name))) {
    throw new ControlInputError(
      "invalid_payload",
      `plan.output.expected_outputs 包含未声明的输出名。本任务允许值为：${JSON.stringify(allowedOutputs)}。`,
      "artifact.extensions.plan.output.expected_outputs",
    );
  }

  const evidenceList = artifact.evidence;
  if (!Array.isArray(evidenceList) || evidenceList.length === 0 || evidenceList.length > 8) {
    throw new ControlInputError(
      "invalid_payload",
      "带 plan.output 的 emit_fact 必须提供 1 到 8 条 artifact.evidence，并指向本轮 /workspace/... 实际输出文件。",
      "artifact.evidence",
    );
  }

  const rewrittenEvidence: Record<string, unknown>[] = [];
  const budget = criterionEvidenceBudget();
  for (let i = 0; i < evidenceList.length; i += 1) {
    const item = asRecord(evidenceList[i]);
    const rawUri = typeof item.uri === "string" ? item.uri.trim() : "";
    const rawSha = item.sha256;
    if (rawSha !== undefined && (typeof rawSha !== "string" || !HEX_SHA256_RE.test(rawSha))) {
      throw new ControlInputError(
        "invalid_payload",
        `artifact.evidence[${i}].sha256 必须是文件内容的 64 位小写十六进制 SHA-256，不得填写占位符文本。`,
        `artifact.evidence.${i}.sha256`,
      );
    }
    if (!rawUri) {
      throw new ControlInputError(
        "invalid_payload",
        `artifact.evidence[${i}].uri 必须指向 /workspace/... 实际文件或当前 Attempt 已留存路径。`,
        `artifact.evidence.${i}.uri`,
      );
    }

    const relativeAttemptPath = rawUri.startsWith(`jobs/${input.jobId}/`)
      ? rawUri.slice(`jobs/${input.jobId}/`.length)
      : rawUri;
    if (relativeAttemptPath.startsWith(`attempts/${input.attemptId}/`)) {
      const checked = await inspectPreFinalizedAttemptEvidence(
        input.jobId,
        input.attemptId,
        [{ id: `evidence-${i}`, uri: relativeAttemptPath, sha256: typeof rawSha === "string" ? rawSha : null }],
        budget,
        input.blobDir,
      );
      if (checked.reasons.length > 0 || checked.digests.length !== 1) {
        throw new ControlInputError(
          "invalid_payload",
          `artifact.evidence[${i}] 指向的当前 Attempt 留存文件校验失败（${checked.reasons.join(", ")}）；请改为提交 /workspace/... 实际文件路径由平台自动留存。`,
          `artifact.evidence.${i}.uri`,
        );
      }
      rewrittenEvidence.push({ ...item, uri: relativeAttemptPath, sha256: checked.digests[0] });
      continue;
    }

    if (rawUri.startsWith("attempts/") || rawUri.startsWith("jobs/")) {
      throw new ControlInputError(
        "invalid_payload",
        `artifact.evidence[${i}].uri 不得引用其他 Job 或 Attempt 的路径，请改为本轮 /workspace/... 实际文件路径。`,
        `artifact.evidence.${i}.uri`,
      );
    }

    const workspacePath = normalizeWorkspaceEvidencePath(rawUri);
    if (!workspacePath) {
      throw new ControlInputError(
        "invalid_payload",
        `artifact.evidence[${i}].uri 不是安全的 /workspace/... 文件路径（禁止 URL、..、反斜杠及 .deepsonar 等控制目录）。`,
        `artifact.evidence.${i}.uri`,
      );
    }

    let bytes: Buffer;
    try {
      bytes = await input.readWorkspaceFile(workspacePath, PLAN_OUTPUT_FILE_MAX_BYTES + 1);
    } catch (error) {
      throw mapWorkspaceReadError(error, workspacePath, i);
    }
    if (bytes.byteLength <= 0 || bytes.byteLength > PLAN_OUTPUT_FILE_MAX_BYTES) {
      throw new ControlInputError(
        "invalid_payload",
        `工作区文件 ${workspacePath} 大小必须介于 1 字节与 2MiB 之间（当前 ${bytes.byteLength} 字节）。`,
        `artifact.evidence.${i}.uri`,
      );
    }
    const actualSha = sha256Hex(bytes);
    if (typeof rawSha === "string" && rawSha !== actualSha) {
      throw new ControlInputError(
        "invalid_payload",
        `artifact.evidence[${i}].sha256 与文件内容不一致（实际 ${actualSha}，提交 ${rawSha}）；请核对后重新提交 emit_fact。`,
        `artifact.evidence.${i}.sha256`,
      );
    }

    let retained: RetainedPlanOutputArtifact;
    try {
      retained = await input.retainArtifact({ name: path.posix.basename(workspacePath), content: bytes });
    } catch (error) {
      throw mapRetainError(error, workspacePath, i);
    }
    rewrittenEvidence.push({ ...item, uri: retained.path, sha256: retained.sha256 });
  }

  return {
    ...payload,
    artifact: {
      ...artifact,
      evidence: rewrittenEvidence,
    },
  };
}

/**
 * mark_job_done 进入 prepare 预留前，核对 Plan v2 子任务是否已通过 emit_fact
 * 提交并留存全部 expected_outputs 的有效字节，缺失时返回可修正反馈。
 */
export async function assertRuntimePlanTaskOutputsBeforeDone(input: {
  db: typeof sql;
  jobId: string;
  attemptId: string;
  projectId: string;
  canvasId: string | null;
  jobPayloadJson: unknown;
  controlToolNames: readonly string[];
  blobDir?: string;
}): Promise<void> {
  const ctx = taskContext(asRecord(input.jobPayloadJson).plan_context);
  if (!ctx || !input.canvasId || !input.controlToolNames.includes("emit_fact")) return;
  const requiredOutputs = expectedOutputsFromPayload(input.jobPayloadJson);
  if (requiredOutputs.length === 0) return;

  const outputs = await input.db`
    SELECT n.id::text AS node_id, a.id::text AS artifact_id, a.extensions_json,
           e.event_id::text AS event_id, e.payload_json
    FROM artifacts a
    JOIN canvas_nodes n ON n.id=a.node_id AND n.canvas_id=a.canvas_id
      AND n.body_json->>'artifact_id'=a.id::text
    JOIN events e ON e.job_id=a.job_id AND e.event_id=a.source_event_id
      AND e.attempt_id=${input.attemptId}
      AND ((a.source_operation='emit_fact' AND e.type='fact' AND n.node_type='fact')
        OR (a.source_operation='emit_finding' AND e.type='finding' AND n.node_type='finding'))
    WHERE a.project_id=${input.projectId} AND a.canvas_id=${input.canvasId}
      AND a.job_id=${input.jobId} AND a.status='submitted' AND a.superseded_at IS NULL
      AND n.verification_status IS DISTINCT FROM 'rejected'
      AND NOT EXISTS (SELECT 1 FROM findings f WHERE f.artifact_id=a.id
        AND (f.verify_status IN ('false_positive','refuted') OR f.disposition IN ('rejected_fp','archived')))
    ORDER BY a.id LIMIT 33`;

  const required = new Set(requiredOutputs);
  const covered = new Set<string>();
  const evidenceIds = new Set<string>();
  const eventIds = new Set<string>();
  const budget = criterionEvidenceBudget();
  if (outputs.length <= 32) {
    for (const output of outputs) {
      const binding = PlanTaskOutput.safeParse(output.extensions_json?.["plan.output"]);
      const eventBinding = PlanTaskOutput.safeParse(output.payload_json?.artifact?.extensions?.["plan.output"]);
      if (!binding.success || !eventBinding.success || contentSha256(binding.data) !== contentSha256(eventBinding.data)) continue;
      if (
        binding.data.objective_id !== ctx.objective_id
        || binding.data.objective_revision !== ctx.objective_revision
        || binding.data.task_id !== ctx.task_id
        || binding.data.task_sha256 !== ctx.task_sha256
        || binding.data.expected_outputs.some((name) => !required.has(name))
      ) continue;
      const evidence = await input.db<{ id: string; uri: string | null; sha256: string | null }[]>`
        SELECT id,uri,sha256 FROM artifact_evidence
        WHERE artifact_id=${output.artifact_id} ORDER BY ordinal,id LIMIT 9`;
      const retained = await inspectPreFinalizedAttemptEvidence(input.jobId, input.attemptId, evidence, budget, input.blobDir);
      if (retained.reasons.length > 0) continue;
      binding.data.expected_outputs.forEach((name) => covered.add(name));
      retained.ids.forEach((id) => evidenceIds.add(id));
      eventIds.add(String(output.event_id));
    }
  }

  const missing = requiredOutputs.filter((name) => !covered.has(name));
  if (missing.length > 0 || evidenceIds.size === 0 || evidenceIds.size > 64 || eventIds.size > 16) {
    const template = formatPlanOutputTemplate(ctx, missing.length > 0 ? missing : requiredOutputs);
    throw new ControlInputError(
      "invalid_done",
      `当前 Plan v2 子任务尚未完成全部预期输出的有效留存（缺失：${JSON.stringify(missing)}）。请先将输出文件写入 /workspace/... 并通过 emit_fact 提交带 artifact.extensions["plan.output"] 与真实 sha256 的证据，再重新调用 mark_job_done（须使用新的 Idempotency-Key 与反馈要求的下一 revision）。模板：${template}`,
      "expected_outputs",
    );
  }
}
