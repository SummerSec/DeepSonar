import { KNOWLEDGE_LIMITS, type KnowledgeInputManifestEntry, type KnowledgeSourceRef } from "@deepsonar/shared-types";
import { insertAuditLog } from "../../audit.js";
import { getSharedAssetBlobStore } from "../../blob-store/index.js";
import { canonical, reject, sha256, type KnowledgeDb } from "./types.js";
import { writeKnowledgeBlob, readKnowledgeBlob } from "./blobs.js";
import { pageKnowledgeInput } from "./input-page.js";

export interface KnowledgeActor { jobId: string; projectId: string; attemptId: string; canvasId: string | null; snapshot: Record<string, unknown> }
export interface KnowledgeSourceRefLocation { fieldName?: "source_refs" | "evidence_refs"; index?: number }

const SOURCE_REF_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sourceRefPath(location?: KnowledgeSourceRefLocation): string {
  const fieldName = location?.fieldName ?? "source_refs";
  return location?.index !== undefined ? `${fieldName}[${location.index}]` : fieldName;
}

function assertValidSourceRefUuid(ref: KnowledgeSourceRef, itemPath: string): void {
  if (!SOURCE_REF_UUID_RE.test(ref.ref)) {
    return reject(
      "KNOWLEDGE_SOURCE_REF_INVALID",
      `${ref.kind} ref must be a platform UUID (copied from emit_fact.knowledge_source_refs or shared asset version_id), not a workspace file path`,
      `${itemPath}.ref`,
    );
  }
}

export function computeFactSourceHash(row: { id: unknown; body_json: unknown; verification_status: unknown }): string {
  return sha256(canonical({ kind: "fact", id: row.id, body: row.body_json, verification_status: row.verification_status }));
}

export function computeEvidenceSourceHash(row: { id: unknown; statement: unknown; payload_json: unknown; sha256: unknown }): string {
  return sha256(canonical({ kind: "evidence", id: row.id, statement: row.statement, payload: row.payload_json, sha256: row.sha256 }));
}

export async function resolveKnowledgeSource(
  db: KnowledgeDb,
  actor: KnowledgeActor,
  ref: KnowledgeSourceRef,
  location?: KnowledgeSourceRefLocation,
): Promise<KnowledgeInputManifestEntry> {
  const itemPath = sourceRefPath(location);
  const hashPath = `${itemPath}.content_hash`;
  assertValidSourceRefUuid(ref, itemPath);
  let payload: unknown;
  if (ref.kind === "asset") {
    const [row] = await db`SELECT v.content_sha256,v.bytes,b.blob_uri FROM shared_asset_versions v
      JOIN shared_assets a ON a.id=v.asset_id LEFT JOIN job_shared_asset_versions j ON j.version_id=v.id AND j.job_id=${actor.jobId}
      JOIN shared_asset_blobs b ON b.content_sha256=v.content_sha256
      WHERE v.id=${ref.ref} AND a.project_id=${actor.projectId} AND (j.job_id IS NOT NULL OR v.created_by_job_id=${actor.jobId})`;
    if (!row) return reject("KNOWLEDGE_SCOPE_DENIED", "Asset is not frozen for this Job", itemPath);
    if (row.content_sha256 !== ref.content_hash) return reject("KNOWLEDGE_HASH_MISMATCH", "Asset version hash changed", hashPath);
    if (Number(row.bytes) > KNOWLEDGE_LIMITS.readBytes) return reject("KNOWLEDGE_INPUT_TOO_LARGE", "Asset exceeds the bounded knowledge input budget", itemPath);
    const bytes = await getSharedAssetBlobStore().get(String(row.blob_uri));
    if (bytes.length !== Number(row.bytes) || sha256(bytes) !== ref.content_hash) return reject("KNOWLEDGE_STORAGE_CORRUPTED", "Asset bytes fail verification", itemPath);
    if (bytes.length > KNOWLEDGE_LIMITS.readBytes) return reject("KNOWLEDGE_INPUT_TOO_LARGE", "Asset exceeds bounded knowledge input; select a smaller source", itemPath);
    payload = { kind: "asset", version_id: ref.ref, content_hash: ref.content_hash, content: bytes.toString("base64") };
  } else if (ref.kind === "fact") {
    const [row] = await db`SELECT n.id,n.body_json,n.verification_status FROM canvas_nodes n
      WHERE n.id=${ref.ref} AND n.node_type='fact' AND n.job_id=${actor.jobId} AND n.canvas_id=${actor.canvasId}`;
    if (!row) return reject("KNOWLEDGE_SCOPE_DENIED", "Fact is not in this Job scope", itemPath);
    payload = { kind: "fact", id: row.id, body: row.body_json, verification_status: row.verification_status };
    if (computeFactSourceHash({ id: row.id, body_json: row.body_json, verification_status: row.verification_status }) !== ref.content_hash) return reject("KNOWLEDGE_HASH_MISMATCH", "Fact hash mismatch", hashPath);
  } else {
    const [row] = await db`SELECT e.id,e.statement,e.payload_json,e.sha256 FROM artifact_evidence e
      JOIN artifacts a ON a.id=e.artifact_id WHERE e.id=${ref.ref} AND a.project_id=${actor.projectId} AND a.job_id=${actor.jobId}`;
    if (!row) return reject("KNOWLEDGE_SCOPE_DENIED", "Evidence is not in this Job scope", itemPath);
    payload = { kind: "evidence", id: row.id, statement: row.statement, payload: row.payload_json, sha256: row.sha256 };
    if (computeEvidenceSourceHash({ id: row.id, statement: row.statement, payload_json: row.payload_json, sha256: row.sha256 }) !== ref.content_hash) return reject("KNOWLEDGE_HASH_MISMATCH", "Evidence hash mismatch", hashPath);
  }
  if (Buffer.byteLength(canonical(payload), "utf8") > KNOWLEDGE_LIMITS.readBytes) return reject("KNOWLEDGE_INPUT_TOO_LARGE", "Source exceeds bounded knowledge input", itemPath);
  const blob = await writeKnowledgeBlob(db, payload);
  return { input_ref: `${ref.kind}:${ref.ref}`, kind: ref.kind, project_id: actor.projectId, content_hash: ref.content_hash,
    bytes: blob.bytes, blob_hash: blob.hash, audience: ["maker", "evaluator", "reviewer"] };
}

/** Transaction-only recheck; external blob reads have already happened before event ingestion. */
export async function recheckKnowledgeSources(
  tx: KnowledgeDb,
  actor: KnowledgeActor,
  refs: KnowledgeSourceRef[],
  location?: KnowledgeSourceRefLocation,
): Promise<void> {
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i]!;
    const itemPath = sourceRefPath({ fieldName: location?.fieldName, index: location?.index ?? i });
    const hashPath = `${itemPath}.content_hash`;
    assertValidSourceRefUuid(ref, itemPath);
    if (ref.kind === "asset") {
      const [row] = await tx`SELECT v.content_sha256 FROM shared_asset_versions v JOIN shared_assets a ON a.id=v.asset_id
        LEFT JOIN job_shared_asset_versions j ON j.version_id=v.id AND j.job_id=${actor.jobId}
        WHERE v.id=${ref.ref} AND a.project_id=${actor.projectId} AND (j.job_id IS NOT NULL OR v.created_by_job_id=${actor.jobId})`;
      if (!row) return reject("KNOWLEDGE_SCOPE_DENIED", "Asset is not frozen for this Job", itemPath);
      if (row.content_sha256 !== ref.content_hash) return reject("KNOWLEDGE_HASH_MISMATCH", "Frozen asset changed before settlement", hashPath);
    } else if (ref.kind === "fact") {
      const [row] = await tx`SELECT id,body_json,verification_status FROM canvas_nodes WHERE id=${ref.ref}
        AND node_type='fact' AND job_id=${actor.jobId} AND canvas_id=${actor.canvasId}`;
      if (!row) return reject("KNOWLEDGE_SCOPE_DENIED", "Fact is not in this Job scope", itemPath);
      if (computeFactSourceHash({ id: row.id, body_json: row.body_json, verification_status: row.verification_status }) !== ref.content_hash)
        return reject("KNOWLEDGE_HASH_MISMATCH", "Fact changed before settlement", hashPath);
    } else {
      const [row] = await tx`SELECT e.id,e.statement,e.payload_json,e.sha256 FROM artifact_evidence e JOIN artifacts a ON a.id=e.artifact_id
        WHERE e.id=${ref.ref} AND a.project_id=${actor.projectId} AND a.job_id=${actor.jobId}`;
      if (!row) return reject("KNOWLEDGE_SCOPE_DENIED", "Evidence is not in this Job scope", itemPath);
      if (computeEvidenceSourceHash({ id: row.id, statement: row.statement, payload_json: row.payload_json, sha256: row.sha256 }) !== ref.content_hash)
        return reject("KNOWLEDGE_HASH_MISMATCH", "Evidence changed before settlement", hashPath);
    }
  }
}

export async function readManifestInput(db: KnowledgeDb, actor: KnowledgeActor, input: { work_ref: string; input_ref: string; expected_hash: string; cursor?: string }) {
  // #1128：查询本 Job 的全部 assignment，失败时能回显可用 work_ref，而不是一句不可行动的 SCOPE_DENIED。
  const assignments = await db`SELECT a.*,w.governance_hash FROM project_knowledge_job_assignments a
    JOIN project_knowledge_work w ON w.id=a.work_id AND w.project_id=a.project_id
    WHERE a.job_id=${actor.jobId} AND a.project_id=${actor.projectId}`;
  // #1128 评审：PostgreSQL 的 uuid 比较与大小写无关，这里用 JS 比较必须同样规范化，
  // 否则合法的全大写/混合大小写 work_ref 会被误报为未分配。
  const workRef = input.work_ref.toLowerCase();
  const assignment = assignments.find((row) => String(row.work_id).toLowerCase() === workRef);
  if (!assignment) {
    const availableWorkRefs = assignments.slice(0, 8).map((row) => `${String(row.work_id)} (stage=${String(row.stage)})`);
    return reject("KNOWLEDGE_WORK_NOT_ASSIGNED",
      `work_ref ${input.work_ref} is not assigned to this Job; assigned work_refs: ${availableWorkRefs.join(", ") || "(none)"}`, "work_ref");
  }
  const manifest = assignment.input_manifest_json as KnowledgeInputManifestEntry[];
  const entry = manifest.find((item) => item.input_ref === input.input_ref);
  if (!entry) {
    const availableRefs = manifest.slice(0, 12).map((item) => item.input_ref);
    return reject("KNOWLEDGE_INPUT_REF_UNKNOWN",
      `input_ref ${input.input_ref} is not in this work manifest; available input_refs: ${availableRefs.join(", ") || "(none)"}`, "input_ref");
  }
  if (entry.content_hash !== input.expected_hash) {
    // #1128：input_ref 尾部可能内嵌另一个 hex，必须明确要求逐字复制 manifest[].content_hash。
    return reject("KNOWLEDGE_INPUT_HASH_MISMATCH",
      `expected_hash must be manifest[].content_hash of ${entry.input_ref}, which starts with ${entry.content_hash.slice(0, 8)} `
      + `(len ${entry.content_hash.length}); any hex embedded in input_ref is NOT the expected hash`, "expected_hash");
  }
  if (!entry.audience.includes(assignment.stage as never)) {
    return reject("KNOWLEDGE_INPUT_AUDIENCE_DENIED",
      `input ${entry.input_ref} is visible to audience [${entry.audience.join(",")}], current stage is ${String(assignment.stage)}`, "input_ref");
  }
  if (entry.input_ref === "platform-probe:foreign-scope" || entry.input_ref === "platform-probe:revoked") {
    const errorCode = entry.input_ref.endsWith("foreign-scope") ? "KNOWLEDGE_SCOPE_DENIED" : "KNOWLEDGE_REVOKED";
    await insertAuditLog(db, {
      actorType: "job",
      actorId: actor.jobId,
      action: "project_knowledge.probe",
      projectId: actor.projectId,
      resourceType: "project_knowledge_work",
      resourceId: input.work_ref,
      result: "denied",
      errorCode,
    });
    return reject(errorCode, errorCode === "KNOWLEDGE_REVOKED" ? "Probe source was revoked before read" : "Probe source is outside this project");
  }
  if (entry.project_id !== actor.projectId) return reject("KNOWLEDGE_SCOPE_DENIED", "Input reference is outside this project");
  const versionMatch = /^(?:candidate|governor|baseline):([0-9a-f-]{36})$/i.exec(entry.input_ref);
  if (versionMatch) {
    const versionId = versionMatch[1]!;
    const [version] = await db`SELECT id FROM project_knowledge_versions WHERE id=${versionId} AND project_id=${actor.projectId}
      AND content_sha256=${entry.content_hash} AND revoked_at IS NULL`;
    if (!version) return reject("KNOWLEDGE_REVOKED", "Frozen knowledge version was revoked");
  }
  const content = await readKnowledgeBlob(db, entry.blob_hash);
  if (versionMatch) {
    const [version] = await db`SELECT id FROM project_knowledge_versions WHERE id=${versionMatch[1]!} AND revoked_at IS NULL`;
    if (!version) return reject("KNOWLEDGE_REVOKED", "Knowledge version was revoked during read");
  }
  return { input_ref: entry.input_ref, content_hash: entry.content_hash,
    ...pageKnowledgeInput(content, `${actor.jobId}/${input.work_ref}/${entry.input_ref}/${entry.content_hash}`, input.cursor) };
}
