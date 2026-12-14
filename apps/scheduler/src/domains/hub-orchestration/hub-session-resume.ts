import { createHash } from "node:crypto";
import {
  nativeHumanSessionCapability,
  projectNativeHumanSession,
  type NativeHumanSession,
} from "@deepsonar/runtime-sandbox";
import type { sql } from "../../db.js";
import {
  readEvidenceManifest,
  readNormalizedStream,
  readSessionArtifact,
  type JobEvidenceManifest,
} from "../../evidence.js";
import { redactJobHumanRequestText } from "../job-control/job-human-request.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ACTIVE_HUB_STATUSES = new Set(["pending", "claimed", "provisioning", "running", "waiting_human"]);

export type HubResumeMode = "restricted_native" | "structured_excerpt";
export type HubResumeScope = "selected_hub_only";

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

/** Extract bounded assistant natural-language reply turns from normalized stream records. */
export function extractAssistantTextExcerpt(
  records: readonly Record<string, unknown>[],
  maxChars = 4_000,
): string {
  const turns: string[] = [];
  let current = "";
  const flush = () => {
    const cleaned = current.trim();
    if (cleaned) turns.push(cleaned);
    current = "";
  };
  for (const record of records) {
    const type = String(record.type ?? "");
    if (type === "text.delta" && typeof record.delta === "string") {
      current += record.delta;
    } else if (type === "message.user" || type === "tool.call.started" || type === "run.settled") {
      flush();
    }
  }
  flush();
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
    const text = archive.content.toString("utf8").trim();
    const redacted = text
      .split("\n")
      .map((line) => JSON.stringify(redactJobHumanRequestText(excludeManagedSecrets(JSON.parse(line), sortedSecrets))))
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
           a.id AS attempt_id, a.session_id
    FROM jobs j
    LEFT JOIN LATERAL (
      SELECT id, session_id FROM job_attempts
      WHERE job_id = j.id
      ORDER BY attempt_no DESC LIMIT 1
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
 * Prepare Hub continuation context for a newly started hub_reason Job carrying
 * `trigger.resume_from_job_id`. Never mutates the historical Hub Job, Attempt,
 * or Evidence; always creates a fresh execution identity with explicit canvas
 * freshness boundaries.
 */
export async function prepareHubResumeContext(
  db: typeof sql,
  input: {
    jobId: string;
    canvasId: string | null;
    payloadJson: unknown;
    snapshot: unknown;
    managedSecrets: readonly string[];
  },
): Promise<PreparedHubResumeContext | null> {
  const sourceJobId = extractHubResumeSourceJobId(input.payloadJson);
  if (!sourceJobId || !input.canvasId) return null;

  const [source] = await db`
    SELECT j.id, j.status, j.summary, j.agent_snapshot_json,
           a.id AS attempt_id, a.session_id
    FROM jobs j
    LEFT JOIN LATERAL (
      SELECT id, session_id FROM job_attempts
      WHERE job_id = j.id
      ORDER BY attempt_no DESC LIMIT 1
    ) a ON true
    WHERE j.id = ${sourceJobId} AND j.canvas_id = ${input.canvasId} AND j.type = 'hub_reason'
    LIMIT 1`;
  if (!source || ACTIVE_HUB_STATUSES.has(String(source.status ?? ""))) {
    return {
      sourceJobId,
      mode: "structured_excerpt",
      status: "rejected",
      reason: "source_hub_not_terminal",
      scope: "selected_hub_only",
      continuationInput: `[Scheduler Hub continuation: source Hub ${sourceJobId.slice(0, 8)} unavailable; running with current canvas state only]`,
    };
  }

  const targetSnap = (input.snapshot ?? {}) as {
    agent_cli?: string;
    agent_runtime?: { adapter_version?: string };
  };
  const sourceSnap = (source.agent_snapshot_json ?? {}) as { agent_cli?: string };
  const targetCli = String(targetSnap.agent_cli ?? "pi");
  const targetVersion = typeof targetSnap.agent_runtime?.adapter_version === "string"
    ? targetSnap.agent_runtime.adapter_version
    : "unknown";

  const resolved = await resolveNativeSessionFromSourceHub({
    sourceJobId,
    sourceCli: sourceSnap.agent_cli ?? null,
    sourceAttemptId: source.attempt_id ? String(source.attempt_id) : null,
    sourceSessionId: source.session_id ? String(source.session_id) : null,
    targetCli,
    targetAdapterVersion: targetVersion,
    managedSecrets: input.managedSecrets,
  });

  // 严格限定收件范围：只读取用户显式选定的历史 Hub 自身收到的消息，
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
      `[Scheduler Hub continuation: restricted native conversation from Hub ${sourceJobId.slice(0, 8)}; scope=selected_hub_only; new execution identity]`,
      freshnessGuard,
      recentSection,
    ].filter(Boolean);
    return {
      sourceJobId,
      mode: "restricted_native",
      status: resolved.status,
      reason: resolved.reason,
      scope: "selected_hub_only",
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
    `[Scheduler Hub continuation: structured excerpt from Hub ${sourceJobId.slice(0, 8)}; scope=selected_hub_only; reason=${resolved.reason}; new execution identity]`,
    freshnessGuard,
    sourceSummary ? `上一轮 Hub 结束摘要：\n${sourceSummary}` : "",
    assistantExcerpt ? `上一轮 Hub 助手回复摘录：\n${assistantExcerpt}` : "",
    recentSection,
  ].filter(Boolean);

  return {
    sourceJobId,
    mode: "structured_excerpt",
    status: resolved.status,
    reason: resolved.reason,
    scope: "selected_hub_only",
    continuationInput: excerptParts.join("\n\n"),
  };
}
