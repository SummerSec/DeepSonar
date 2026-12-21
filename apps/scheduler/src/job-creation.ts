import type { KnowledgeJobAssignment } from "@deepsonar/shared-types";
import type { sql } from "./db.js";
import type { CreateJobInput } from "./core.js";
import type { AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import { freezeJobRuntimeConfiguration } from "./job-runtime-freeze.js";
import { recordJobSharedAssets } from "./domains/shared-assets/index.js";
import { sha256 } from "./domains/project-knowledge/types.js";
import { isolateKnowledgeJob } from "./domains/project-knowledge/job-isolation.js";
import { recordPtyContinuationConsent } from "./domains/job-lifecycle/pty-continuation-consent.js";

/** Shared insert primitive. The caller owns snapshot admission and the complete transaction. */
export async function persistPreparedJob(
  tx: typeof sql, input: CreateJobInput,
  prepared: { snapshot: AgentRuntimeSnapshot; payload: Record<string, unknown>; priority: number; assignment?: KnowledgeJobAssignment },
) {
  const { snapshot, payload, priority, assignment } = prepared;
  const { snapshotWithKnobs: runtimeSnapshot, knobs } = await freezeJobRuntimeConfiguration(tx, input, isolateKnowledgeJob(snapshot, assignment));
  const snapshotWithKnobs = {
    ...runtimeSnapshot,
    ...(assignment ? { knowledge_assignment: assignment } : {}),
    // Trial arms receive their exact versions only through their assignment; strip shared-asset catalog & request privileges too.
    ...(assignment?.stage === "trial" ? {
      project_knowledge_catalog: { entries: [], hash: sha256("[]") },
      platform_tools: runtimeSnapshot.platform_tools.filter((tool) => tool !== "list_shared_assets" && tool !== "request_shared_asset"),
      shared_assets: [],
      shared_assets_revision: undefined,
      shared_assets_isolation_mode: "trial_arm_asset_free" as const,
      shared_assets_policy: {
        isolation_mode: "trial_arm_asset_free" as const,
        can_list_catalog: false,
        can_request_assets: false,
        allow_initial_delivery: false,
        expose_prompt_hint: false,
      },
    } : {}),
  };
  const [created] = await tx`INSERT INTO jobs ${tx({
    project_id: input.projectId, canvas_id: input.canvasId ?? null, agent_snapshot_json: snapshotWithKnobs as never,
    parent_job_id: input.parentJobId ?? null, finding_id: input.findingId ?? null, type: input.type,
    priority, payload_json: payload as never, timeout_sec: knobs.timeoutSec,
    followup_depth: input.followupDepth ?? 0, ingress_key: input.ingressKey ?? null,
  })} RETURNING *`;
  if (input.ptyContinuationConsentActorId !== undefined) {
    await recordPtyContinuationConsent(tx, created, input.ptyContinuationConsentActorId);
  }
  await recordJobSharedAssets(tx, String(created.id), snapshotWithKnobs.shared_assets ?? []);
  return { created, snapshotWithKnobs };
}
