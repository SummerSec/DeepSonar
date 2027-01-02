import { createHash } from "node:crypto";
import type { sql } from '../../db.js';
import { HumanPayload } from "@deepsonar/shared-types";

/** Shared key ownership, always rechecked under the existing Job transaction lock. */
export async function readControlReceiptByKey(db: typeof sql, jobId: string, key: string) {
  const [row] = await db`SELECT payload_json FROM events WHERE job_id=${jobId}
    AND type='control_receipt' AND payload_json->>'idempotency_key'=${key} LIMIT 1`;
  return row?.payload_json as Record<string, unknown> | undefined;
}

// 保留历史提案回执。只有同一 Job 已提交的完成拒绝可以撤销对应事件的落盘资格。
export async function hubDecisionInvalidated(db: typeof sql, jobId: string, eventId: string): Promise<boolean> {
  const [row] = await db`SELECT 1 FROM events WHERE job_id=${jobId} AND type='control_receipt'
    AND payload_json->>'operation'='mark_job_done' AND payload_json->>'status'='rejected'
    AND payload_json->>'invalidated_hub_event_id'=${eventId} LIMIT 1`;
  return Boolean(row);
}

export function controlInputDigest(input: unknown): string {
  const canonical = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  };
  return createHash("sha256").update(canonical(input)).digest("hex");
}
/** Mirrors the existing executor's terminal normalization through the shared contract. */
export function planSettlementDigest(operation:string, input:unknown) {
  const payload=input as Record<string,unknown>;
  if(operation==='request_human') return controlInputDigest(HumanPayload.parse(payload));
  if(Array.isArray(payload.intents)) return controlInputDigest({...payload,intents:payload.intents.map((intent:Record<string,unknown>)=>({
    ...intent,role:String(intent.role).trim(),description:String(intent.description).trim(),prompt:String(intent.prompt).trim(),
  }))});
  return controlInputDigest(payload);
}

/** Deterministic Job-scoped completion receipt event_id (shared across receipt writer and Gateway admission). */
export function completionReceiptId(jobId: string, key: string): string {
  const hex = createHash("sha256").update(`deepsonar:completion-receipt:v1:${jobId}:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
