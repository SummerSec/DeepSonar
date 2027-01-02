import {
  contextIdentity, MODEL_REQUEST_POLICY_BASE_URL, runRealAgent,
} from "@deepsonar/runtime-sandbox";
import { sql } from "./db.js";
import { asSqlExecutor } from "./db-types.js";
import { config } from "./config.js";
import { frozenPiRpcLimits } from "./runtime-knobs.js";
import { registerJobEvidenceSecrets } from "./evidence.js";
import { mintJobToken } from "./gateway.js";
import { recordDurableSystemAudit } from "./audit.js";
import { runner } from "./runtime.js";
import { recordRuntimeProcessEvidence } from "./runtime-process-evidence.js";
import { recordPrivateJobFilesFailure } from "./metrics.js";
import { materializeProviderSettings, routeMaterializedProviderFilesThroughGateway } from "./provider-settings.js";
import { createJobRuntimeContext, persistJobRuntimeContext } from "./domains/context/index.js";
import { updateAttemptSession, settleAttemptTerminal } from "./domains/job-attempt/application.js";
import { createSqlJobLifecycleApplication } from "./domains/job-lifecycle/application.js";
import { canStartNativeStatusSummary, type NativeSummaryResume } from "./domains/job-lifecycle/native-status-recovery.js";
import { sealPtyCheckpoint } from "./domains/job-lifecycle/pty-checkpoint.js";
import { lockContinuationBudget } from "./domains/job-control/continuation-budget.js";
import { pauseHumanExecutionClock, remainingHumanExecutionMs } from "./domains/job-control/human-continuation-clock.js";
import { readCheckpointProcessBaseline } from "./domains/job-control/human-checkpoint-process.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";

const INPUT = "job.native_status_summary_input";
const COMPLETE = "job.native_status_summary_completed";

/** 固定的内部只读任务。模型只负责返回该项目同一份计数。 */
export async function executeNativeStatusSummary(job: Record<string, unknown>, attemptId: string, sandboxId: string, resume?: NativeSummaryResume) {
  const jobId = String(job.id), projectId = String(job.project_id);
  const snapshot = job.agent_snapshot_json as AgentRuntimeSnapshot;
  const provider = snapshot.agent_cli;
  const model = snapshot.model;
  if (provider !== "pi" || !model || snapshot.credential_provider !== "anthropic" || !snapshot.credential_id) {
    throw new Error("NATIVE_STATUS_SUMMARY_PROVIDER_DENIED");
  }

  const counts = await sql.begin(async raw => {
    const tx = asSqlExecutor(raw);
    await lockContinuationBudget(tx, jobId);
    if (!await canStartNativeStatusSummary(tx, jobId, attemptId, resume, true)) throw new Error("PTY_RECOVERY_EXECUTION_UNAUTHORIZED");
    if (resume) {
      const rows = await tx`SELECT l.after_json->'pending' AS pending,l.after_json->'running' AS running
        FROM audit_logs l JOIN job_attempts a ON a.job_id=${jobId} AND a.attempt_no=1
          AND l.after_json->>'attempt_id'=a.id::text
        WHERE l.action=${INPUT} AND l.resource_type='job' AND l.resource_id=${jobId} AND l.project_id=${projectId}
          AND l.actor_type='system' AND l.actor_id='scheduler' AND l.result='ok' LIMIT 2`;
      if (rows.length !== 1) throw new Error("NATIVE_STATUS_SUMMARY_INPUT_MISSING");
      return rows[0]!;
    }
    const [result] = await tx`SELECT count(*) FILTER (WHERE status='pending')::int AS pending,
      count(*) FILTER (WHERE status='running')::int AS running FROM jobs WHERE project_id=${projectId} AND id<>${jobId}`;
    await recordDurableSystemAudit({ action: INPUT, projectId, resourceType: "job", resourceId: jobId,
      after: { attempt_id: attemptId, ...result } }, tx);
    return result!;
  });
  if (![counts.pending, counts.running].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("NATIVE_STATUS_SUMMARY_INPUT_INVALID");
  }
  const expected = `待处理 ${counts.pending}，运行中 ${counts.running}。`;
  const input = resume ? "请从已有会话逐字返回上一回合的内部状态摘要。只返回摘要。" :
    `只逐字返回下面这行内部平台状态摘要。\n${expected}`;
  const runtimeContext = createJobRuntimeContext({
    attemptId, adapterId: snapshot.agent_runtime.adapter_id, adapterVersion: snapshot.agent_runtime.adapter_version,
    runtimeIdentity: snapshot.runtime_image.image_digest ?? snapshot.runtime_image.image_ref,
    compactionPolicy: snapshot.agent_runtime.capabilities.contextCompactionPolicy, initialInput: input,
  });

  const host = await runner.ensureHost({ sandboxId });
  const processBaseline = resume ? undefined : await readCheckpointProcessBaseline(host);
  // Gateway 的冻结策略按同一 Job 累计请求。此处只铸造当前 Attempt 用的短期凭据。
  const token = await mintJobToken({ jobId, projectId, credentialId: snapshot.credential_id,
    allowedModels: [...new Set([model, snapshot.upstream_model ?? model])], workload: "main" });
  registerJobEvidenceSecrets(jobId, [token.plaintext]);
  const env = { DEEPSONAR_ALLOW_EGRESS: "0", DEEPSONAR_REQUEST_POLICY_UPSTREAM: config.gateway.sandboxUrl, PI_OFFLINE: "1" };
  const workspaceFiles: Record<string, string> = {};
  if (provider === "pi") {
    const files = materializeProviderSettings({ agentCli: provider, overrides: { model, frozen_provider: "anthropic" },
      settingsConfig: { providers: { anthropic: {
        baseUrl: MODEL_REQUEST_POLICY_BASE_URL, api: "anthropic-messages", models: [{ id: model }],
      } } } });
    for (const file of routeMaterializedProviderFilesThroughGateway({ agentCli: provider, files,
      gatewayBaseUrl: MODEL_REQUEST_POLICY_BASE_URL, jobToken: token.plaintext })) {
      workspaceFiles[`/workspace/.deepsonar-home/${file.path}`] = file.content;
    }
  }
  await persistJobRuntimeContext(sql, jobId, runtimeContext);
  if (!await canStartNativeStatusSummary(sql, jobId, attemptId, resume)) throw new Error("PTY_RECOVERY_EXECUTION_UNAUTHORIZED");
  const result = await runRealAgent(host, {
    provider, piRpc: frozenPiRpcLimits(snapshot.runtime_knobs), model, modelProvider: provider === "pi" ? "anthropic" : undefined,
    runtimeImageKey: snapshot.runtime_image.image_key, adapter: snapshot.agent_runtime,
    contextIdentity: contextIdentity(runtimeContext), input, env, workspaceFiles, readOnlyConversation: true,
    privateCredentials: { gatewayToken: token.plaintext }, secretValues: [token.plaintext],
    ...(resume ? { nativeCheckpointSession: resume.session } : {}),
    beforeNativeConversationStart: () => sql.begin(async raw => {
      const tx = asSqlExecutor(raw);
      await lockContinuationBudget(tx, jobId);
      if (!await canStartNativeStatusSummary(tx, jobId, attemptId, resume, true)) throw new Error("PTY_RECOVERY_EXECUTION_UNAUTHORIZED");
    }),
    onSessionIdentity: async identity => { await updateAttemptSession(sql, attemptId, identity); },
    onProcessDiagnostic: observation => recordRuntimeProcessEvidence(sql, { jobId, attemptId, sandboxId }, observation).then(() => {}),
    onPrivateJobFilesFailure: ({ operation, reason }) => { recordPrivateJobFilesFailure(operation, reason); },
    onPtyCheckpoint: resume ? undefined : async ({ sessionId, readSession }) => {
      await sealPtyCheckpoint(sql, { jobId, attemptId, sandboxId, sessionId, host, readSession,
        processBaseline, excludedPaths: Object.keys(workspaceFiles), secrets: [token.plaintext] });
    },
  });
  if (result.error) throw new Error(result.error);
  if (result.terminalOutcome !== "success" || result.text.trim() !== expected) throw new Error("NATIVE_STATUS_SUMMARY_RESULT_INVALID");

  await sql.begin(async raw => {
    const tx = asSqlExecutor(raw);
    await lockContinuationBudget(tx, jobId);
    if (!await canStartNativeStatusSummary(tx, jobId, attemptId, resume, true) || (await remainingHumanExecutionMs(tx, jobId) ?? 0) <= 0) {
      throw new Error("NATIVE_STATUS_SUMMARY_COMPLETION_DENIED");
    }
    await pauseHumanExecutionClock(tx, jobId, attemptId);
    if (!await createSqlJobLifecycleApplication(tx).transitionJob(jobId, "succeeded", { finished_at: new Date() })
      || !await settleAttemptTerminal(tx, jobId, "succeeded", { summary: expected })) throw new Error("NATIVE_STATUS_SUMMARY_COMPLETION_DENIED");
    await recordDurableSystemAudit({ action: COMPLETE, projectId, resourceType: "job", resourceId: jobId,
      after: { attempt_id: attemptId, session_id: resume?.session.sessionId ?? result.session?.sessionId,
        pending: counts.pending, running: counts.running } }, tx);
  });
}
