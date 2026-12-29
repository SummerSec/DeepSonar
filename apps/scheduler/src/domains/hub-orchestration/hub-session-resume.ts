import { createHash } from "node:crypto";
import {
  nativeHumanSessionCapability,
  projectNativeHumanSession,
  type NativeHumanSession,
} from "@deepsonar/runtime-sandbox";
import type { sql } from "../../db.js";
import { strictUnsettledEffectConditionSql } from "../job-attempt/effect-status-predicates.js";
import {
  readEvidenceManifest,
  readNormalizedStream,
  readSessionArtifact,
  type JobEvidenceManifest,
} from "../../evidence.js";
import { redactJobHumanRequestText } from "../job-control/job-human-request.js";
import {
  MASKED_SECRET_PLACEHOLDER,
  redactSecretAssignments,
  redactSecretProjection,
} from "../../credential-secret-projection.js";
import { readContextWindowCompactRetryMarker } from "../../context-window-exceeded.js";
import { inc } from "../../metrics.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CANVAS_REVISION_RE = /^\d+$/;
const ACTIVE_HUB_STATUSES = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);

/** 允许同画布自动跨轮复用最近成功 Hub 会话的常规触发类型（不含首次任务、fresh 人工新开与异常恢复）。 */
export const AUTO_HUB_RESUME_ELIGIBLE_TRIGGERS = new Set([
  "canvas_idle",
  "graph_progress",
  "verify_rework",
  "verify_failed",
  "confirmed_finding",
  "risk_acceptance_followup",
  "report_gate_failed",
  "human_comment",
  "hub_finding",
  "manual_resume",
  "manual_run_hub_now",
  "resume_session",
]);

export type HubResumeMode = "restricted_native" | "structured_excerpt";
export type HubResumeScope = "selected_hub_only" | "same_canvas_auto";

export interface HubResumePreview {
  source_job_id: string;
  mode: HubResumeMode;
  status: "supported" | "unsupported" | "rejected";
  reason: string;
  scope: HubResumeScope;
}

export interface PreparedHubResumeContext {
  sourceJobId: string;
  mode: HubResumeMode;
  status: "supported" | "unsupported" | "rejected";
  reason: string;
  scope: HubResumeScope;
  sinceCanvasRevision: string | null;
  continuationInput: string;
  nativeSession?: NativeHumanSession;
}

function parsePayloadObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Ignore malformed legacy payload strings.
    }
  }
  return {};
}

function sha256Hex(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function excludeManagedSecrets(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return secrets.reduce((text, secret) => text.split(secret).join("[Excluded secret]"), value);
  }
  if (Array.isArray(value)) return value.map((entry) => excludeManagedSecrets(entry, secrets));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, excludeManagedSecrets(entry, secrets)]),
  );
}

/** Extract a valid source Hub Job UUID from a hub_reason Job's payload_json.trigger. */
export function extractHubResumeSourceJobId(payloadJson: unknown): string | null {
  const payload = parsePayloadObject(payloadJson);
  const trigger = payload.trigger;
  if (!trigger || typeof trigger !== "object" || Array.isArray(trigger)) return null;
  const candidate = (trigger as { resume_from_job_id?: unknown }).resume_from_job_id;
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

/** 从历史 Hub Job payload_json（优先 runtime_evidence.canvas_revision）提取合法非负整数画布修订号。 */
export function extractCanvasRevisionFromJobPayload(payloadJson: unknown): string | null {
  const payload = parsePayloadObject(payloadJson);
  const runtimeEvidence = parsePayloadObject(payload.runtime_evidence);
  const candidates = [runtimeEvidence.canvas_revision, payload.canvas_revision];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0) {
      return String(candidate);
    }
    if (typeof candidate === "string" && CANVAS_REVISION_RE.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

const PI_AUTHORIZATION_HEADER_PATTERN =
  /((?:^|[^A-Za-z0-9_-])authorization\s*[:=]\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey)\s+)?)([^\s"',;}\])<>`&，。；！？、]+)/giu;
const PI_COOKIE_HEADER_PATTERN =
  /((?:^|[^A-Za-z0-9_-])(?:set-)?cookie\s*[:=]\s*)([^\r\n"'}\])<>，。！？]+)/giu;
const PI_QUOTED_JSON_SECRET_PATTERN =
  /((?:\\?["'])([A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|csrf[-_]?token|client[-_]?secret|private[-_]?key|secret[-_]?key|password|passwd|secret|token|credential|authorization|cookie))(?:\\?["'])\s*:\s*(?:\\?["']))([^"'\\]*)(?=\\?["'])/giu;
const PI_UNQUOTED_SECRET_ASSIGNMENT_PATTERN =
  /((?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|auth[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|csrf[-_]?token|client[-_]?secret|private[-_]?key|secret[-_]?key|password|passwd|secret|token|credential))\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?)([^\s"',;}\])<>`&，。；！？、]+)/giu;
const PI_STANDALONE_BEARER_PATTERN = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/giu;
const PI_TRIVIAL_SECRET_LITERAL_RE = /^(?:true|false|null|undefined|none|n\/a|ok|yes|no)$/iu;
const PI_TOKEN_COUNT_KEY_RE = /^(?:(?:total|input|output|prompt|completion|max|min|used|remaining|context)[-_]?)?token$/iu;

function isAlreadyRedactedValue(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed
    || trimmed === MASKED_SECRET_PLACEHOLDER
    || trimmed.startsWith("[已保存密钥")
    || trimmed === "[Excluded secret]"
    || trimmed.startsWith("[Excluded");
}

/** 对 Pi 会话消息正文与工具参数执行就地分组脱敏（不执行短值全局替换，避免误伤正文数字与外层结构）。 */
function redactPiSessionText(value: string): string {
  let out = redactSecretAssignments(value);
  out = out.replace(
    PI_QUOTED_JSON_SECRET_PATTERN,
    (full, prefix: string, matchedKey: string, rawVal: string) => {
      const trimmed = rawVal.trim();
      if (
        isAlreadyRedactedValue(trimmed)
        || PI_TRIVIAL_SECRET_LITERAL_RE.test(trimmed)
        || (PI_TOKEN_COUNT_KEY_RE.test(matchedKey) && /^\d{1,7}$/u.test(trimmed))
      ) {
        return full;
      }
      return `${prefix}${MASKED_SECRET_PLACEHOLDER}`;
    },
  );
  out = out.replace(PI_AUTHORIZATION_HEADER_PATTERN, (full, prefix: string, rawVal: string) => {
    const trimmed = rawVal.trim();
    if (isAlreadyRedactedValue(trimmed) || PI_TRIVIAL_SECRET_LITERAL_RE.test(trimmed)) return full;
    return `${prefix}${MASKED_SECRET_PLACEHOLDER}`;
  });
  out = out.replace(PI_COOKIE_HEADER_PATTERN, (full, prefix: string, rawVal: string) => {
    const trimmed = rawVal.trim();
    if (
      isAlreadyRedactedValue(trimmed)
      || PI_TRIVIAL_SECRET_LITERAL_RE.test(trimmed)
      || /^\d{1,4}$/u.test(trimmed)
    ) {
      return full;
    }
    return `${prefix}${MASKED_SECRET_PLACEHOLDER}`;
  });
  out = out.replace(
    PI_UNQUOTED_SECRET_ASSIGNMENT_PATTERN,
    (full, prefix: string, matchedKey: string, rawVal: string) => {
      const trimmed = rawVal.trim();
      if (
        isAlreadyRedactedValue(trimmed)
        || PI_TRIVIAL_SECRET_LITERAL_RE.test(trimmed)
        || (PI_TOKEN_COUNT_KEY_RE.test(matchedKey) && /^\d{1,7}$/u.test(trimmed))
      ) {
        return full;
      }
      return `${prefix}${MASKED_SECRET_PLACEHOLDER}`;
    },
  );
  out = out.replace(PI_STANDALONE_BEARER_PATTERN, (full, prefix: string, rawVal: string) => {
    if (isAlreadyRedactedValue(rawVal)) return full;
    if (!/[0-9._~+/=-]|[A-Z].*[a-z]|[a-z].*[A-Z]/u.test(rawVal)) return full;
    return `${prefix}${MASKED_SECRET_PLACEHOLDER}`;
  });
  return out;
}

/** 仅脱敏 Pi 会话消息载荷文本与工具参数，不破坏外层 JSONL 结构字段且不误伤短字面量。 */
function redactPiSessionContentValue(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    const projected = redactSecretProjection(value, key);
    return typeof projected === "string" ? redactPiSessionText(projected) : projected;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactPiSessionContentValue(entry));
  }
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([entryKey, entryValue]) => [
      entryKey,
      redactPiSessionContentValue(entryValue, entryKey),
    ]),
  );
}

const PI_SESSION_STRUCTURAL_KEYS = new Set([
  "type",
  "version",
  "id",
  "parentId",
  "timestamp",
  "cwd",
  "provider",
  "modelId",
  "thinkingLevel",
]);

const PI_MESSAGE_STRUCTURAL_KEYS = new Set([
  "role",
  "api",
  "provider",
  "model",
  "usage",
  "stopReason",
  "timestamp",
  "toolCallId",
  "toolName",
  "isError",
]);

/** 对单行 Pi 会话记录执行受控脱敏：先精确剔除托管密钥，再脱敏消息正文与工具参数，保留会话结构字段完整。 */
export function redactPiSessionRecord(record: unknown, sortedSecrets: readonly string[]): unknown {
  const withoutManaged = excludeManagedSecrets(record, sortedSecrets);
  if (!withoutManaged || typeof withoutManaged !== "object" || Array.isArray(withoutManaged)) {
    return withoutManaged;
  }
  const source = withoutManaged as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (PI_SESSION_STRUCTURAL_KEYS.has(key)) {
      out[key] = typeof entry === "string" ? redactSecretAssignments(entry) : entry;
      continue;
    }
    if (key === "message" && entry && typeof entry === "object" && !Array.isArray(entry)) {
      const msgOut: Record<string, unknown> = {};
      for (const [msgKey, msgVal] of Object.entries(entry as Record<string, unknown>)) {
        msgOut[msgKey] = PI_MESSAGE_STRUCTURAL_KEYS.has(msgKey)
          ? msgVal
          : redactPiSessionContentValue(msgVal, msgKey);
      }
      out[key] = msgOut;
      continue;
    }
    out[key] = redactPiSessionContentValue(entry, key);
  }
  return out;
}

/** 规范化快照模型标识用于同画布自动续接比对：剥离可选 provider 前缀并回退 upstream_model。 */
export function normalizeHubResumeModel(snapshot: unknown): string | null {
  const obj = parsePayloadObject(snapshot);
  const raw = (typeof obj.model === "string" && obj.model.trim())
    ? obj.model.trim()
    : (typeof obj.upstream_model === "string" && obj.upstream_model.trim())
      ? obj.upstream_model.trim()
      : null;
  if (!raw) return null;
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return raw.slice(slash + 1).trim().toLowerCase() || raw.toLowerCase();
  }
  return raw.toLowerCase();
}

/** 判断常规自动 Hub 轮次是否允许安全自动复用同画布上一轮成功 Hub 会话。 */
export function isAutoHubResumeEligibleTrigger(payloadJson: unknown): boolean {
  const payload = parsePayloadObject(payloadJson);
  // 上下文超限压缩重试必须从干净上下文启动，不得重新导入已膨胀的历史会话。
  if (readContextWindowCompactRetryMarker(payload)) return false;
  const trigger = parsePayloadObject(payload.trigger);
  if (trigger.disable_auto_resume === true) return false;
  const hubMode = typeof trigger.hub_mode === "string" ? trigger.hub_mode.trim().toLowerCase() : "";
  if (hubMode === "fresh") return false;
  const kind = typeof trigger.kind === "string" ? trigger.kind.trim() : "";
  if (kind === "human_message") {
    // 人工向 Hub 发消息未显式指定 fresh 或历史 job_id 时（默认 hub_mode=auto），自动延续同画布最近成功 Hub。
    return hubMode === "" || hubMode === "auto";
  }
  return AUTO_HUB_RESUME_ELIGIBLE_TRIGGERS.has(kind);
}

/** 构造携带 canvas_revision 的增量图查询引导，引导复用会话优先走 graph_query(kind="delta")。 */
export function formatHubDeltaResumeGuidance(input: {
  sinceCanvasRevision: string | null;
  currentCanvasRevision?: string | null;
}): string {
  const sinceRev = input.sinceCanvasRevision && CANVAS_REVISION_RE.test(input.sinceCanvasRevision)
    ? input.sinceCanvasRevision
    : null;
  const currentRev = input.currentCanvasRevision && CANVAS_REVISION_RE.test(input.currentCanvasRevision)
    ? input.currentCanvasRevision
    : null;
  if (sinceRev) {
    if (currentRev && currentRev === sinceRev) {
      return `增量图游标：上一轮 Hub 记录的 canvas_revision=${sinceRev}（与当前修订一致）。如需确认最新状态或获取新 hub_decision_revision，请先调用 graph_query({"kind":"delta","since_revision":"${sinceRev}","limit":50}) 或 overview，无需重读全图。`;
    }
    return `增量图游标：上一轮 Hub 记录的 canvas_revision=${sinceRev}${currentRev ? `（当前修订 ${currentRev}）` : ""}。请优先调用 graph_query({"kind":"delta","since_revision":"${sinceRev}","limit":50}) 只读两轮之间的增量变化（若返回 resync_required=true 再回退 overview），禁止重复拉取全图。`;
  }
  return `增量图游标：上一轮 Hub 未记录 canvas_revision；请先调用 graph_query({"kind":"overview"}) 读取最新 canvas_revision 后按需增量查询。`;
}

/** Extract bounded assistant natural-language reply turns from normalized stream records. */
export function extractAssistantTextExcerpt(
  records: readonly Record<string, unknown>[],
  maxChars = 4_000,
): string {
  const turns: string[] = [];
  let current = "";
  let settledFallback = "";
  const flush = () => {
    const cleaned = current.trim();
    if (cleaned) turns.push(cleaned);
    current = "";
  };
  for (const record of records) {
    const type = String(record.type ?? "");
    if (type === "text.delta" && typeof record.delta === "string") {
      current += record.delta;
    } else if (type === "run.settled") {
      flush();
      if (typeof record.result === "string" && record.result.trim()) {
        settledFallback = record.result.trim();
      }
    } else if (type === "message.user" || type === "tool.call.started") {
      flush();
    }
  }
  flush();
  if (turns.length === 0 && settledFallback) {
    turns.push(settledFallback);
  }
  if (turns.length === 0) return "";
  const selected: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    if (turn.length <= remaining) {
      selected.unshift(turn);
      used += turn.length + 2;
    } else {
      selected.unshift(`…${turn.slice(-Math.max(120, remaining - 1))}`);
      used = maxChars;
      break;
    }
  }
  return selected.join("\n\n");
}

/** Format bounded human messages belonging strictly to the selected historical Hub. */
export function formatRecentHumanMessagesSection(
  messages: ReadonlyArray<{
    id: string;
    target_kind: string;
    target_job_id?: string | null;
    body: string;
    delivery_status: string;
    ack_summary?: string | null;
    planned_at?: string | Date | null;
  }>,
  options: { sourceJobId?: string; maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 3_600;
  const scoped = options.sourceJobId
    ? messages.filter(
        (msg) => msg.target_kind === "hub" && String(msg.target_job_id ?? "") === options.sourceJobId,
      )
    : messages;
  if (scoped.length === 0) return "";
  const lines: string[] = [];
  let used = 0;
  for (const msg of scoped) {
    const body = String(redactJobHumanRequestText(String(msg.body ?? ""))).trim().slice(0, 900);
    const ack = msg.ack_summary
      ? ` | ack_summary=${String(redactJobHumanRequestText(String(msg.ack_summary))).trim().slice(0, 300)}`
      : "";
    const line = `- [${msg.delivery_status}] (${msg.target_kind}) ${body}${ack}`;
    if (used + line.length > maxChars && lines.length > 0) break;
    lines.push(line);
    used += line.length + 1;
  }
  const header = options.sourceJobId
    ? `所选历史 Hub（${options.sourceJobId.slice(0, 8)}）收到的近期人工消息记录（仅限此轮，不含其他成员或其他轮次，已脱敏）：`
    : "所选历史 Hub 收到的近期人工消息记录（按时间升序，已脱敏）：";
  return lines.length > 0 ? `${header}\n${lines.join("\n")}` : "";
}

/** Pure pre-check of whether a finished source Hub archive is eligible for native Pi import. */
export function inspectHubResumeArchiveEligibility(input: {
  sourceCli?: string | null;
  targetCli: string;
  targetAdapterVersion: string;
  manifest: JobEvidenceManifest | null;
  sourceAttemptId?: string | null;
  sourceSessionId?: string | null;
}): {
  eligible: boolean;
  status: "supported" | "unsupported" | "rejected";
  reason: string;
  sessionFilePath?: string;
  sessionFileBytes?: number;
  sessionFileSha256?: string;
} {
  const capability = nativeHumanSessionCapability(input.targetCli, input.targetAdapterVersion);
  if (capability.status !== "supported") {
    return { eligible: false, status: capability.status, reason: capability.reason };
  }
  if (input.sourceCli && input.sourceCli !== input.targetCli) {
    return { eligible: false, status: "unsupported", reason: "cli_mismatch" };
  }
  const { manifest, sourceAttemptId, sourceSessionId } = input;
  if (!manifest || !sourceAttemptId || !sourceSessionId || manifest.capture_error) {
    return { eligible: false, status: "rejected", reason: "source_archive_unavailable" };
  }
  if (manifest.cli !== input.targetCli || manifest.session_id !== sourceSessionId) {
    return { eligible: false, status: "rejected", reason: "source_session_identity_mismatch" };
  }
  const candidates = manifest.files.filter(
    (file) => file.kind === "main" && file.path.startsWith(`attempts/${sourceAttemptId}/sessions/`),
  );
  if (candidates.length !== 1) {
    return { eligible: false, status: "rejected", reason: "source_archive_unavailable" };
  }
  const file = candidates[0]!;
  if (!file.sha256) {
    return { eligible: false, status: "rejected", reason: "source_archive_integrity" };
  }
  return {
    eligible: true,
    status: "supported",
    reason: capability.reason,
    sessionFilePath: file.path,
    sessionFileBytes: file.bytes,
    sessionFileSha256: file.sha256,
  };
}

async function resolveNativeSessionFromSourceHub(input: {
  sourceJobId: string;
  sourceCli?: string | null;
  sourceAttemptId?: string | null;
  sourceSessionId?: string | null;
  targetCli: string;
  targetAdapterVersion: string;
  managedSecrets: readonly string[];
}): Promise<{
  mode: HubResumeMode;
  status: "supported" | "unsupported" | "rejected";
  reason: string;
  nativeSession?: NativeHumanSession;
}> {
  let manifest: JobEvidenceManifest | null = null;
  try {
    manifest = await readEvidenceManifest(input.sourceJobId);
  } catch {
    return { mode: "structured_excerpt", status: "rejected", reason: "source_archive_capture_failed" };
  }
  const check = inspectHubResumeArchiveEligibility({
    sourceCli: input.sourceCli,
    targetCli: input.targetCli,
    targetAdapterVersion: input.targetAdapterVersion,
    manifest,
    sourceAttemptId: input.sourceAttemptId,
    sourceSessionId: input.sourceSessionId,
  });
  if (!check.eligible || !check.sessionFilePath) {
    return { mode: "structured_excerpt", status: check.status, reason: check.reason };
  }
  try {
    const archive = await readSessionArtifact(input.sourceJobId, check.sessionFilePath);
    if (
      !archive ||
      archive.projection ||
      archive.content.length !== check.sessionFileBytes ||
      sha256Hex(archive.content) !== check.sessionFileSha256
    ) {
      return {
        mode: "structured_excerpt",
        status: archive?.projection ? "unsupported" : "rejected",
        reason: archive?.projection ? "transformed_context_requires_structured" : "source_archive_integrity",
      };
    }
    const sortedSecrets = input.managedSecrets.filter(Boolean).sort((a, b) => b.length - a.length);
    const lines = archive.content
      .toString("utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      return { mode: "structured_excerpt", status: "rejected", reason: "invalid_session_json" };
    }
    const redacted = lines
      .map((line) => JSON.stringify(redactPiSessionRecord(JSON.parse(line), sortedSecrets)))
      .join("\n");
    const projected = projectNativeHumanSession(
      input.targetCli,
      input.targetAdapterVersion,
      String(input.sourceSessionId),
      redacted,
    );
    if (projected.status === "supported" && projected.content && input.targetCli === "pi") {
      return {
        mode: "restricted_native",
        status: "supported",
        reason: projected.reason,
        nativeSession: {
          cli: "pi",
          version: input.targetAdapterVersion,
          sessionId: String(input.sourceSessionId),
          content: projected.content,
        },
      };
    }
    return { mode: "structured_excerpt", status: projected.status, reason: projected.reason };
  } catch {
    return { mode: "structured_excerpt", status: "rejected", reason: "invalid_session_json" };
  }
}

/** 判定目标快照相对来源快照是否发生权限收窄/撤回（例如平台工具被移除或出网权限被收回）。 */
function hasRevokedSnapshotPermissions(sourceSnapshot: unknown, targetSnapshot: unknown): boolean {
  const src = parsePayloadObject(sourceSnapshot);
  const dst = parsePayloadObject(targetSnapshot);
  if (Array.isArray(src.platform_tools) && Array.isArray(dst.platform_tools)) {
    const dstTools = new Set(dst.platform_tools.map((tool) => String(tool)));
    for (const tool of src.platform_tools) {
      if (!dstTools.has(String(tool))) return true;
    }
  }
  const srcNet = parsePayloadObject(src.network_policy);
  const dstNet = parsePayloadObject(dst.network_policy);
  if (srcNet.allow_egress === true && dstNet.allow_egress === false) {
    return true;
  }
  return false;
}

/** 核验来源 Hub Job 是否满足停机、未决外部效果与权限撤回硬边界（fail closed）。 */
export function evaluateHubResumeSourceSafety(input: {
  scope: HubResumeScope;
  sourceStatus: string;
  hasUnsettledEffects?: boolean;
  hasStoppedAttempt?: boolean;
  hasRevokedGrants?: boolean;
  scopeInactive?: boolean;
  sourceSnapshot?: unknown;
  targetSnapshot?: unknown;
}): { allowed: true } | { allowed: false; reason: string } {
  if (input.scopeInactive === true) {
    return { allowed: false, reason: "source_scope_inactive" };
  }
  if (input.hasUnsettledEffects === true) {
    return { allowed: false, reason: "source_unsettled_effects" };
  }
  if (input.hasRevokedGrants === true || hasRevokedSnapshotPermissions(input.sourceSnapshot, input.targetSnapshot)) {
    return { allowed: false, reason: "source_permissions_revoked" };
  }
  const stoppedStatus = input.sourceStatus === "cancelled" || input.sourceStatus === "orphan";
  if (stoppedStatus || input.hasStoppedAttempt === true) {
    return { allowed: false, reason: "source_hub_stopped_or_cancelled" };
  }
  if (input.scope === "same_canvas_auto" && input.sourceStatus !== "succeeded") {
    return { allowed: false, reason: "source_hub_not_succeeded" };
  }
  return { allowed: true };
}

/** Read-only preview of Hub resume mode at message creation time (used for 202 response & audit). */
export async function previewHubResumeForTarget(
  db: typeof sql,
  input: {
    canvasId: string;
    sourceJobId: string;
    targetSnapshot: unknown;
  },
): Promise<HubResumePreview> {
  const [source] = await db`
    SELECT j.id, j.status, j.agent_snapshot_json,
           a.id AS attempt_id, a.session_id,
           EXISTS (
             SELECT 1 FROM job_attempt_effects e
             WHERE e.job_id = j.id AND ${strictUnsettledEffectConditionSql(db)}
           ) AS has_unsettled_effects,
           EXISTS (
             SELECT 1 FROM job_attempts a_stop
             WHERE a_stop.job_id = j.id
               AND (a_stop.cancel_requested = true OR a_stop.status IN ('cancelled', 'orphan', 'interrupted', 'unknown'))
           ) AS has_stopped_attempt,
           (
             EXISTS (
               SELECT 1 FROM job_tokens jt
               WHERE jt.job_id = j.id
                 AND jt.status = 'revoked'
                 AND jt.revoke_reason IS NOT NULL
                 AND jt.revoke_reason NOT IN ('job_succeeded', 'job_terminal', 'dispatcher_cleanup', 'dispatcher-human-wait-cleanup')
             )
             OR EXISTS (
               SELECT 1 FROM job_capability_tokens jct
               WHERE jct.job_id = j.id
                 AND jct.revoked_at IS NOT NULL
                 AND jct.revoke_reason IS NOT NULL
                 AND jct.revoke_reason NOT IN ('job_succeeded', 'job_terminal', 'dispatcher_cleanup', 'dispatcher-human-wait-cleanup')
             )
           ) AS has_revoked_grants,
           EXISTS (
             SELECT 1 FROM canvases c
             JOIN projects p ON p.id = c.project_id
             WHERE c.id = j.canvas_id
               AND (c.status <> 'active' OR c.archived_at IS NOT NULL OR p.status <> 'active' OR p.archived_at IS NOT NULL)
           ) AS scope_inactive
    FROM jobs j
    LEFT JOIN LATERAL (
      SELECT id, session_id FROM job_attempts
      WHERE job_id = j.id
      ORDER BY (status = 'succeeded') DESC, (session_id IS NOT NULL) DESC, attempt_no DESC LIMIT 1
    ) a ON true
    WHERE j.id = ${input.sourceJobId} AND j.canvas_id = ${input.canvasId} AND j.type = 'hub_reason'
    LIMIT 1`;
  if (!source || ACTIVE_HUB_STATUSES.has(String(source.status ?? ""))) {
    return {
      source_job_id: input.sourceJobId,
      mode: "structured_excerpt",
      status: "rejected",
      reason: "source_hub_not_terminal",
      scope: "selected_hub_only",
    };
  }
  const safety = evaluateHubResumeSourceSafety({
    scope: "selected_hub_only",
    sourceStatus: String(source.status ?? ""),
    hasUnsettledEffects: source.has_unsettled_effects === true,
    hasStoppedAttempt: source.has_stopped_attempt === true,
    hasRevokedGrants: source.has_revoked_grants === true,
    scopeInactive: source.scope_inactive === true,
    sourceSnapshot: source.agent_snapshot_json,
    targetSnapshot: input.targetSnapshot,
  });
  if (!safety.allowed) {
    return {
      source_job_id: input.sourceJobId,
      mode: "structured_excerpt",
      status: "rejected",
      reason: safety.reason,
      scope: "selected_hub_only",
    };
  }
  const targetSnap = (input.targetSnapshot ?? {}) as {
    agent_cli?: string;
    agent_runtime?: { adapter_version?: string };
  };
  const sourceSnap = (source.agent_snapshot_json ?? {}) as { agent_cli?: string };
  const targetCli = String(targetSnap.agent_cli ?? "pi");
  const targetVersion = typeof targetSnap.agent_runtime?.adapter_version === "string"
    ? targetSnap.agent_runtime.adapter_version
    : "unknown";
  const resolved = await resolveNativeSessionFromSourceHub({
    sourceJobId: input.sourceJobId,
    sourceCli: sourceSnap.agent_cli ?? null,
    sourceAttemptId: source.attempt_id ? String(source.attempt_id) : null,
    sourceSessionId: source.session_id ? String(source.session_id) : null,
    targetCli,
    targetAdapterVersion: targetVersion,
    managedSecrets: [],
  });
  return {
    source_job_id: input.sourceJobId,
    mode: resolved.mode,
    status: resolved.status,
    reason: resolved.reason,
    scope: "selected_hub_only",
  };
}

/**
 * Prepare Hub continuation context for a newly started hub_reason Job:
 * - Explicit `trigger.resume_from_job_id` → `scope="selected_hub_only"`
 * - Regular automatic same-canvas Hub rounds (`canvas_idle`/`graph_progress`/`verify_rework`/etc.)
 *   → `scope="same_canvas_auto"`, reusing the latest terminal same-canvas Hub only when it succeeded
 *   cleanly (no unsettled effects, no cancel/stop, no revoked permissions/grants) with matching CLI/model
 *   and injecting `sinceCanvasRevision` delta-query guidance.
 * Never mutates the historical Hub Job, Attempt, or Evidence; always creates a fresh execution identity.
 */
export async function prepareHubResumeContext(
  db: typeof sql,
  input: {
    jobId: string;
    canvasId: string | null;
    payloadJson: unknown;
    snapshot: unknown;
    managedSecrets: readonly string[];
    currentCanvasRevision?: string | null;
  },
): Promise<PreparedHubResumeContext | null> {
  if (!input.canvasId) return null;
  const explicitSourceJobId = extractHubResumeSourceJobId(input.payloadJson);
  const autoResume = !explicitSourceJobId && isAutoHubResumeEligibleTrigger(input.payloadJson);
  if (!explicitSourceJobId && !autoResume) return null;
  const scope: HubResumeScope = explicitSourceJobId ? "selected_hub_only" : "same_canvas_auto";

  const targetSnap = parsePayloadObject(input.snapshot) as {
    agent_cli?: string;
    model?: string | null;
    upstream_model?: string | null;
    agent_runtime?: { adapter_version?: string };
  };
  const targetCli = String(targetSnap.agent_cli ?? "pi");
  const targetModel = normalizeHubResumeModel(targetSnap);
  const targetVersion = typeof targetSnap.agent_runtime?.adapter_version === "string"
    ? targetSnap.agent_runtime.adapter_version
    : "unknown";

  const [source] = explicitSourceJobId
    ? await db`
        SELECT j.id, j.status, COALESCE(n.body_json->>'summary', '') AS summary, j.payload_json, j.agent_snapshot_json,
               a.id AS attempt_id, a.session_id,
               EXISTS (
                 SELECT 1 FROM job_attempt_effects e
                 WHERE e.job_id = j.id AND ${strictUnsettledEffectConditionSql(db)}
               ) AS has_unsettled_effects,
               EXISTS (
                 SELECT 1 FROM job_attempts a_stop
                 WHERE a_stop.job_id = j.id
                   AND (a_stop.cancel_requested = true OR a_stop.status IN ('cancelled', 'orphan', 'interrupted', 'unknown'))
               ) AS has_stopped_attempt,
               (
                 EXISTS (
                   SELECT 1 FROM job_tokens jt
                   WHERE jt.job_id = j.id
                     AND jt.status = 'revoked'
                     AND jt.revoke_reason IS NOT NULL
                     AND jt.revoke_reason NOT IN ('job_succeeded', 'job_terminal', 'dispatcher_cleanup', 'dispatcher-human-wait-cleanup')
                 )
                 OR EXISTS (
                   SELECT 1 FROM job_capability_tokens jct
                   WHERE jct.job_id = j.id
                     AND jct.revoked_at IS NOT NULL
                     AND jct.revoke_reason IS NOT NULL
                     AND jct.revoke_reason NOT IN ('job_succeeded', 'job_terminal', 'dispatcher_cleanup', 'dispatcher-human-wait-cleanup')
                 )
               ) AS has_revoked_grants,
               EXISTS (
                 SELECT 1 FROM canvases c
                 JOIN projects p ON p.id = c.project_id
                 WHERE c.id = j.canvas_id
                   AND (c.status <> 'active' OR c.archived_at IS NOT NULL OR p.status <> 'active' OR p.archived_at IS NOT NULL)
               ) AS scope_inactive
        FROM jobs j
        LEFT JOIN LATERAL (
          SELECT id, session_id FROM job_attempts
          WHERE job_id = j.id
          ORDER BY (status = 'succeeded') DESC, (session_id IS NOT NULL) DESC, attempt_no DESC LIMIT 1
        ) a ON true
        LEFT JOIN LATERAL (
          SELECT body_json FROM canvas_nodes
          WHERE canvas_id = j.canvas_id
            AND job_id = j.id
            AND node_type IN ('job', 'intent', 'report')
          ORDER BY created_at DESC, id DESC LIMIT 1
        ) n ON true
        WHERE j.id = ${explicitSourceJobId} AND j.canvas_id = ${input.canvasId} AND j.type = 'hub_reason'
        LIMIT 1`
    : await db`
        SELECT j.id, j.status, COALESCE(n.body_json->>'summary', '') AS summary, j.payload_json, j.agent_snapshot_json,
               a.id AS attempt_id, a.session_id,
               EXISTS (
                 SELECT 1 FROM job_attempt_effects e
                 WHERE e.job_id = j.id AND ${strictUnsettledEffectConditionSql(db)}
               ) AS has_unsettled_effects,
               EXISTS (
                 SELECT 1 FROM job_attempts a_stop
                 WHERE a_stop.job_id = j.id
                   AND (a_stop.cancel_requested = true OR a_stop.status IN ('cancelled', 'orphan', 'interrupted', 'unknown'))
               ) AS has_stopped_attempt,
               (
                 EXISTS (
                   SELECT 1 FROM job_tokens jt
                   WHERE jt.job_id = j.id
                     AND jt.status = 'revoked'
                     AND jt.revoke_reason IS NOT NULL
                     AND jt.revoke_reason NOT IN ('job_succeeded', 'job_terminal', 'dispatcher_cleanup', 'dispatcher-human-wait-cleanup')
                 )
                 OR EXISTS (
                   SELECT 1 FROM job_capability_tokens jct
                   WHERE jct.job_id = j.id
                     AND jct.revoked_at IS NOT NULL
                     AND jct.revoke_reason IS NOT NULL
                     AND jct.revoke_reason NOT IN ('job_succeeded', 'job_terminal', 'dispatcher_cleanup', 'dispatcher-human-wait-cleanup')
                 )
               ) AS has_revoked_grants,
               EXISTS (
                 SELECT 1 FROM canvases c
                 JOIN projects p ON p.id = c.project_id
                 WHERE c.id = j.canvas_id
                   AND (c.status <> 'active' OR c.archived_at IS NOT NULL OR p.status <> 'active' OR p.archived_at IS NOT NULL)
               ) AS scope_inactive
        FROM jobs j
        LEFT JOIN LATERAL (
          SELECT id, session_id FROM job_attempts
          WHERE job_id = j.id
          ORDER BY (status = 'succeeded') DESC, (session_id IS NOT NULL) DESC, attempt_no DESC LIMIT 1
        ) a ON true
        LEFT JOIN LATERAL (
          SELECT body_json FROM canvas_nodes
          WHERE canvas_id = j.canvas_id
            AND job_id = j.id
            AND node_type IN ('job', 'intent', 'report')
          ORDER BY created_at DESC, id DESC LIMIT 1
        ) n ON true
        WHERE j.canvas_id = ${input.canvasId}
          AND j.type = 'hub_reason'
          AND j.status IN ('succeeded', 'failed', 'timeout', 'cancelled', 'orphan')
          AND j.id <> ${input.jobId}
        ORDER BY j.finished_at DESC NULLS LAST, j.created_at DESC, j.id DESC
        LIMIT 1`;

  if (!source || ACTIVE_HUB_STATUSES.has(String(source.status ?? ""))) {
    if (autoResume) return null;
    return {
      sourceJobId: explicitSourceJobId!,
      mode: "structured_excerpt",
      status: "rejected",
      reason: "source_hub_not_terminal",
      scope,
      sinceCanvasRevision: null,
      continuationInput: `[Scheduler Hub continuation: source Hub ${explicitSourceJobId!.slice(0, 8)} unavailable; running with current canvas state only]`,
    };
  }

  const sourceJobId = String(source.id);
  const safety = evaluateHubResumeSourceSafety({
    scope,
    sourceStatus: String(source.status ?? ""),
    hasUnsettledEffects: source.has_unsettled_effects === true,
    hasStoppedAttempt: source.has_stopped_attempt === true,
    hasRevokedGrants: source.has_revoked_grants === true,
    scopeInactive: source.scope_inactive === true,
    sourceSnapshot: source.agent_snapshot_json,
    targetSnapshot: input.snapshot,
  });
  if (!safety.allowed) {
    inc("deepsonar_hub_resume_total", { scope, mode: "skipped", status: "rejected", reason: safety.reason });
    if (autoResume) return null;
    return {
      sourceJobId,
      mode: "structured_excerpt",
      status: "rejected",
      reason: safety.reason,
      scope,
      sinceCanvasRevision: null,
      continuationInput: `[Scheduler Hub continuation: source Hub ${sourceJobId.slice(0, 8)} blocked by safety boundary (${safety.reason}); running with current canvas state only]`,
    };
  }
  const sourceSnap = parsePayloadObject(source.agent_snapshot_json) as {
    agent_cli?: string;
    model?: string | null;
    upstream_model?: string | null;
  };
  const sourceModel = normalizeHubResumeModel(sourceSnap);
  if (autoResume) {
    if (sourceSnap.agent_cli && sourceSnap.agent_cli !== targetCli) {
      inc("deepsonar_hub_resume_total", { scope, mode: "skipped", status: "skipped", reason: "cli_mismatch" });
      return null;
    }
    if (sourceModel && targetModel && sourceModel !== targetModel) {
      inc("deepsonar_hub_resume_total", { scope, mode: "skipped", status: "skipped", reason: "model_mismatch" });
      return null;
    }
  }

  const sinceCanvasRevision = extractCanvasRevisionFromJobPayload(source.payload_json);
  const deltaGuidance = formatHubDeltaResumeGuidance({
    sinceCanvasRevision,
    currentCanvasRevision: input.currentCanvasRevision ?? null,
  });

  const resolved = await resolveNativeSessionFromSourceHub({
    sourceJobId,
    sourceCli: sourceSnap.agent_cli ?? null,
    sourceAttemptId: source.attempt_id ? String(source.attempt_id) : null,
    sourceSessionId: source.session_id ? String(source.session_id) : null,
    targetCli,
    targetAdapterVersion: targetVersion,
    managedSecrets: input.managedSecrets,
  });

  // 严格限定收件范围：只读取所选历史 Hub 自身收到的消息，
  // 绝不把同画布其他成员私聊或其他历史 Hub 轮次的正文混入新会话。
  const recentMessages = await db`
    SELECT id, target_kind, target_job_id, body, delivery_status, ack_summary, planned_at
    FROM human_messages
    WHERE canvas_id = ${input.canvasId}
      AND target_kind = 'hub'
      AND target_job_id = ${sourceJobId}
    ORDER BY planned_at DESC, id DESC
    LIMIT 8`;
  const recentSection = formatRecentHumanMessagesSection(
    [...recentMessages].reverse().map((row) => ({
      id: String(row.id),
      target_kind: String(row.target_kind),
      target_job_id: row.target_job_id ? String(row.target_job_id) : null,
      body: String(row.body ?? ""),
      delivery_status: String(row.delivery_status ?? "planned"),
      ack_summary: row.ack_summary ? String(row.ack_summary) : null,
      planned_at: row.planned_at ? String(row.planned_at) : null,
    })),
    { sourceJobId },
  );

  const freshnessGuard =
    "重要边界：以下导入内容严格限定于所选历史 Hub 自身对话与消息（不含其他成员或轮次），仅用于延续该轮分析语境；期间画布可能已产生新事实/新发现。本轮所有决策、`from` 节点引用与状态判断必须以本轮最新画布 YAML 及 `graph_query` 结果为准，不得沿用历史轮次中已过时的节点状态或旧凭据。";

  if (resolved.mode === "restricted_native" && resolved.nativeSession) {
    const sections = [
      `[Scheduler Hub continuation: restricted native conversation from Hub ${sourceJobId.slice(0, 8)}; scope=${scope}; new execution identity]`,
      freshnessGuard,
      deltaGuidance,
      recentSection,
    ].filter(Boolean);
    return {
      sourceJobId,
      mode: "restricted_native",
      status: resolved.status,
      reason: resolved.reason,
      scope,
      sinceCanvasRevision,
      continuationInput: sections.join("\n\n"),
      nativeSession: resolved.nativeSession,
    };
  }

  let assistantExcerpt = "";
  try {
    const records = await readNormalizedStream(sourceJobId, { tail: true });
    assistantExcerpt = String(redactJobHumanRequestText(extractAssistantTextExcerpt(records, 3_600)));
  } catch {
    assistantExcerpt = "";
  }
  const sourceSummary = source.summary
    ? String(redactJobHumanRequestText(String(source.summary))).trim().slice(0, 1_200)
    : "";
  const excerptParts = [
    `[Scheduler Hub continuation: structured excerpt from Hub ${sourceJobId.slice(0, 8)}; scope=${scope}; reason=${resolved.reason}; new execution identity]`,
    freshnessGuard,
    deltaGuidance,
    sourceSummary ? `上一轮 Hub 结束摘要：\n${sourceSummary}` : "",
    assistantExcerpt ? `上一轮 Hub 助手回复摘录：\n${assistantExcerpt}` : "",
    recentSection,
  ].filter(Boolean);

  return {
    sourceJobId,
    mode: "structured_excerpt",
    status: resolved.status,
    reason: resolved.reason,
    scope,
    sinceCanvasRevision,
    continuationInput: excerptParts.join("\n\n"),
  };
}

/**
 * 将 Hub 续接观测元数据（不含密钥）同步写入 jobs.payload_json.runtime_evidence.hub_resume
 * 并追加有界续接段至 dispatched_prompt，确保运维审计与 Prometheus 指标如实反映续接命中。
 */
export async function persistHubResumeEvidence(
  db: typeof sql,
  jobId: string,
  hubResume: PreparedHubResumeContext,
): Promise<void> {
  inc("deepsonar_hub_resume_total", {
    scope: hubResume.scope,
    mode: hubResume.mode,
    status: hubResume.status,
    reason: hubResume.reason,
  });
  const meta = {
    source_job_id: hubResume.sourceJobId,
    mode: hubResume.mode,
    status: hubResume.status,
    reason: hubResume.reason,
    scope: hubResume.scope,
    since_canvas_revision: hubResume.sinceCanvasRevision,
    native_session_imported: Boolean(hubResume.nativeSession),
    recorded_at: new Date().toISOString(),
  };
  const resumePromptSection = hubResume.continuationInput.slice(0, 6_000);
  await db`
    UPDATE jobs
    SET payload_json = jsonb_set(
      COALESCE(payload_json, '{}'::jsonb),
      '{runtime_evidence}',
      COALESCE(payload_json->'runtime_evidence', '{}'::jsonb)
        || jsonb_build_object('hub_resume', ${db.json(meta as never)}::jsonb),
      true
    ) || jsonb_build_object(
      'dispatched_prompt',
      CASE
        WHEN COALESCE(payload_json->>'dispatched_prompt', '') = '' THEN ${resumePromptSection}::text
        ELSE (payload_json->>'dispatched_prompt') || E'\n\n' || ${resumePromptSection}::text
      END
    )
    WHERE id = ${jobId}::uuid`;
}
