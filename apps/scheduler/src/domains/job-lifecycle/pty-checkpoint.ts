import { z } from "zod";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, lstat, open, rm } from "node:fs/promises";
import path from "node:path";
import { projectNativeHumanSession, type RuntimeHost, type SessionBundle, type NativeHumanSession } from "@deepsonar/runtime-sandbox";
import { config } from "../../config.js";
import { isFrozenGatewayRequestBudgetReceipt } from "../../gateway-request-policy.js";
import type { sql } from "../../db.js";
import { readRuntimeProcessEvidence } from "../../runtime-process-evidence.js";
import { recordDurableSystemAudit } from "../../audit.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { lockContinuationBudget } from "../job-control/continuation-budget.js";
import { captureCheckpointFiles, CheckpointFiles, checkpointHash, HUMAN_CHECKPOINT_FILE_BYTES } from "../job-control/human-checkpoint-files.js";
import { ptyCheckpointAdapter, readPtyContinuationConsent } from "./pty-continuation-consent.js";
import { warnSwallowedError } from "../../safe-error-log.js";
import { NATIVE_PLATFORM_STATUS_SUMMARY } from "./replay-licence.js";

export const PTY_CHECKPOINT_ACTION = "job.pty_checkpoint_sealed";
const CAPTURE_TIMEOUT_MS = 60_000;
const Uuid=z.string().uuid();
const Digest=z.string().regex(/^[a-f0-9]{64}$/u);
const Bytes=z.object({bytes:z.number().int().min(1).max(HUMAN_CHECKPOINT_FILE_BYTES),sha256:Digest}).strict();
const Manifest=z.object({
  schema:z.literal("deepsonar.pty-checkpoint/v1"),checkpoint_id:Uuid,job_id:Uuid,attempt_id:Uuid,
  project_id:Uuid,canvas_id:z.string().min(1).max(512),sandbox_id:z.string().min(1).max(255),
  session_id:Uuid,cli:z.enum(["pi"]),adapter_version:z.string().min(1).max(64),
  snapshot_sha256:Digest,payload_sha256:Digest,canvas_target_sha256:Digest,consent_sha256:Digest,
  other_effects_sha256:Digest,usage_sha256:Digest,events_sha256:Digest,observation_audit_id:z.string().regex(/^\d+$/u),
  deadline:z.string(),session:Bytes,files:CheckpointFiles,
}).strict();
// The restore materializer must consume exactly the producer's schema and bounds.
export { Manifest as PtyCheckpointManifest };
type Manifest=z.infer<typeof Manifest>;
type Material = { manifest: Manifest; nativeSession: NativeHumanSession; readFile: (file: Manifest["files"][number]) => Promise<Buffer> };
type Owner={jobId:string;attemptId:string;sandboxId:string;sessionId:string};
type Capture=Owner & {host:RuntimeHost;readSession:()=>Promise<SessionBundle>;processBaseline?:readonly string[];
  excludedPaths:readonly string[];secrets:readonly string[]};

function directory(jobId:string,attemptId:string,checkpointId:string) {
  // Private checkpoint bytes share the Job evidence lifetime; they are not
  // Session artifacts and are never published by a Control/Management route.
  const jobsRoot = path.resolve(config.storage.blobDir,"jobs");
  const dir = path.resolve(jobsRoot,Uuid.parse(jobId),"attempts",Uuid.parse(attemptId),
    "pty-checkpoints",Uuid.parse(checkpointId));
  if(!dir.startsWith(jobsRoot + path.sep)) throw new Error("PTY_CHECKPOINT_BYTES_INVALID");
  return dir;
}
async function readBlob(dir:string,ref:{bytes:number;sha256:string}) {
  const invalid=()=>new Error("PTY_CHECKPOINT_BYTES_INVALID");
  const root=path.resolve(dir);
  const source=path.resolve(root,Digest.parse(ref.sha256));
  if(!source.startsWith(root + path.sep))throw invalid();
  if(!Number.isSafeInteger(ref.bytes)||ref.bytes<0||ref.bytes>HUMAN_CHECKPOINT_FILE_BYTES)throw invalid();
  const before=await lstat(source);
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size!==ref.bytes)throw invalid();
  const handle=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>{throw invalid();});
  try {
    const validate=async()=>{
      const stat=await handle.stat();
      if(!stat.isFile()||stat.nlink!==1||stat.size!==ref.bytes||stat.dev!==before.dev||stat.ino!==before.ino)throw invalid();
    };
    await validate();
    const buffer=Buffer.alloc(ref.bytes+1);
    let total=0;
    while(total<buffer.length){
      const {bytesRead}=await handle.read(buffer,total,buffer.length-total,total);
      if(!bytesRead)break;
      total+=bytesRead;
    }
    await validate();
    const bytes=buffer.subarray(0,total);
    if(total!==ref.bytes||checkpointHash(bytes)!==ref.sha256)throw invalid();
    return bytes;
  } finally {await handle.close();}
}
async function putBlob(dir:string,bytes:Buffer) {
  if(bytes.length>HUMAN_CHECKPOINT_FILE_BYTES) throw new Error("PTY_CHECKPOINT_SIZE_LIMIT");
  const ref={bytes:bytes.length,sha256:checkpointHash(bytes)};
  await mkdir(dir,{recursive:true,mode:0o700});
  try {
    const handle=await open(path.join(dir,ref.sha256),"wx",0o600);
    try {await handle.writeFile(bytes);await handle.sync();} finally {await handle.close();}
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=="EEXIST") throw error;
  }
  await readBlob(dir,ref);
  return ref;
}

// The last native conversation entry must survive projection as the same
// completed assistant. A stable user-only/pending turn or a discarded empty
// assistant is not a completed conversation boundary.
function assistantLeaf(rows:unknown[],cli:string):string|null {
  for(let i=rows.length-1;i>=0;i--){
    const row=rows[i] as Record<string,any>;
    if(cli==="pi"?row.type!=="message":!["user","assistant"].includes(row.type)) continue;
    const id=cli==="pi"?row.id:row.uuid;
    return row.message?.role==="assistant"&&typeof id==="string"?id:null;
  }
  return null;
}

/** A finalized restricted conversation, never a live CLI/tool state image. */
export function projectPtyCheckpointSession(bundle:SessionBundle,sessionId:string,cli:string,version:string,secrets:readonly string[]) {
  if(bundle.captureError||bundle.cli!==cli||bundle.sessionId!==sessionId||bundle.artifacts.length!==1||
    bundle.artifacts[0]?.kind!=="main") throw new Error("PTY_CHECKPOINT_SESSION_UNAVAILABLE");
  const source=bundle.artifacts[0].content;
  if(!source.endsWith("\n")||Buffer.byteLength(source)>HUMAN_CHECKPOINT_FILE_BYTES) throw new Error("PTY_CHECKPOINT_SESSION_INCOMPLETE");
  // The human continuation projection turns historical tool proposals into
  // inert text. For automatic capture, pending native calls are additionally
  // forbidden; the first cohort conservatively excludes all native tool blocks.
  let rows:unknown[];
  try {rows=source.trim().split("\n").map(line=>JSON.parse(line));}
  catch {throw new Error("PTY_CHECKPOINT_SESSION_INCOMPLETE");}
  if(rows.some(value=>{
    if(!value||typeof value!=="object"||Array.isArray(value)) return true;
    const row=value as Record<string,any>,m=row.message;
    return m?.role==="toolResult"||m?.role==="tool"||m?.stopReason==="toolUse"||m?.stop_reason==="tool_use"||
      (Array.isArray(m?.content)&&m.content.some((block:any)=>["toolCall","tool_use","tool_result"].includes(block?.type)));
  })) throw new Error("PTY_CHECKPOINT_NATIVE_EFFECT_UNPROVEN");
  // The human conversation importer deliberately normalizes assistant stop
  // reasons. A stable on-disk prefix is not evidence that a partial/error/
  // truncated assistant turn completed. Verify native completion before that
  // lossy projection; do not turn missing/unknown stop metadata into success.
  if(rows.some(value=>{
    const row=value as Record<string,any>,m=row.message;
    if(m?.role==="assistant")
      return cli!=="pi"||row.type!=="message"||m.stopReason!=="stop";
    return false;
  })) throw new Error("PTY_CHECKPOINT_ASSISTANT_UNFINALIZED");
  const leaf=assistantLeaf(rows,cli);
  if(!leaf) throw new Error("PTY_CHECKPOINT_ASSISTANT_UNFINALIZED");
  const projected=projectNativeHumanSession(cli,version,sessionId,source);
  if(projected.status!=="supported"||!projected.content) throw new Error("PTY_CHECKPOINT_SESSION_UNSUPPORTED");
  if(assistantLeaf(projected.content.trim().split("\n").map(line=>JSON.parse(line)),cli)!==leaf)
    throw new Error("PTY_CHECKPOINT_ASSISTANT_UNFINALIZED");
  // Known short credentials are checked in both the source and the result,
  // including the native record keys, not only visible conversation text.
  if(secrets.some(secret=>secret.length>0&&(source.includes(secret)||projected.content!.includes(secret))))
    throw new Error("PTY_CHECKPOINT_SECRET_DETECTED");
  return Buffer.from(projected.content);
}

async function captureBoundary(db:typeof sql,input:Owner,terminal=false,successorAttemptId?:string) {
  const successor = successorAttemptId ?? null;
  const [row]=await db`SELECT j.id,j.type,j.project_id,j.canvas_id,j.agent_snapshot_json,j.payload_json,j.execution_deadline_at,
    c.target_json,a.session_id,a.sandbox_id AS attempt_sandbox
    FROM jobs j JOIN canvases c ON c.id=j.canvas_id AND c.project_id=j.project_id
      JOIN job_attempts a ON a.job_id=j.id AND a.id=${input.attemptId}
    WHERE j.id=${input.jobId} AND j.status=${successor?"claimed":terminal?"failed":"running"} AND c.status='active'
      AND a.status=${terminal?"failed":"active"} AND a.attempt_no=1 AND NOT a.cancel_requested AND a.replay_policy='never'
      AND a.sandbox_id=${input.sandboxId} AND a.session_id=${input.sessionId}
      AND ((${terminal}::boolean AND j.sandbox_id IS NULL AND a.phase='terminal')
        OR (NOT ${terminal}::boolean AND j.sandbox_id=${input.sandboxId}))
      AND j.execution_deadline_at>clock_timestamp()
      AND NOT (j.payload_json ? 'runtime_activity')
      AND (${successor}::uuid IS NULL OR (j.type=${NATIVE_PLATFORM_STATUS_SUMMARY}
        AND EXISTS(SELECT 1 FROM job_attempts b WHERE b.job_id=j.id AND b.id=${successor} AND b.attempt_no=2
          AND b.status='active' AND b.phase='preparing' AND NOT b.cancel_requested AND b.sandbox_id IS NULL)))
      AND NOT EXISTS(SELECT 1 FROM job_attempts newer WHERE newer.job_id=j.id AND newer.attempt_no>1
        AND newer.id IS DISTINCT FROM ${successor}::uuid)
      AND NOT EXISTS(SELECT 1 FROM human_requests h WHERE h.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM job_continuations k WHERE k.target_job_id=j.id OR k.source_job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM device_leases d WHERE d.job_id=j.id AND d.state IN ('pending','active'))
      AND EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id AND e.attempt_id=a.id
        AND e.effect_id='agent_run:1' AND e.effect_kind='agent_run' AND e.status=${terminal?"settled":"effect_pending"}
        AND e.replay_policy='never' AND e.resource_identity_json->>'sandbox_id'=a.sandbox_id)
      -- A settled label alone cannot prove the sandbox ever belonged to this
      -- run. Match the Dispatcher provision writer, not an arbitrary receipt.
      AND EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id AND e.attempt_id=a.id
        AND e.effect_kind='provision' AND e.effect_id='provision:1' AND e.status='settled'
        AND e.replay_policy='never' AND e.error IS NULL
        AND e.resource_identity_json->>'job_id'=j.id::text
        AND e.resource_identity_json->>'attempt_id'=a.id::text
        -- The Dispatcher records an explicit JSON null when no asset volume
        -- generation was allocated. Missing or non-null evidence is not proof.
        AND e.resource_identity_json->'shared_assets_generation'='null'::jsonb
        AND e.intent_json->>'network'='restricted'
        AND e.settlement_json->>'sandbox_id'=a.sandbox_id
        AND e.settlement_json->>'result' IS NULL
        AND e.settlement_json->>'reconciled_by' IS NULL)
      AND NOT EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id
        AND NOT(e.attempt_id=a.id AND e.effect_kind='agent_run' AND e.effect_id='agent_run:1')
        AND (e.status<>'settled' OR e.attempt_id<>a.id OR e.effect_kind NOT IN ('provision','gateway_model_request')
          OR e.replay_policy<>'never'
          OR (e.effect_kind='provision' AND e.effect_id<>'provision:1')
          OR e.settlement_json->>'result'='unknown_effect'
          OR e.settlement_json->>'outcome'='unknown_effect'))
      AND NOT EXISTS(SELECT 1 FROM job_usage_ledger l WHERE l.job_id=j.id
        AND (l.settlement_status<>'settled' OR l.attempt_id<>a.id OR l.project_id<>j.project_id
          OR l.total_tokens::numeric < l.input_tokens::numeric+l.output_tokens::numeric
          OR l.total_tokens::numeric+l.adjustment_tokens::numeric NOT BETWEEN 0 AND 9007199254740991
          OR GREATEST(l.input_tokens,l.output_tokens,l.total_tokens,l.cache_read_input_tokens,l.cache_creation_input_tokens)>9007199254740991
          OR NOT EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id AND e.attempt_id=l.attempt_id
            AND e.effect_id=l.effect_id AND e.effect_kind='gateway_model_request' AND e.status='settled')))
      AND NOT EXISTS(SELECT 1 FROM job_attempt_effects e LEFT JOIN job_usage_ledger l
        ON l.job_id=e.job_id AND l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
        WHERE e.job_id=j.id AND e.effect_kind='gateway_model_request'
        AND (e.status<>'settled' OR l.settlement_status IS DISTINCT FROM 'settled'
          OR e.settlement_json->>'total_tokens' IS DISTINCT FROM l.total_tokens::text
          OR e.settlement_json->>'source' IS DISTINCT FROM l.source
          OR NOT COALESCE(
            (e.settlement_json->>'response_status'='settled' AND l.source IN ('gateway_response','gateway_stream')
              AND e.settlement_json->>'result' IS NULL AND e.settlement_json->>'outcome' IS NULL)
            OR (e.settlement_json->>'response_status'='not_started' AND l.source='gateway_error'
              AND e.settlement_json->>'result'='never_started' AND e.settlement_json->'external_effect'='false'::jsonb
              AND e.settlement_json->>'outcome' IS NULL AND l.input_tokens=0 AND l.output_tokens=0 AND l.total_tokens=0
              AND l.cache_read_input_tokens=0 AND l.cache_creation_input_tokens=0 AND l.adjustment_tokens=0),false)))`;
  if(!row) return null;
  const consent=await readPtyContinuationConsent(db,input.jobId,successorAttemptId);
  if(!consent) return null;
  const observations=(await readRuntimeProcessEvidence(db,input.jobId,String(row.project_id)))
    .filter(item=>item.observation.attempt_id===input.attemptId&&item.observation.sandbox_id===input.sandboxId);
  if(observations.length!==1) return null;
  const observation=observations[0];
  const d=observation.observation;
  if(d.source!=="opensandbox_pty"||d.phase!=="stream"||!["transport_error","transport_closed"].includes(d.termination)
    ||d.host_kill_requested!==false||d.close_requested!==false||d.exit_code!==null) return null;
  // The sealed artifact itself must never become a bypass around the exact
  // cleanup gate. Verify the writer's fence, settlement and revoked ownership.
  if(terminal) {
    const [clean]=await db`SELECT e.id FROM job_attempt_effects e
      JOIN audit_logs l ON l.id::text=e.intent_json->>'host_cleanup_audit_id'
      WHERE e.job_id=${input.jobId} AND e.attempt_id=${input.attemptId} AND e.effect_kind='agent_run'
        AND e.effect_id='agent_run:1' AND e.status='settled'
        AND e.resource_identity_json->>'sandbox_id'=${input.sandboxId}
        AND l.project_id=${String(row.project_id)} AND l.resource_type='job' AND l.resource_id=${input.jobId}
        AND l.actor_type='system' AND l.actor_id='scheduler' AND l.result='ok' AND l.action='job.runtime_cleanup'
        AND l.after_json->>'schema'='deepsonar.runtime-cleanup/v1' AND l.after_json->>'outcome'='confirmed'
        AND l.after_json->>'job_id'=${input.jobId} AND l.after_json->>'attempt_id'=${input.attemptId}
        AND l.after_json->>'sandbox_id'=${input.sandboxId} AND l.after_json->>'effect_id'=e.effect_id
        AND l.after_json->>'observation_audit_id'=${String(observation.audit_id)}
        AND e.intent_json->'host_cleanup'->>'schema'='deepsonar.runtime-cleanup/v1'
        AND e.intent_json->'host_cleanup'->>'state'='confirmed'
        AND e.intent_json->'host_cleanup'->>'attempt_id'=${input.attemptId}
        AND e.intent_json->'host_cleanup'->>'sandbox_id'=${input.sandboxId}
        AND e.intent_json->'host_cleanup'->>'observation_audit_id'=${String(observation.audit_id)}
        AND e.settlement_json->>'result'='applied_run_terminated'
        AND e.settlement_json->>'reconciled_by'='runtime-process-cleanup'
        AND e.settlement_json->'sandbox_destroyed'='true'::jsonb
        AND e.settlement_json->'runtime_grants_revoked'='true'::jsonb
        AND e.settlement_json->>'cleanup_audit_id'=l.id::text
        AND NOT EXISTS(SELECT 1 FROM worker_sandbox_leases w WHERE w.sandbox_id=${input.sandboxId}
          OR w.job_id=${input.jobId} OR w.attempt_id=${input.attemptId})
        AND NOT EXISTS(SELECT 1 FROM job_tokens t WHERE t.job_id=e.job_id AND t.status='active')
        AND NOT EXISTS(SELECT 1 FROM job_capability_tokens t WHERE t.job_id=e.job_id AND t.revoked_at IS NULL)`;
    if(!clean) return null;
  }
  const adapter=ptyCheckpointAdapter(row.agent_snapshot_json);
  if(!adapter) return null;
  const {cli,version}=adapter;
  // Bound the independent execution ledger before and after quiescence.
  const effects=await db`SELECT to_jsonb(e) AS row FROM job_attempt_effects e WHERE e.job_id=${input.jobId}
    AND NOT(e.attempt_id=${input.attemptId} AND e.effect_kind='agent_run' AND e.effect_id='agent_run:1') ORDER BY e.id LIMIT 4097`;
  const usage=await db`SELECT to_jsonb(l) AS row FROM job_usage_ledger l WHERE l.job_id=${input.jobId} ORDER BY l.id LIMIT 4097`;
  const events=await db`SELECT event_id,attempt_id,type,job_seq,
    CASE WHEN type='control_receipt' AND payload_json->>'operation'='gateway_request_budget' THEN payload_json END AS budget_receipt
    FROM events WHERE job_id=${input.jobId}
    AND type<>'progress' ORDER BY job_seq LIMIT 4097`;
  if(effects.length>4096||usage.length>4096||events.length>4096) return null;
  // No accepted terminal or business submission is eligible for this first
  // checkpoint cohort. A complete effect ledger still is not replay authority.
  // No business event (including knowledge and control receipts) is yet
  // proved safe for this cohort. Unknown future event types also fail closed.
  if(events.some(event=>row.type!==NATIVE_PLATFORM_STATUS_SUMMARY||event.attempt_id!==null
    || !isFrozenGatewayRequestBudgetReceipt(input.jobId,row.agent_snapshot_json,event.event_id,event.budget_receipt))) return null;
  return {job_id:input.jobId,attempt_id:input.attemptId,sandbox_id:input.sandboxId,session_id:input.sessionId,
    project_id:String(row.project_id),canvas_id:String(row.canvas_id),cli,adapter_version:version,
    snapshot_sha256:controlInputDigest(row.agent_snapshot_json),payload_sha256:controlInputDigest(row.payload_json),
    canvas_target_sha256:controlInputDigest(row.target_json),consent_sha256:controlInputDigest(consent),
    other_effects_sha256:controlInputDigest(effects.map(e=>e.row)),usage_sha256:controlInputDigest(usage.map(l=>l.row)),
    events_sha256:controlInputDigest(events.map(e=>({...e,job_seq:String(e.job_seq)}))),
    observation_audit_id:String(observation.audit_id),deadline:new Date(row.execution_deadline_at).toISOString()};
}

/** Host callback only, while the original run still owns its sandbox. Capture
 * cannot enqueue, change status, synthesize a human request, or grant replay. */
export async function sealPtyCheckpoint(db:typeof sql,input:Capture):Promise<boolean> {
  const initial=await captureBoundary(db,input);
  if(!initial||!input.processBaseline) return false;
  const prior=await db`SELECT id FROM audit_logs WHERE project_id=${initial.project_id} AND resource_type='job'
    AND resource_id=${input.jobId} AND action=${PTY_CHECKPOINT_ACTION} LIMIT 1`;
  if(prior.length) return false;
  const checkpointId=randomUUID(),dir=directory(input.jobId,input.attemptId,checkpointId);
  const expiresAt=performance.now()+CAPTURE_TIMEOUT_MS;
  let expired=false,timer:ReturnType<typeof setTimeout>|undefined;
  const captureExpired=()=>expired||performance.now()>=expiresAt;
  let session: z.infer<typeof Bytes>|undefined;
  const put=async(bytes:Buffer)=>{
    if(captureExpired()) throw new Error("PTY_CHECKPOINT_TIMEOUT");
    return putBlob(dir,bytes);
  };
  const work=captureCheckpointFiles(input.host,checkpointId,input.excludedPaths,input.secrets,input.processBaseline,{
    putFile:put,
    whileQuiescent:async()=>{
      const first=await input.readSession();
      const second=await input.readSession();
      if(controlInputDigest(first)!==controlInputDigest(second)) throw new Error("PTY_CHECKPOINT_SESSION_CHANGED");
      session=await put(projectPtyCheckpointSession(first,input.sessionId,initial.cli,initial.adapter_version,input.secrets));
    },
  });
  let sealed=false;
  try {
    const files=await Promise.race([work,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{expired=true;reject(new Error("PTY_CHECKPOINT_TIMEOUT"));},CAPTURE_TIMEOUT_MS);
    })]);
    if(captureExpired()||!session) return false;
    const manifest=Manifest.parse({schema:"deepsonar.pty-checkpoint/v1",checkpoint_id:checkpointId,...initial,session,files});
    sealed=await db.begin(async raw=>{
      const tx=raw as unknown as typeof sql;
      await tx`SELECT id FROM canvases WHERE id=${initial.canvas_id} FOR UPDATE`;
      await lockContinuationBudget(tx,input.jobId);
      await tx`SELECT id FROM job_attempts WHERE job_id=${input.jobId} ORDER BY attempt_no FOR UPDATE`;
      await tx`SELECT id FROM job_attempt_effects WHERE job_id=${input.jobId} ORDER BY id FOR UPDATE`;
      const current=await captureBoundary(tx,input);
      if(!current||controlInputDigest(current)!==controlInputDigest(initial)) return false;
      const existing=await tx`SELECT id FROM audit_logs WHERE project_id=${initial.project_id}
        AND resource_type='job' AND resource_id=${input.jobId} AND action=${PTY_CHECKPOINT_ACTION} LIMIT 1`;
      if(existing.length) return false;
      // Sync the private directory before publishing the immutable metadata.
      if(process.platform!=="win32") {
        let parent=dir;
        for(let i=0;i<4;i++) {
          const handle=await open(parent,"r");
          try {await handle.sync();} finally {await handle.close();}
          parent=path.dirname(parent);
        }
      }
      if(captureExpired()) return false;
      await recordDurableSystemAudit({action:PTY_CHECKPOINT_ACTION,projectId:initial.project_id,
        resourceType:"job",resourceId:input.jobId,after:{manifest,manifest_sha256:controlInputDigest(manifest)}},tx);
      // 审计写入期间也可能超时。抛错回滚，避免提交迟到的封存回执。
      if(captureExpired()) throw new Error("PTY_CHECKPOINT_TIMEOUT");
      return true;
    });
    return sealed;
  } catch {return false;}
  finally {
    if(timer) clearTimeout(timer);
    if(!sealed) {
      expired=true;
      // A timed-out IO may still settle; never publish a late receipt or delete
      // the directory while the capture writer can still be using it.
      void work.catch(() => { /* best-effort: timed-out capture rejection handled by outer timeout path */ }).finally(() => rm(dir, { recursive: true, force: true }).catch((err) => warnSwallowedError("pty-checkpoint", "cleanup_timed_out_dir", err)));
    }
  }
}

/** 只复核数据库中的旧执行、授权、清理和封存清单。 */
export async function readPtyCheckpointManifest(db:typeof sql,input:Owner,successorAttemptId?:string):Promise<Manifest|null> {
  try {
    const current=await captureBoundary(db,input,true,successorAttemptId);
    if(!current) return null;
    const rows=await db`SELECT after_json FROM audit_logs WHERE project_id=${current.project_id}
      AND resource_type='job' AND resource_id=${input.jobId} AND action=${PTY_CHECKPOINT_ACTION}
      AND actor_type='system' AND actor_id='scheduler' AND result='ok' LIMIT 2`;
    if(rows.length!==1) return null;
    const receipt=rows[0].after_json,parsed=Manifest.safeParse(receipt?.manifest);
    if(!parsed.success||receipt.manifest_sha256!==controlInputDigest(parsed.data)) return null;
    const manifest=parsed.data;
    if(successorAttemptId&&manifest.files.length!==0) return null;
    for(const [key,value] of Object.entries(current)) {
      if(manifest[key as keyof Manifest]!==value) return null;
    }
    return manifest;
  } catch {return null;}
}

/** Read-only verified restoration material for the original failed owner.
 * This is not a successor grant: the consumer must atomically claim a new
 * execution and revalidate that owner before uploading or importing anything. */
export async function readPtyCheckpointMaterial(db:typeof sql,input:Owner,successorAttemptId?:string):Promise<Material|null> {
  try {
    const manifest=await readPtyCheckpointManifest(db,input,successorAttemptId);
    if(!manifest) return null;
    const dir=directory(input.jobId,input.attemptId,manifest.checkpoint_id);
    const content=(await readBlob(dir,manifest.session)).toString("utf8");
    const projected=projectNativeHumanSession(manifest.cli,manifest.adapter_version,manifest.session_id,content);
    if(projected.status!=="supported"||projected.content!==content||
      !assistantLeaf(content.trim().split("\n").map(line=>JSON.parse(line)),manifest.cli)) return null;
    const readFile=async(file:Manifest["files"][number])=>{
      if(!manifest.files.some(entry=>entry.path===file.path&&entry.bytes===file.bytes&&entry.sha256===file.sha256&&entry.mode===file.mode))
        throw new Error("PTY_CHECKPOINT_FILE_NOT_BOUND");
      return readBlob(dir,file);
    };
    for(const file of manifest.files) await readFile(file);
    return {manifest,nativeSession:{cli:manifest.cli,version:manifest.adapter_version,sessionId:manifest.session_id,content},readFile};
  } catch {return null;}
}

export async function readPtyCheckpoint(db:typeof sql,input:Owner):Promise<Manifest|null> {
  return (await readPtyCheckpointMaterial(db,input))?.manifest ?? null;
}
