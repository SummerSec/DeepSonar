import { mapOpenSandboxNetworkPolicy } from "@deepsonar/runtime-sandbox";
import { config } from "./config.js";
import { sql } from "./db.js";
import type { SqlExecutor } from "./db-types.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./domains/job-lifecycle/replay-licence.js";
import { frozenSnapshotAllowEgress, type AgentRuntimeSnapshot } from "./domains/role-runtime-snapshot/index.js";
import {
  pickRoundRobinWorker, sandboxPlacement, workerIsDispatchable, workerPlaneCandidates, workerStaleAfterMs,
  type WorkerPlacement,
} from "./domains/worker-nodes/index.js";
import { planAttemptSharedAssetsPreparation } from "./shared-asset-request-control.js";

const REAL_BASE_TYPES = new Set(["verify_finding", "hub_reason", "report", "goal_dispatcher"]);

export async function isRealType(type: string, db: SqlExecutor = sql): Promise<boolean> {
  if (REAL_BASE_TYPES.has(type)) return true;
  const [role] = await db`SELECT 1 FROM agent_roles WHERE name = ${type}`;
  return Boolean(role);
}

export type WorkerJob = {
  project_id: string;
  canvas_id: string | null;
  type: string;
  payload_json: unknown;
  agent_snapshot_json: AgentRuntimeSnapshot | null;
};

/** 每页只读一次容量；已领取、还没取得租约的任务也按相同约束预扣，不能从另一类节点借位。 */
export async function readWorkerAdmission(db: SqlExecutor) {
  const roles = new Map<string, boolean>();
  const audit = new Map<string, boolean>();
  async function placementFor(job: WorkerJob): Promise<WorkerPlacement> {
    if (!roles.has(job.type)) roles.set(job.type, job.type === NATIVE_PLATFORM_STATUS_SUMMARY || await isRealType(job.type, db));
    if (!roles.get(job.type)) return "isolated";
    const snapshot = job.agent_snapshot_json;
    if (!snapshot) return "local";
    const egress = frozenSnapshotAllowEgress(snapshot) === true;
    if (egress && job.canvas_id && !audit.has(job.project_id)) {
      const [policy] = await db`SELECT enabled FROM project_traffic_audit_policies WHERE project_id = ${job.project_id}`;
      audit.set(job.project_id, policy?.enabled !== false);
    }
    return sandboxPlacement({
      networkPolicy: mapOpenSandboxNetworkPolicy(egress ? "egress" : "restricted", config.gateway.proxyUpstreamUrl),
      hasVolumes: Boolean(snapshot.workspace_snapshots?.length) || planAttemptSharedAssetsPreparation(snapshot, job).createVolume,
      trafficAudit: egress && !!job.canvas_id && audit.get(job.project_id) === true,
    });
  }

  // 先读未取得租约的任务。若两次读取之间落租约，本轮至多保守少领，不能漏扣。
  const unleased = await db<WorkerJob[]>`SELECT project_id, canvas_id, type, payload_json, agent_snapshot_json
    FROM jobs j WHERE status IN ('claimed','provisioning')
      AND NOT EXISTS (SELECT 1 FROM worker_sandbox_leases l WHERE l.job_id = j.id::text)`;
  const nodes = await workerPlaneCandidates(db, "admission");
  const now = Date.now();
  const stale = workerStaleAfterMs();
  for (const job of unleased) {
    const node = pickRoundRobinWorker(nodes, now, stale, await placementFor(job));
    if (node) node.activeSandboxes++;
  }
  function countAvailableWorkerPlaneSlots(placement: WorkerPlacement): number {
    return nodes.reduce((sum, node) => workerIsDispatchable(node, now, stale, placement)
      ? sum + node.capacity.maxSandboxes - node.activeSandboxes : sum, 0);
  }
  return { placementFor, countAvailableWorkerPlaneSlots };
}
