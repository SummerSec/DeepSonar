import type { SessionBundle } from "@deepsonar/runtime-sandbox";
import { redactPiObservationalMemoryText } from "@deepsonar/shared-types";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, open, opendir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { createGunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import { config } from "./config.js";
import {
  encodeCursor,
  page,
  pageLimit,
  parseCursor,
  CursorError,
  type CursorPayload,
  type PageEnvelope,
} from "./pagination.js";

const gzipP = promisify(gzip);
const otlpQueues = new Map<string, Promise<void>>();
const otlpPaths = new Map<string, string>();
const jobEvidenceSecrets = new Map<string, readonly string[]>();

function exactSecrets(jobId: string): readonly string[] {
  return jobEvidenceSecrets.get(jobId) ?? [];
}

function redactEvidenceText(value: string, secrets: readonly string[]): string {
  let redacted = value;
  for (const secret of secrets) {
    if (secret) redacted = redacted.split(secret).join("[REDACTED]");
  }
  return redacted;
}

function redactEvidenceBuffer(value: Buffer, secrets: readonly string[]): Buffer {
  let redacted = value;
  const replacement = Buffer.from("[REDACTED]", "utf8");
  for (const secret of secrets) {
    const needle = Buffer.from(secret, "utf8");
    if (needle.length === 0 || redacted.indexOf(needle) < 0) continue;
    const chunks: Buffer[] = [];
    let offset = 0;
    let index = redacted.indexOf(needle, offset);
    while (index >= 0) {
      chunks.push(redacted.subarray(offset, index), replacement);
      offset = index + needle.length;
      index = redacted.indexOf(needle, offset);
    }
    chunks.push(redacted.subarray(offset));
    redacted = Buffer.concat(chunks);
  }
  return redacted;
}

function redactEvidenceValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (secrets.length === 0 || depth > 20) return value;
  if (typeof value === "string") return redactEvidenceText(value, secrets);
  if (Buffer.isBuffer(value)) return redactEvidenceBuffer(value, secrets);
  if (Array.isArray(value)) return value.map((entry) => redactEvidenceValue(entry, secrets, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      redactEvidenceValue(entry, secrets, depth + 1),
    ]));
  }
  return value;
}

/** Register exact, short-lived runtime secrets before any Job evidence can be written. */
export function registerJobEvidenceSecrets(jobId: string, secrets: readonly string[]): void {
  const normalized = [...new Set(secrets.filter((secret) => typeof secret === "string" && secret.length > 0))]
    .sort((left, right) => right.length - left.length);
  if (normalized.length > 0) jobEvidenceSecrets.set(jobId, normalized);
  else jobEvidenceSecrets.delete(jobId);
}

export function clearJobEvidenceSecrets(jobId: string): void {
  jobEvidenceSecrets.delete(jobId);
}

/** Redact registered Job secrets without stripping newlines (for pre-parse / pre-slice text). */
export function redactJobEvidenceValue<T>(jobId: string, value: T): T {
  return redactEvidenceValue(value, exactSecrets(jobId)) as T;
}

/** Produce the single redacted and control-char-scrubbed event shared by persistence and live stream projection. */
export function sanitizeNormalizedEvidenceEvent(
  jobId: string,
  event: Record<string, unknown>,
): Record<string, unknown> {
  return scrubEvidenceControlChars(
    redactEvidenceValue(event, exactSecrets(jobId)),
  ) as Record<string, unknown>;
}

export const PLAN_OUTPUT_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const PLAN_OUTPUT_ATTEMPT_MAX_BYTES = 8 * 1024 * 1024;
export const PLAN_OUTPUT_ATTEMPT_MAX_FILES = 32;

export interface RetainedPlanOutputArtifact {
  path: string;
  bytes: number;
  sha256: string;
}

export interface EvidenceFileMeta {
  name: string;
  path: string;
  kind: "main" | "subagent" | "vendor_export" | "plan_output" | "stream" | "otlp";
  bytes: number;
  sha256: string | null;
  inflight?: boolean;
}

export interface JobEvidenceManifest {
  v: 1;
  job_id: string;
  cli: string;
  session_id: string | null;
  created_at: string;
  finalized_at: string | null;
  files: EvidenceFileMeta[];
  capture_error?: string;
  synthetic?: boolean;
  inflight?: boolean;
  truncated?: boolean;
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function resolvePathUnder(rootDir: string, ...segments: string[]): string {
  const root = path.resolve(rootDir);
  const target = path.resolve(root, ...segments);
  if (!target.startsWith(root + path.sep)) throw new Error("Evidence 文件路径越界");
  return target;
}

function jobDir(jobId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error("非法 job id");
  const jobsRoot = path.resolve(config.storage.blobDir, "jobs");
  const dir = path.resolve(jobsRoot, jobId);
  if (!dir.startsWith(jobsRoot + path.sep)) throw new Error("非法 job id");
  return dir;
}

function manifestRel(jobId: string): string {
  return path.posix.join("jobs", jobId, "manifest.json");
}

async function atomicWrite(filePath: string, data: Buffer | string, durable = false): Promise<void> {
  const created = await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  if (durable) {
    const handle = await open(tmp, "wx");
    try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
  } else await writeFile(tmp, data);
  await rename(tmp, filePath);
  if (durable && process.platform !== "win32") {
    let directory = path.dirname(path.resolve(filePath));
    const stop = created ? path.dirname(path.resolve(created)) : directory;
    // Persist every newly created directory entry, not only the file's parent.
    for (;;) {
      const handle = await open(directory, "r");
      try { await handle.sync(); } finally { await handle.close(); }
      if (directory === stop) break;
      directory = path.dirname(directory);
    }
  }
}

async function metaFor(root: string, filePath: string, name: string, kind: EvidenceFileMeta["kind"]): Promise<EvidenceFileMeta> {
  const data = await readFile(filePath);
  return {
    name,
    path: path.relative(root, filePath).split(path.sep).join("/"),
    kind,
    bytes: data.byteLength,
    sha256: sha256(data),
  };
}

/** 单 Job 顺序写入器：stdout 回调可高频调用，但磁盘 append 始终保持事件顺序。 */

/** Strip NUL/control bytes from CLI stream frames before persistence (#548 / 22P05). */
function scrubEvidenceControlChars(value: unknown, depth = 0): unknown {
  if (depth > 8 || value == null) return value;
  if (typeof value === "string") return value.replace(/[\u0000-\u001f\u007f]/gu, " ");
  if (Array.isArray(value)) return value.map((entry) => scrubEvidenceControlChars(entry, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubEvidenceControlChars(entry, depth + 1);
    }
    return out;
  }
  return value;
}

export class JobEvidenceWriter {
  private readonly root: string;
  private readonly attemptRoot: string;
  private readonly streamPath: string;
  private queue: Promise<void> = Promise.resolve();
  private session: SessionBundle | undefined;
  private runtimeCaptureError: string | undefined;
  private sequence = 0;
  private pending = 0;
  private readonly safeAttemptId: string;

  constructor(private readonly jobId: string, private readonly cli: string, attemptId: string) {
    this.root = jobDir(jobId);
    const safeAttempt = attemptId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
    if (!safeAttempt) throw new Error("非法 evidence attempt id");
    this.safeAttemptId = safeAttempt;
    this.attemptRoot = path.join(this.root, "attempts", safeAttempt);
    this.streamPath = path.join(this.attemptRoot, "stream.ndjson");
    otlpPaths.set(jobId, path.join(this.attemptRoot, "otlp.ndjson"));
    activeWriters.set(jobId, this);
  }

  get unpersisted(): boolean {
    return this.pending > 0;
  }

  /** Resolve only after this event's line is persisted. Stream publication
   * uses the promise as its cursor visibility gate. */
  appendNormalized(event: Record<string, unknown>): Promise<number> {
    return this.appendNormalizedPersisted(event).then((entry) => entry.seq);
  }

  /** Persist one normalized frame and resolve with both its monotonic seq and the sanitized event written to disk. */
  appendNormalizedPersisted(
    event: Record<string, unknown>,
  ): Promise<{ seq: number; event: Record<string, unknown> }> {
    const seq = ++this.sequence;
    const safeEvent = sanitizeNormalizedEvidenceEvent(this.jobId, event);
    const line = JSON.stringify({ ...safeEvent, at: Date.now(), attempt_id: this.safeAttemptId, seq }) + "\n";
    this.pending += 1;
    this.queue = this.queue.then(async () => {
      try {
        // stream.ndjson 在 attempts/<id>/ 下，必须建 attempt 目录而不是仅 job 根目录
        await mkdir(this.attemptRoot, { recursive: true });
        await appendFile(this.streamPath, line, "utf8");
      } finally {
        this.pending -= 1;
      }
    });
    return this.queue.then(() => ({ seq, event: safeEvent }));
  }

  get attemptId(): string {
    return this.safeAttemptId;
  }

  /** Commit immutable bytes and their index before publishing a reference, including before finalize/restart. */
  async appendRuntimeArtifact(artifact: { name: string; content: string }): Promise<string> {
    if (!/^pi-rpc-[a-f0-9-]+-[0-9]+\.json$/.test(artifact.name)) throw new Error("Invalid runtime artifact name");
    const target = path.join(this.attemptRoot, "runtime", artifact.name);
    const meta: EvidenceFileMeta = { name: artifact.name, path: path.relative(this.root, target).split(path.sep).join("/"),
      kind: "vendor_export", bytes: Buffer.byteLength(artifact.content), sha256: sha256(artifact.content) };
    this.pending += 1;
    const operation = this.queue.then(async () => {
      try {
        const previous = await readEvidenceManifest(this.jobId);
        const retained = previous?.files.filter(file => file.path.startsWith(`attempts/${this.safeAttemptId}/runtime/`)) ?? [];
        if (retained.some(file => file.path === meta.path) || existsSync(target)) throw new Error("Runtime artifact already exists");
        const usage = new Map(retained.map(file => [path.basename(file.path), file.bytes]));
        const runtimeDir = path.dirname(target);
        // Failed index commits and interrupted temporary writes still consume
        // the Attempt budget, but are never published as trusted references.
        const directory = await opendir(runtimeDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (directory) for await (const entry of directory) {
          const info = await lstat(path.join(runtimeDir, entry.name));
          if (!info.isFile()) throw new Error("Runtime artifact budget unavailable");
          usage.set(entry.name, Math.max(usage.get(entry.name) ?? 0, info.size));
          if (usage.size >= 128 || [...usage.values()].reduce((sum, bytes) => sum + bytes, 0) + meta.bytes > 128 * 1024 * 1024) {
            throw new Error("Runtime artifact budget exceeded");
          }
        }
        if (usage.size >= 128 || [...usage.values()].reduce((sum, bytes) => sum + bytes, 0) + meta.bytes > 128 * 1024 * 1024) {
          throw new Error("Runtime artifact budget exceeded");
        }
        await atomicWrite(target, artifact.content, true);
        const manifest: JobEvidenceManifest = {
          v: 1, job_id: this.jobId, cli: this.cli, session_id: previous?.session_id ?? null,
          created_at: previous?.created_at ?? new Date().toISOString(), finalized_at: null,
          files: [...(previous?.files ?? []), meta],
          ...(previous?.capture_error ? { capture_error: previous.capture_error } : {}),
        };
        await atomicWrite(path.join(this.root, "manifest.json"), JSON.stringify(manifest, null, 2), true);
      } catch (error) {
        this.runtimeCaptureError = "Runtime artifact capture failed";
        throw error;
      } finally { this.pending -= 1; }
    });
    // Reject this capture without poisoning diagnostic writes and finalization.
    this.queue = operation.catch(() => { /* best-effort: isolate queue chain from single capture failure; caller awaits operation directly */ });
    await operation;
    return meta.path;
  }

  /** 将 Plan v2 子任务从 /workspace 读取的输出文件原子留存到当前 Attempt 的 outputs 目录与 manifest。 */
  async retainPlanOutputArtifact(artifact: { name: string; content: Buffer }): Promise<RetainedPlanOutputArtifact> {
    if (artifact.content.byteLength < 1 || artifact.content.byteLength > PLAN_OUTPUT_FILE_MAX_BYTES) {
      const error = new Error("Plan output artifact size out of range") as NodeJS.ErrnoException;
      error.code = "PLAN_OUTPUT_INVALID_SIZE";
      throw error;
    }
    const secrets = exactSecrets(this.jobId);
    for (const secret of secrets) {
      if (secret && artifact.content.indexOf(Buffer.from(secret, "utf8")) >= 0) {
        const error = new Error("Plan output artifact contains protected secret") as NodeJS.ErrnoException;
        error.code = "PLAN_OUTPUT_SECRET_DETECTED";
        throw error;
      }
    }
    const base = path.posix.basename(String(artifact.name || "").replace(/\\/g, "/"))
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 80);
    const safeName = base || "artifact.bin";
    const digest = sha256(artifact.content);
    const relPath = path.posix.join("attempts", this.safeAttemptId, "outputs", `${digest}-${safeName}`);
    const target = resolvePathUnder(this.root, relPath);
    const meta: EvidenceFileMeta = {
      name: safeName,
      path: relPath,
      kind: "plan_output",
      bytes: artifact.content.byteLength,
      sha256: digest,
    };

    this.pending += 1;
    const operation = this.queue.then(async (): Promise<RetainedPlanOutputArtifact> => {
      let clientError = false;
      try {
        const previous = await readEvidenceManifest(this.jobId);
        const existing = previous?.files.find((file) => file.path === relPath);
        if (existing && existing.kind === "plan_output" && existing.sha256 === digest && existing.bytes === meta.bytes && existsSync(target)) {
          return { path: relPath, bytes: meta.bytes, sha256: digest };
        }
        const prefix = `attempts/${this.safeAttemptId}/outputs/`;
        const retained = previous?.files.filter((file) => file.path.startsWith(prefix)) ?? [];
        const usage = new Map(retained.map((file) => [path.basename(file.path), file.bytes]));
        const outputsDir = path.dirname(target);
        const directory = await opendir(outputsDir).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (directory) {
          for await (const entry of directory) {
            const info = await lstat(path.join(outputsDir, entry.name));
            if (!info.isFile()) {
              clientError = true;
              const err = new Error("Plan output budget unavailable") as NodeJS.ErrnoException;
              err.code = "PLAN_OUTPUT_BUDGET_EXCEEDED";
              throw err;
            }
            usage.set(entry.name, Math.max(usage.get(entry.name) ?? 0, info.size));
          }
        }
        const targetBase = path.basename(target);
        const nextCount = usage.has(targetBase) ? usage.size : usage.size + 1;
        const nextBytes = [...usage.entries()]
          .filter(([name]) => name !== targetBase)
          .reduce((sum, [, bytes]) => sum + bytes, 0) + meta.bytes;
        if (nextCount > PLAN_OUTPUT_ATTEMPT_MAX_FILES || nextBytes > PLAN_OUTPUT_ATTEMPT_MAX_BYTES) {
          clientError = true;
          const err = new Error("Plan output budget exceeded") as NodeJS.ErrnoException;
          err.code = "PLAN_OUTPUT_BUDGET_EXCEEDED";
          throw err;
        }
        await atomicWrite(target, artifact.content, true);
        const mergedFiles = [...new Map([...(previous?.files ?? []), meta].map((file) => [file.path, file])).values()];
        const manifest: JobEvidenceManifest = {
          v: 1,
          job_id: this.jobId,
          cli: this.cli,
          session_id: previous?.session_id ?? null,
          created_at: previous?.created_at ?? new Date().toISOString(),
          finalized_at: null,
          files: mergedFiles,
          ...(previous?.capture_error ? { capture_error: previous.capture_error } : {}),
        };
        await atomicWrite(path.join(this.root, "manifest.json"), JSON.stringify(manifest, null, 2), true);
        return { path: relPath, bytes: meta.bytes, sha256: digest };
      } catch (error) {
        if (!clientError) this.runtimeCaptureError = "Plan output artifact capture failed";
        throw error;
      } finally {
        this.pending -= 1;
      }
    });
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  setSession(session: SessionBundle | undefined): void {
    this.session = session;
  }

  async finalize(captureError?: string): Promise<{ uri: string; manifest: JobEvidenceManifest }> {
    await this.queue;
    await (otlpQueues.get(this.jobId) ?? Promise.resolve());
    await mkdir(this.attemptRoot, { recursive: true });
    const previous = await readEvidenceManifest(this.jobId);
    const files: EvidenceFileMeta[] = [];

    if (existsSync(this.streamPath)) {
      const raw = await readFile(this.streamPath);
      const gzPath = `${this.streamPath}.gz`;
      await atomicWrite(gzPath, await gzipP(raw));
      await rm(this.streamPath, { force: true });
      files.push(await metaFor(this.root, gzPath, "normalized stream", "stream"));
    }

    const otlpPath = path.join(this.attemptRoot, "otlp.ndjson");
    if (existsSync(otlpPath)) {
      const raw = await readFile(otlpPath);
      const gzPath = `${otlpPath}.gz`;
      await atomicWrite(gzPath, await gzipP(raw));
      await rm(otlpPath, { force: true });
      files.push(await metaFor(this.root, gzPath, "OTLP telemetry", "otlp"));
    }

    for (const artifact of this.session?.artifacts ?? []) {
      const relParts = artifact.name.split("/").filter((part) => part && part !== "." && part !== "..");
      const rel = path.join("sessions", ...relParts);
      const target = path.join(this.attemptRoot, rel);
      if (!target.startsWith(path.join(this.attemptRoot, "sessions") + path.sep)) {
        throw new Error("Session artifact 路径越界");
      }
      await atomicWrite(target, artifact.content);
      files.push(await metaFor(this.root, target, artifact.name, artifact.kind));
    }

    const mergedFiles = [...(previous?.files ?? []), ...files];
    const manifest: JobEvidenceManifest = {
      v: 1,
      job_id: this.jobId,
      cli: this.session?.cli ?? this.cli,
      session_id: this.session?.sessionId ?? null,
      created_at: previous?.created_at ?? new Date().toISOString(),
      finalized_at: new Date().toISOString(),
      files: [...new Map(mergedFiles.map((file) => [file.path, file])).values()],
      ...(previous?.capture_error || this.session?.captureError || captureError || this.runtimeCaptureError
        ? { capture_error: [previous?.capture_error, this.session?.captureError, captureError, this.runtimeCaptureError].filter(Boolean).join("；") }
        : {}),
    };
    await atomicWrite(path.join(this.root, "manifest.json"), JSON.stringify(manifest, null, 2), true);
    otlpQueues.delete(this.jobId);
    if (otlpPaths.get(this.jobId) === otlpPath) otlpPaths.delete(this.jobId);
    if (activeWriters.get(this.jobId) === this) activeWriters.delete(this.jobId);
    return { uri: manifestRel(this.jobId), manifest };
  }
}

const activeWriters = new Map<string, JobEvidenceWriter>();

export function inspectProcessStreamWriter(jobId: string): { active: boolean; unpersisted: boolean } {
  const writer = activeWriters.get(jobId);
  return { active: Boolean(writer), unpersisted: writer?.unpersisted === true };
}

export function clearJobEvidenceWritersForTests(): void {
  activeWriters.clear();
}

/** 接收 CLI 原生 OTLP/HTTP 信号；原始 payload 只落本地 Job 证据，不进入语义状态机。 */
export function appendOtlpEnvelope(
  jobId: string,
  signal: "logs" | "metrics" | "traces",
  contentType: string,
  body: unknown,
): Promise<void> {
  const root = jobDir(jobId);
  const target = otlpPaths.get(jobId) ?? path.join(root, "unassigned-otlp.ndjson");
  const secrets = exactSecrets(jobId);
  let payload: unknown = redactEvidenceValue(body, secrets);
  if (Buffer.isBuffer(body)) {
    if (body.byteLength > 2 * 1024 * 1024) return Promise.reject(new Error("OTLP payload 超过 2 MiB"));
    payload = { encoding: "base64", data: (payload as Buffer).toString("base64") };
  }
  const line = JSON.stringify({ at: new Date().toISOString(), signal, content_type: contentType, payload }) + "\n";
  const next = (otlpQueues.get(jobId) ?? Promise.resolve()).then(async () => {
    await mkdir(path.dirname(target), { recursive: true });
    await appendFile(target, line, "utf8");
  });
  otlpQueues.set(jobId, next.catch(() => { /* best-effort: keep per-job OTLP queue advancing; caller observes next rejection */ }));
  return next;
}

export async function readEvidenceManifest(jobId: string): Promise<JobEvidenceManifest | null> {
  try {
    return JSON.parse(await readFile(resolvePathUnder(jobDir(jobId), "manifest.json"), "utf8")) as JobEvidenceManifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const MAX_SYNTHETIC_STREAM_FILES = 32;
const MAX_SYNTHETIC_ATTEMPT_ENTRIES = 128;

/**
 * A Scheduler crash can leave durable raw stream files without a finalized
 * manifest. Expose only bounded metadata for those files. The raw stream is
 * mutable, so no stable SHA-256 or Session artifact is fabricated.
 */
export async function readEvidenceManifestOrInflight(
  jobId: string,
  options: { cli?: string | null; captureError?: string } = {},
): Promise<JobEvidenceManifest | null> {
  const finalized = await readEvidenceManifest(jobId);
  if (finalized?.finalized_at) return finalized;
  const captureError = [...new Set([finalized?.capture_error, options.captureError].filter(Boolean))].join("；");
  const partial = finalized ? { ...finalized, inflight: true, ...(captureError ? { capture_error: captureError } : {}) } : null;

  const root = jobDir(jobId);
  const attemptsRoot = resolvePathUnder(root, "attempts");
  const files: EvidenceFileMeta[] = [];
  let truncated = false;
  let createdAt = Number.POSITIVE_INFINITY;
  let inspectedEntries = 0;
  let directory: Awaited<ReturnType<typeof opendir>>;
  try {
    directory = await opendir(attemptsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return partial;
    throw error;
  }
  try {
    for await (const entry of directory) {
      inspectedEntries += 1;
      if (inspectedEntries > MAX_SYNTHETIC_ATTEMPT_ENTRIES) {
        truncated = true;
        break;
      }
      if (!entry.isDirectory()) continue;
      if (files.length >= MAX_SYNTHETIC_STREAM_FILES) {
        truncated = true;
        break;
      }
      const streamPath = resolvePathUnder(attemptsRoot, entry.name, "stream.ndjson");
      try {
        const info = await stat(streamPath);
        if (!info.isFile()) continue;
        createdAt = Math.min(createdAt, info.birthtimeMs || info.mtimeMs);
        files.push({
          name: "normalized stream (inflight)",
          path: path.relative(root, streamPath).split(path.sep).join("/"),
          kind: "stream",
          bytes: info.size,
          sha256: null,
          inflight: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    await directory.close().catch(() => { /* best-effort: opendir handle may already be closed after async iteration finishes */ });
  }
  if (files.length === 0) return partial;
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    ...(partial ?? {}),
    v: 1,
    job_id: jobId,
    cli: finalized?.cli || options.cli?.trim() || "unknown",
    session_id: finalized?.session_id ?? null,
    created_at: finalized?.created_at ?? new Date(Number.isFinite(createdAt) ? createdAt : Date.now()).toISOString(),
    finalized_at: null,
    files: [...new Map([...(finalized?.files ?? []), ...files].map(file => [file.path, file])).values()],
    ...(!finalized ? { synthetic: true } : {}),
    inflight: true,
    ...(truncated ? { truncated: true } : {}),
    ...(captureError ? { capture_error: captureError } : {}),
  };
}

function resolveManifestFile(jobId: string, file: EvidenceFileMeta): string {
  return resolvePathUnder(jobDir(jobId), file.path);
}

const SESSION_ARTIFACT_KINDS = new Set<EvidenceFileMeta["kind"]>(["main", "subagent", "vendor_export"]);
/** 在线 Session 预览上限。完整归档仍走 download；超过此值只截前缀并标 truncated。 */
export const SESSION_VIEW_MAX_BYTES = 8 * 1024 * 1024;

export function isSessionArtifact(file: Pick<EvidenceFileMeta, "kind">): boolean {
  return SESSION_ARTIFACT_KINDS.has(file.kind);
}

export function listSessionArtifacts(manifest: JobEvidenceManifest | null | undefined): EvidenceFileMeta[] {
  return (manifest?.files ?? []).filter(isSessionArtifact);
}

/** 下拉展示：主会话 / vendor 在前，不改变默认选用哪一份。 */
export function sortSessionArtifacts(artifacts: readonly EvidenceFileMeta[]): EvidenceFileMeta[] {
  return [...artifacts].sort((left, right) => {
    const rank = (kind: EvidenceFileMeta["kind"]) => kind === "subagent" ? 1 : 0;
    return rank(left.kind) - rank(right.kind) || left.path.localeCompare(right.path);
  });
}

function defaultSessionArtifact(artifacts: readonly EvidenceFileMeta[]): EvidenceFileMeta | undefined {
  return [...artifacts].reverse().find((file) => file.kind === "main" || file.kind === "vendor_export")
    ?? artifacts[0];
}

export async function readSessionArtifact(
  jobId: string,
  path?: string | null,
): Promise<{
  meta: EvidenceFileMeta;
  content: Buffer;
  artifacts: EvidenceFileMeta[];
  projection?: { kind: "pi-memory-redacted"; bytes: number; sha256: string };
} | null> {
  const manifest = await readEvidenceManifest(jobId);
  const artifacts = listSessionArtifacts(manifest);
  if (artifacts.length === 0) return null;
  const meta = path
    ? artifacts.find((file) => file.path === path)
    : defaultSessionArtifact(artifacts);
  if (!meta) return null;
  const original = await readFile(resolveManifestFile(jobId, meta));
  const firstLf = original.indexOf(0x0a);
  let piHeader = false;
  if (firstLf > 0 && firstLf < 16 * 1024) {
    try {
      const header = JSON.parse(original.subarray(0, firstLf).toString("utf8"));
      piHeader = header?.type === "session" && header.version === 3
        && typeof header.id === "string" && typeof header.cwd === "string";
    } catch { /* A different CLI's first record is not a Pi header. */ }
  }
  let content = original;
  if (manifest?.cli === "pi" || piHeader || /^attempts\/[^/]+\/runtime\/pi-rpc-[a-f0-9-]+-[0-9]+\.json$/.test(meta.path)) {
    const text = original.toString("utf8");
    const redacted = redactPiObservationalMemoryText(text);
    if (redacted !== text) content = Buffer.from(redacted, "utf8");
  }
  // Source manifest hashes describe immutable retained bytes. A redacted read
  // is explicitly projected, before either route truncates or downloads it.
  return {
    meta, content, artifacts: sortSessionArtifacts(artifacts),
    ...(content !== original ? {
      projection: { kind: "pi-memory-redacted" as const, bytes: content.byteLength, sha256: sha256(content) },
    } : {}),
  };
}

const MAX_STREAM_READ_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_STREAM_COMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_STREAM_FILES_PER_REQUEST = 32;
const MAX_STREAM_DECOMPRESSED_TOTAL = 96 * 1024 * 1024;
export const MAX_STREAM_RETAINED_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_RECORDS = 20_000;
const MAX_STREAM_RECORD_BYTES = 256 * 1024;

function streamCursor(record: Record<string, unknown>): string | null {
  const attempt = typeof record.attempt_id === "string" ? record.attempt_id : null;
  const seq = Number(record.seq);
  return attempt && Number.isSafeInteger(seq) && seq > 0
    ? encodeCursor({ kind: "stream", attempt_id: attempt, seq })
    : null;
}

export async function readTail(filePath: string): Promise<{ raw: Buffer; truncated: boolean; aligned: boolean; bytes: number }> {
  const info = await stat(filePath);
  if (info.size <= MAX_STREAM_READ_BYTES) return { raw: await readFile(filePath), truncated: false, aligned: true, bytes: info.size };
  const handle = await open(filePath, "r");
  try {
    const length = MAX_STREAM_READ_BYTES;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, info.size - length);
    // The first line is usually partial after a tail read; dropping it keeps
    // JSON parsing deterministic and makes the watermark honest.
    const firstNewline = buffer.indexOf(0x0a);
    return {
      raw: firstNewline >= 0 ? buffer.subarray(firstNewline + 1) : Buffer.alloc(0),
      truncated: true,
      // The raw tail is aligned here; parseStreamFile must not discard a
      // second complete line from its already-trimmed first record.
      aligned: firstNewline >= 0,
      bytes: info.size,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Stream a gzip archive through a bounded tail ring.  Never materialize the
 * decompressed archive: a hostile compression ratio is stopped at the budget
 * and reported as truncated so callers can surface a cursor gap explicitly.
 */
export async function readGzipTail(filePath: string): Promise<{
  raw: Buffer;
  truncated: boolean;
  aligned: boolean;
  bytes: number;
  compressedBytes: number;
  decompressedBytes: number;
}> {
  const input = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  const gunzip = createGunzip();
  const chunks: Buffer[] = [];
  let tailBytes = 0;
  let compressedBytes = 0;
  let decompressedBytes = 0;
  let truncated = false;
  let settled = false;

  const pushTail = (chunk: Buffer) => {
    if (chunk.byteLength >= MAX_STREAM_READ_BYTES) {
      chunks.length = 0;
      chunks.push(chunk.subarray(chunk.byteLength - MAX_STREAM_READ_BYTES));
      tailBytes = MAX_STREAM_READ_BYTES;
      return;
    }
    chunks.push(chunk);
    tailBytes += chunk.byteLength;
    while (tailBytes > MAX_STREAM_READ_BYTES && chunks.length > 0) {
      const first = chunks[0]!;
      const drop = Math.min(first.byteLength, tailBytes - MAX_STREAM_READ_BYTES);
      if (drop === first.byteLength) chunks.shift();
      else chunks[0] = first.subarray(drop);
      tailBytes -= drop;
    }
  };

  const raw = await new Promise<Buffer>((resolve, reject) => {
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(Buffer.concat(chunks, tailBytes));
    };
    input.on("data", (chunk: Buffer) => {
      compressedBytes += chunk.byteLength;
      if (compressedBytes > MAX_STREAM_COMPRESSED_BYTES && !truncated) {
        truncated = true;
        input.destroy();
        gunzip.destroy();
        finish();
      }
    });
    gunzip.on("data", (chunk: Buffer) => {
      decompressedBytes += chunk.byteLength;
      pushTail(chunk);
      if (decompressedBytes > MAX_STREAM_DECOMPRESSED_BYTES && !truncated) {
        truncated = true;
        input.destroy();
        gunzip.destroy();
        finish();
      }
    });
    gunzip.once("end", () => finish());
    gunzip.once("error", (error) => {
      // Destroying a stream after hitting a safety budget emits an abort-like
      // error; that is an expected bounded read, not a request failure.
      if (truncated) finish();
      else finish(error);
    });
    input.once("error", (error) => {
      if (truncated) finish();
      else finish(error);
    });
    input.pipe(gunzip);
  });
  // A decompressed gzip tail starts at an arbitrary byte boundary. The parser
  // performs the one necessary partial-line trim.
  return { raw, truncated, aligned: false, bytes: raw.byteLength, compressedBytes, decompressedBytes };
}

export async function parseStreamFile(
  filePath: string,
  attemptHint: string | null,
  compressed: boolean,
): Promise<{
  records: Record<string, unknown>[];
  recordBytes: number[];
  truncated: boolean;
  bytes: number;
  decompressedBytes: number;
}> {
  const read = compressed ? await readGzipTail(filePath) : await readTail(filePath);
  let raw = read.raw;
  if (read.truncated && !read.aligned) {
    // The first line in a bounded tail can be partial.  Dropping it avoids
    // fabricating a record and makes the returned gap explicit.
    const firstNewline = raw.indexOf(0x0a);
    raw = firstNewline >= 0 ? raw.subarray(firstNewline + 1) : Buffer.alloc(0);
  }
  const fallbackAttempt = attemptHint ?? path.basename(path.dirname(filePath));
  let fallbackSeq = 0;
  let oversized = false;
  const recordBytes: number[] = [];
  const records = raw
    .toString("utf8")
    .split("\n")
    .filter((line) => {
      if (!line) return false;
      if (Buffer.byteLength(line, "utf8") > MAX_STREAM_RECORD_BYTES) {
        oversized = true;
        return false;
      }
      return true;
    })
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const attempt = typeof parsed.attempt_id === "string" ? parsed.attempt_id : fallbackAttempt;
        const seq = Number(parsed.seq);
        const record = {
          ...parsed,
          attempt_id: attempt,
          seq: Number.isSafeInteger(seq) && seq > 0 ? seq : ++fallbackSeq,
        };
        recordBytes.push(Buffer.byteLength(JSON.stringify(record), "utf8"));
        return [record];
      } catch {
        return [];
      }
    });
  return {
    records,
    recordBytes,
    truncated: read.truncated || oversized,
    bytes: read.raw.byteLength,
    decompressedBytes:
      "decompressedBytes" in read && typeof read.decompressedBytes === "number"
        ? read.decompressedBytes
        : read.bytes,
  };
}

interface StreamFileCandidate {
  filePath: string;
  attempt: string | null;
  compressed: boolean;
}

function streamAttemptFromPath(filePath: string): string | null {
  return filePath.match(/attempts\/([^/]+)\/stream\.ndjson(?:\.gz)?$/)?.[1] ?? null;
}

async function evidenceStreamRecords(
  jobId: string,
  options: { tail?: boolean; cursor?: CursorPayload | null } = {},
): Promise<{
  records: Record<string, unknown>[];
  live: boolean;
  truncated: boolean;
  hasLocalFiles: boolean;
}> {
  const manifest = await readEvidenceManifest(jobId);
  const records: Record<string, unknown>[] = [];
  const parsedPaths = new Set<string>();
  let hasRaw = false;
  let hasLocalFiles = false;
  let truncated = false;
  let retainedBytes = 0;
  let decompressedBytes = 0;
  const cursor = options.cursor;
  const appendFile = async (candidate: StreamFileCandidate) => {
    const { filePath, attempt, compressed } = candidate;
    if (parsedPaths.has(filePath)) return;
    if (parsedPaths.size >= MAX_STREAM_FILES_PER_REQUEST || decompressedBytes >= MAX_STREAM_DECOMPRESSED_TOTAL) {
      truncated = true;
      return;
    }
    parsedPaths.add(filePath);
    try {
      const parsed = await parseStreamFile(filePath, attempt, compressed);
      hasLocalFiles = true;
      decompressedBytes += parsed.decompressedBytes;
      truncated ||= parsed.truncated;
      if (decompressedBytes > MAX_STREAM_DECOMPRESSED_TOTAL) truncated = true;
      const cursorIndex = cursor && attempt === cursor.attempt_id
        ? parsed.records.findIndex(
          (record) => record.attempt_id === cursor.attempt_id && Number(record.seq) === cursor.seq,
        )
        : -1;
      if (cursor && attempt === cursor.attempt_id && cursorIndex < 0) return;
      const indexes = Array.from({ length: parsed.records.length }, (_, index) => index);
      const selectedIndexes = cursorIndex >= 0
        ? indexes.slice(cursorIndex)
        : options.tail && !options.cursor
          ? indexes.reverse()
          : indexes;
      for (const index of selectedIndexes) {
        const record = parsed.records[index]!;
        const bytes = parsed.recordBytes[index] ?? Buffer.byteLength(JSON.stringify(record), "utf8");
        if (
          records.length >= MAX_STREAM_RECORDS ||
          retainedBytes + bytes > MAX_STREAM_RETAINED_BYTES
        ) {
          truncated = true;
          break;
        }
        records.push(record);
        retainedBytes += bytes;
      }
      if (records.length >= MAX_STREAM_RECORDS || retainedBytes >= MAX_STREAM_RETAINED_BYTES) {
        // Reaching any retained bound makes the omitted suffix/prefix an
        // explicit gap and prevents lower-priority candidates from consuming
        // more memory after the preferred raw/target attempt was retained.
        truncated = true;
      }
    } catch (error) {
      // Finalization can gzip+remove a raw file between stat and open. Treat
      // that narrow race as a cache miss; the manifest refresh below picks up
      // the replacement archive when it is already committed.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  const attemptsRoot = resolvePathUnder(jobDir(jobId), "attempts");
  const rawFiles: Array<StreamFileCandidate & { mtime: number }> = [];
  try {
    const entries = await readdir(attemptsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = resolvePathUnder(attemptsRoot, entry.name, "stream.ndjson");
      try {
        const info = await stat(file);
        hasRaw = true;
        rawFiles.push({ filePath: file, attempt: entry.name, compressed: false, mtime: info.mtimeMs });
      } catch {
        /* a finalize may remove the raw file between readdir and stat */
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // A finalize may have replaced a raw file after the first manifest read;
  // refresh before planning so the same request can observe the committed
  // archive without spending the bounded read budget on stale history first.
  const refreshedManifest = await readEvidenceManifest(jobId);
  const manifestFiles = new Map<string, EvidenceFileMeta>();
  for (const current of [manifest, refreshedManifest]) {
    for (const file of current?.files.filter((candidate) => candidate.kind === "stream") ?? []) {
      manifestFiles.set(file.path, file);
    }
  }
  const manifestFilesInOrder: StreamFileCandidate[] = [...manifestFiles.values()].map((meta) => {
    const filePath = resolveManifestFile(jobId, meta);
    return {
      filePath,
      attempt: streamAttemptFromPath(meta.path),
      compressed: filePath.endsWith(".gz"),
    };
  });
  const rawFilesInOrder = rawFiles.sort((a, b) => a.mtime - b.mtime);
  const allCandidates = [...manifestFilesInOrder, ...rawFilesInOrder];
  const candidateKey = (candidate: StreamFileCandidate): string => candidate.filePath;
  const seenCandidates = new Set<string>();
  const addCandidate = (candidate: StreamFileCandidate, ordered: StreamFileCandidate[]) => {
    const key = candidateKey(candidate);
    if (seenCandidates.has(key)) return;
    seenCandidates.add(key);
    ordered.push(candidate);
  };
  const orderedCandidates: StreamFileCandidate[] = [];
  const cursorAttempt = options.cursor?.attempt_id;
  if (cursorAttempt) {
    // A cursor is a request for the suffix of one attempt.  Read that attempt
    // first, then later attempts, so a long archive prefix cannot hide the
    // cursor behind the global file/decompression budgets.
    const target = allCandidates.findIndex((candidate) => candidate.attempt === cursorAttempt);
    if (target >= 0) {
      for (const candidate of allCandidates) {
        if (candidate.attempt === cursorAttempt) addCandidate(candidate, orderedCandidates);
      }
      for (const candidate of allCandidates.slice(target + 1)) {
        addCandidate(candidate, orderedCandidates);
      }
    } else {
      for (const candidate of allCandidates) addCandidate(candidate, orderedCandidates);
    }
  } else if (options.tail) {
    // Tail consumers need the current raw attempt and newest archives before
    // older history.  The final record sort below restores event order.
    for (const candidate of [...rawFilesInOrder].reverse()) addCandidate(candidate, orderedCandidates);
    for (const candidate of [...manifestFilesInOrder].reverse()) addCandidate(candidate, orderedCandidates);
  } else {
    // Ordinary first pages retain the historical forward scan order.
    for (const candidate of allCandidates) addCandidate(candidate, orderedCandidates);
  }
  for (const candidate of orderedCandidates) {
    if (
      retainedBytes >= MAX_STREAM_RETAINED_BYTES ||
      records.length >= MAX_STREAM_RECORDS ||
      decompressedBytes >= MAX_STREAM_DECOMPRESSED_TOTAL
    ) {
      truncated = true;
      break;
    }
    await appendFile(candidate);
  }

  records.sort((a, b) => {
    const at = Number(a.at ?? 0) - Number(b.at ?? 0);
    if (at !== 0) return at;
    return Number(a.seq ?? 0) - Number(b.seq ?? 0);
  });
  return {
    records,
    live: hasRaw || !(refreshedManifest ?? manifest),
    truncated,
    hasLocalFiles: hasLocalFiles || hasRaw,
  };
}

/**
 * Read a bounded process page from local BLOB_DIR evidence.
 * The in-memory bus is not a catch-up source. Missing local files on a
 * replica that expected them are `visibility=unavailable`, not a silent empty
 * page and not a CURSOR_GAP.
 */
export async function readNormalizedStreamPage(
  jobId: string,
  options: {
    after?: string | null;
    limit?: number;
    live?: boolean;
    tail?: boolean;
    expectLocal?: boolean;
  } = {},
): Promise<PageEnvelope<Record<string, unknown>>> {
  const limit = pageLimit(options.limit, 50);
  const after = options.after ?? null;
  const cursor = parseCursor(after, "stream");
  const writer = inspectProcessStreamWriter(jobId);
  const { records, live: detectedLive, truncated, hasLocalFiles } = await evidenceStreamRecords(jobId, {
    tail: options.tail,
    cursor,
  });
  const hasLocalSource = hasLocalFiles || writer.active;
  const visibility = (options.expectLocal && !hasLocalSource ? "unavailable" : "local") as "local" | "unavailable";
  const envelope = {
    source: "evidence" as const,
    visibility,
    unpersisted: writer.unpersisted,
    live: options.live ?? detectedLive,
  };
  if (cursor?.attempt_id && Number.isSafeInteger(cursor.seq) && !hasLocalSource) {
    return page([], {
      after,
      nextCursor: null,
      hasMore: false,
      watermark: new Date().toISOString(),
      ...envelope,
    });
  }
  let start = options.tail && !cursor ? Math.max(0, records.length - limit) : 0;
  if (cursor?.attempt_id && Number.isSafeInteger(cursor.seq)) {
    const found = records.findIndex(
      (record) => record.attempt_id === cursor.attempt_id && Number(record.seq) === cursor.seq,
    );
    if (found < 0) throw new CursorError("CURSOR_GAP");
    start = found + 1;
  }
  const selected = records.slice(start, start + limit).map((record) => {
    const cursorValue = streamCursor(record);
    return cursorValue ? { ...record, cursor: cursorValue } : record;
  });
  const next = selected.at(-1);
  const nextCursor = next ? streamCursor(next) : null;
  return page(selected, {
    after,
    nextCursor,
    hasMore: start + selected.length < records.length,
    watermark: nextCursor ?? new Date().toISOString(),
    truncated,
    gap: truncated,
    ...envelope,
  });
}

export async function readNormalizedStream(
  jobId: string,
  options: { after?: string | null; tail?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  const cursor = parseCursor(options.after ?? null, "stream");
  const result = await evidenceStreamRecords(jobId, { tail: options.tail, cursor });
  return result.records.slice(-5000);
}

export async function evidenceSize(jobId: string): Promise<number> {
  const manifest = await readEvidenceManifest(jobId);
  if (!manifest) return 0;
  return (await stat(path.join(jobDir(jobId), "manifest.json"))).size + manifest.files.reduce((n, f) => n + f.bytes, 0);
}
