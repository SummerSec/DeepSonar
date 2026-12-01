import { z } from "zod";
import { randomUUID } from "node:crypto";
import { mkdir, lstat, open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { projectNativeHumanSession, type RuntimeHost, type SessionBundle } from "@deepsonar/runtime-sandbox";
import { config } from "../../config.js";
import type { sql } from "../../db.js";
import { readRuntimeProcessEvidence } from "../../runtime-process-evidence.js";
import { recordDurableSystemAudit } from "../../audit.js";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { lockContinuationBudget } from "../job-control/continuation-budget.js";
import { captureCheckpointFiles, CheckpointFiles, checkpointHash, HUMAN_CHECKPOINT_FILE_BYTES } from "../job-control/human-checkpoint-files.js";
import { readPtyContinuationConsent } from "./pty-continuation-consent.js";

export const PTY_CHECKPOINT_ACTION = "job.pty_checkpoint_sealed";
const Uuid=z.string().uuid();
const Digest=z.string().regex(/^[a-f0-9]{64}$/u);
const Bytes=z.object({bytes:z.number().int().min(1).max(HUMAN_CHECKPOINT_FILE_BYTES),sha256:Digest}).strict();
const Manifest=z.object({
  schema:z.literal("deepsonar.pty-checkpoint/v1"),checkpoint_id:Uuid,job_id:Uuid,attempt_id:Uuid,
  project_id:Uuid,canvas_id:z.string().min(1).max(512),sandbox_id:z.string().min(1).max(255),
  session_id:Uuid,cli:z.enum(["pi","claude-code"]),adapter_version:z.string().min(1).max(64),
  snapshot_sha256:Digest,payload_sha256:Digest,canvas_target_sha256:Digest,consent_sha256:Digest,
  other_effects_sha256:Digest,usage_sha256:Digest,events_sha256:Digest,observation_audit_id:z.string().regex(/^\d+$/u),
  deadline:z.string(),session:Bytes,files:CheckpointFiles,
}).strict();
type Manifest=z.infer<typeof Manifest>;
type Owner={jobId:string;attemptId:string;sandboxId:string;sessionId:string};
type Capture=Owner & {host:RuntimeHost;readSession:()=>Promise<SessionBundle>;processBaseline?:readonly string[];
  excludedPaths:readonly string[];secrets:readonly string[]};

function directory(jobId:string,attemptId:string,checkpointId:string) {
  // Private checkpoint bytes share the Job evidence lifetime; they are not
  // Session artifacts and are never published by a Control/Management route.
  return path.join(config.storage.blobDir,"jobs",Uuid.parse(jobId),"attempts",Uuid.parse(attemptId),
    "pty-checkpoints",Uuid.parse(checkpointId));
}
async function readBlob(dir:string,ref:{bytes:number;sha256:string}) {
  const source=path.join(dir,Digest.parse(ref.sha256));
  const stat=await lstat(source);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==ref.bytes||stat.size>HUMAN_CHECKPOINT_FILE_BYTES)
    throw new Error("PTY_CHECKPOINT_BYTES_INVALID");
  const bytes=await readFile(source);
  if(bytes.length!==ref.bytes||checkpointHash(bytes)!==ref.sha256) throw new Error("PTY_CHECKPOINT_BYTES_INVALID");
  return bytes;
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
  const projected=projectNativeHumanSession(cli,version,sessionId,source);
  if(projected.status!=="supported"||!projected.content) throw new Error("PTY_CHECKPOINT_SESSION_UNSUPPORTED");
  // Known short credentials are checked in both the source and the result,
  // including the native record keys, not only visible conversation text.
  if(secrets.some(secret=>secret.length>0&&(source.includes(secret)||projected.content!.includes(secret))))
    throw new Error("PTY_CHECKPOINT_SECRET_DETECTED");
  return Buffer.from(projected.content);
}

async function captureBoundary(db:typeof sql,input:Owner,terminal=false) {
  const [row]=await db`SELECT j.id,j.project_id,j.canvas_id,j.agent_snapshot_json,j.payload_json,j.execution_deadline_at,
    c.target_json,a.session_id,a.sandbox_id AS attempt_sandbox
    FROM jobs j JOIN canvases c ON c.id=j.canvas_id AND c.project_id=j.project_id
      JOIN job_attempts a ON a.job_id=j.id AND a.id=${input.attemptId}
    WHERE j.id=${input.jobId} AND j.status=${terminal?"failed":"running"}
      AND a.status=${terminal?"failed":"active"} AND a.attempt_no=1 AND NOT a.cancel_requested
      AND a.sandbox_id=${input.sandboxId} AND a.session_id=${input.sessionId}
      AND (${terminal}::boolean OR j.sandbox_id=${input.sandboxId})
      AND j.execution_deadline_at>clock_timestamp()
      AND NOT EXISTS(SELECT 1 FROM job_attempts newer WHERE newer.job_id=j.id AND newer.attempt_no>1)
      AND NOT EXISTS(SELECT 1 FROM human_requests h WHERE h.job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM job_continuations k WHERE k.target_job_id=j.id OR k.source_job_id=j.id)
      AND NOT EXISTS(SELECT 1 FROM device_leases d WHERE d.job_id=j.id AND d.state IN ('pending','active'))
      AND EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id AND e.attempt_id=a.id
        AND e.effect_id='agent_run:1' AND e.effect_kind='agent_run' AND e.status=${terminal?"settled":"effect_pending"})
      AND NOT EXISTS(SELECT 1 FROM job_attempt_effects e WHERE e.job_id=j.id
        AND NOT(e.attempt_id=a.id AND e.effect_kind='agent_run' AND e.effect_id='agent_run:1')
        AND e.status<>'settled')
      AND NOT EXISTS(SELECT 1 FROM job_attempt_effects e LEFT JOIN job_usage_ledger l
        ON l.job_id=e.job_id AND l.attempt_id=e.attempt_id AND l.effect_id=e.effect_id
        WHERE e.job_id=j.id AND e.effect_kind='gateway_model_request'
        AND (e.status<>'settled' OR l.settlement_status IS DISTINCT FROM 'settled'))`;
  if(!row) return null;
  const consent=await readPtyContinuationConsent(db,input.jobId);
  if(!consent) return null;
  const observations=(await readRuntimeProcessEvidence(db,input.jobId,String(row.project_id)))
    .filter(item=>item.observation.attempt_id===input.attemptId&&item.observation.sandbox_id===input.sandboxId);
  if(observations.length!==1) return null;
  const observation=observations[0];
  const d=observation.observation;
  if(d.source!=="opensandbox_pty"||d.phase!=="stream"||!["transport_error","transport_closed"].includes(d.termination)
    ||d.host_kill_requested!==false||d.close_requested!==false||d.exit_code!==null) return null;
  const cli=row.agent_snapshot_json?.agent_cli,version=row.agent_snapshot_json?.agent_runtime?.adapter_version;
  if(!["pi","claude-code"].includes(cli)||typeof version!=="string") return null;
  // Bound the independent execution ledger before and after quiescence.
  const effects=await db`SELECT to_jsonb(e) AS row FROM job_attempt_effects e WHERE e.job_id=${input.jobId}
    AND NOT(e.attempt_id=${input.attemptId} AND e.effect_kind='agent_run' AND e.effect_id='agent_run:1') ORDER BY e.id LIMIT 4097`;
  const usage=await db`SELECT to_jsonb(l) AS row FROM job_usage_ledger l WHERE l.job_id=${input.jobId} ORDER BY l.id LIMIT 4097`;
  const events=await db`SELECT event_id,attempt_id,type,job_seq FROM events WHERE job_id=${input.jobId}
    AND type<>'progress' ORDER BY job_seq LIMIT 4097`;
  if(effects.length>4096||usage.length>4096||events.length>4096) return null;
  // No accepted terminal or business submission is eligible for this first
  // checkpoint cohort. A complete effect ledger still is not replay authority.
  if(events.some(e=>["done","human","hub_decision","fact","finding","plan","plan_result"].includes(String(e.type)))) return null;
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
  let expired=false,timer:ReturnType<typeof setTimeout>|undefined;
  let session: z.infer<typeof Bytes>|undefined;
  const put=async(bytes:Buffer)=>{
    if(expired) throw new Error("PTY_CHECKPOINT_TIMEOUT");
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
      timer=setTimeout(()=>{expired=true;reject(new Error("PTY_CHECKPOINT_TIMEOUT"));},60_000);
    })]);
    if(expired||!session) return false;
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
      await recordDurableSystemAudit({action:PTY_CHECKPOINT_ACTION,projectId:initial.project_id,
        resourceType:"job",resourceId:input.jobId,after:{manifest,manifest_sha256:controlInputDigest(manifest)}},tx);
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
      void work.catch(()=>{}).finally(()=>rm(dir,{recursive:true,force:true}).catch(()=>{}));
    }
  }
}

/** Read-only revalidation for the original failed owner, before any enqueue.
 * Does not prove cleanup or authorize an execution. */
export async function readPtyCheckpoint(db:typeof sql,input:Owner):Promise<Manifest|null> {
  try {
    const current=await captureBoundary(db,input,true);
    if(!current) return null;
    const rows=await db`SELECT after_json FROM audit_logs WHERE project_id=${current.project_id}
      AND resource_type='job' AND resource_id=${input.jobId} AND action=${PTY_CHECKPOINT_ACTION}
      AND actor_type='system' AND actor_id='scheduler' AND result='ok' LIMIT 2`;
    if(rows.length!==1) return null;
    const receipt=rows[0].after_json,parsed=Manifest.safeParse(receipt?.manifest);
    if(!parsed.success||receipt.manifest_sha256!==controlInputDigest(parsed.data)) return null;
    const manifest=parsed.data;
    for(const [key,value] of Object.entries(current)) {
      if(manifest[key as keyof Manifest]!==value) return null;
    }
    const dir=directory(input.jobId,input.attemptId,manifest.checkpoint_id);
    await readBlob(dir,manifest.session);
    for(const file of manifest.files) await readBlob(dir,file);
    return manifest;
  } catch {return null;}
}
