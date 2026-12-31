import { EventEnvelope, HubDecisionPayload, HumanPayload } from "@deepsonar/shared-types";
import { invalidControlPayload } from "../../control-input.js";

/**
 * PostgreSQL 拒绝 U+0000 进入 JSONB 文本转换（22P05:
 * "unsupported Unicode escape sequence ... cannot be converted to text."）。
 * CLI/proxy 帧可能带入真实 NUL；#548 只清洗了 canvas_nodes 写入面，
 * events 主插入仍会被击穿（#1066，2026-11-10 现场：Job 21:39:50 受理 mark_job_done
 * → 21:40:11 attempt 失败，失败文本是数据库原文）。
 *
 * 策略是「值清洗 + 身份敏感面拒绝」：
 * - 字符串值把 U+0000 换成字面 `\0`（其余 C0 是合法 JSONB 转义，且 \n、\t 承载事件
 *   正文格式，所以不用 #548 的全区间清洗）；
 * - 对象键不接受替换：重命名会与既有键（如字面 `a\0b`）碰撞并静默丢字段，因此由
 *   `findPayloadNul` 检出后按结构化输入错误拒绝；
 * - `plan` 这类承载提案身份的语义载荷同样拒绝：存储端清洗会让「原样重放」的
 *   digest 与清洗后的存储值不一致，破坏已接受提案的幂等身份。
 */
export const NUL_REPLACEMENT = "\\0";

/** 值清洗：只替换 U+0000，保留换行/制表符等有格式含义的控制字符。 */
export function scrubPostgresText(value: string): string {
  return value.replace(/\u0000/gu, NUL_REPLACEMENT);
}

/** 深拷贝式清洗：只改字符串叶子，不改动对象键，不改变入参。 */
export function scrubPostgresJson<T>(value: T): T {
  if (typeof value === "string") return scrubPostgresText(value) as T;
  if (Array.isArray(value)) return value.map((entry) => scrubPostgresJson(entry)) as T;
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, scrubPostgresJson(entry)]),
      ) as T;
    }
  }
  return value;
}

export interface PayloadNulFinding {
  kind: "key" | "value";
  path: string;
}

/** 先看键（任意类型都必须拒绝），再看值（仅身份敏感载荷拒绝）。 */
export function payloadNulPolicy(type: string, payload: unknown): PayloadNulFinding | null {
  const key = findPayloadNul(payload, false);
  if (key) return key;
  return type === "plan" ? findPayloadNul(payload, true) : null;
}

export function assertPayloadNulPolicy(type: string, payload: unknown): void {
  const nul = payloadNulPolicy(type, payload);
  if (nul) throw invalidControlPayload(nul.kind === "key"
    ? `事件载荷的对象键含 U+0000（${nul.path}）；请重命名该键后重试，平台不会静默丢弃字段。`
    : "plan 载荷的语义字段含 U+0000；请改写为可打印文本后重提，以保持已接受提案的幂等身份。", nul.path);
}

function ownsField(value: unknown, key: PropertyKey): value is Record<PropertyKey, unknown> {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key);
}

// 只对扩写后超限的字段改用等宽 ASCII，保留正文和已有的字面 \0，不截断 UTF-8。
function fitStoredText(raw: unknown, stored: unknown, path: PropertyKey[]): void {
  const [key, ...rest] = path;
  if (key === undefined || !ownsField(raw, key) || !ownsField(stored, key)) return;
  const value = raw[key];
  if (rest.length) fitStoredText(value, stored[key], rest);
  else if (typeof value === "string" && value.includes("\u0000")) stored[key] = value.replaceAll("\u0000", "?");
}

/** 清洗可入库的单个文本字段：默认将 U+0000 替换为字面 `\0`；若扩写超过 maxLength 字符上限则改用等宽 `?`。 */
export function fitPostgresText(value: string, maxLength: number): string {
  if (!value.includes("\u0000")) return value;
  const scrubbed = scrubPostgresText(value);
  return scrubbed.length > maxLength ? value.replaceAll("\u0000", "?") : scrubbed;
}

/** 预检和入库使用相同的字段上限；Hub 的内部信封不校验 intents，须用完整契约。 */
export function storedEvent<T extends EventEnvelope | { type: "hub_decision" | "human"; payload: unknown }>(event: T): T {
  if (!findPayloadNul(event.payload, true)) return event;
  const stored = scrubPostgresJson(event);
  const deferred = stored.type === "hub_decision" || stored.type === "human";
  const parsed = stored.type === "hub_decision" ? HubDecisionPayload.safeParse(stored.payload)
    : stored.type === "human" ? HumanPayload.safeParse(stored.payload) : EventEnvelope.safeParse(stored);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      // Done 摘要和 openui 另有 UTF-8 字节检查，其他自定义约束不得通过改写来规避。
      const doneBytesField = event.type === "done" && issue.code === "custom"
        && (issue.path.at(-1) === "summary" || issue.path.at(-1) === "openui");
      if (issue.code === "too_big" || doneBytesField) {
        fitStoredText(event, stored, deferred ? ["payload", ...issue.path] : issue.path);
      }
    }
  }
  return stored;
}

/** 检出第一处 U+0000：对象键（任意类型）或字符串值。 */
export function findPayloadNul(value: unknown, wantValues = false, path = "payload"): PayloadNulFinding | null {
  if (typeof value === "string") return wantValues && value.includes("\u0000") ? { kind: "value", path } : null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findPayloadNul(value[index], wantValues, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key.includes("\u0000")) return { kind: "key", path: `${path}.<nul-key>` };
      const found = findPayloadNul(entry, wantValues, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}
