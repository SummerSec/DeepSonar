// #2107：Pi 1.12.0 输出严格 JSONL。沙箱在 stdout 越过传输边界之前分片，宿主按原字节重组。

/** Default chunk payload size. Kept well under the 8 MiB per-event bound. */
export const PI_RPC_CHUNK_BYTES_DEFAULT = 4 * 1024 * 1024;
/** Absolute reassembled-payload ceiling; this is protection, not a normal path. */
export const PI_RPC_CHUNK_HARD_MAX_BYTES = 256 * 1024 * 1024;
/** How long an incomplete group may hold memory before it is discarded. */
export const PI_RPC_CHUNK_TIMEOUT_MS = 30_000;
/** Bounded concurrency: how many partially received records may be pending. */
export const PI_RPC_CHUNK_MAX_PENDING = 8;
/** Guard against `total` being used to allocate unbounded maps. */
export const PI_RPC_CHUNK_MAX_PARTS = 4096;

export const PI_RPC_CHUNK_MIN_BYTES = PI_RPC_CHUNK_HARD_MAX_BYTES / PI_RPC_CHUNK_MAX_PARTS;
export const PI_RPC_SENDER_PATH = "/workspace/.deepsonar/pi-rpc-sender.mjs";

export interface PiRpcLimits {
  readonly rpc_chunking: boolean;
  readonly rpc_chunk_bytes: number;
  readonly rpc_max_event_bytes: number;
}

/** 为 UUID、两个四位序号、JSON 包装和换行保留空间。 */
export function piRpcSliceBytes(limits: PiRpcLimits): number {
  return Math.min(limits.rpc_chunk_bytes, Math.floor((limits.rpc_max_event_bytes - 128) / 4) * 3);
}

const SENDER_ERROR_PREFIX = "PI_RPC_SENDER_ERROR:";
const SENDER_ERRORS = ["PI_RPC_MESSAGE_TOO_LARGE", "PI_RPC_CHUNK_TOO_MANY_PARTS", "PI_RPC_TRUNCATED_FRAME", "PI_RPC_SENDER_FAILED"] as const;
const SENDER_LINES = SENDER_ERRORS.flatMap(code => ["\n", "\r\n"].map(eol => ({ code, line: SENDER_ERROR_PREFIX + code + eol })));

/** 每个进程只保留仍可能匹配的固定行和位置，不缓存 stderr 原文。 */
export class PiRpcSenderErrors {
  private candidates = SENDER_LINES;
  private offset = 0;
  last?: typeof SENDER_ERRORS[number];

  push(chunk: string): void {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf("\n", start);
      const end = lf < 0 ? chunk.length : lf + 1;
      if (this.candidates.length) {
        const next = this.offset + end - start;
        this.candidates = this.candidates.filter(({ line }) =>
          next <= line.length && chunk.startsWith(line.slice(this.offset, next), start));
        this.offset = next;
      }
      if (lf < 0) return;
      // 候选行自带换行符，只有整行相等才会在 LF 处留下候选。
      if (this.candidates[0]) this.last = this.candidates[0].code;
      this.candidates = SENDER_LINES;
      this.offset = 0;
      start = end;
    }
  }
}

/** 单独运行在沙箱中。stdin 和 stderr 直通 Pi，stdout 等上一帧写完再读，保留子进程退出失败。 */
export function piRpcSenderSource(limits: PiRpcLimits): string {
  if (!Number.isSafeInteger(limits.rpc_max_event_bytes) || limits.rpc_max_event_bytes < 1024 * 1024
    || limits.rpc_max_event_bytes > PI_RPC_CHUNK_HARD_MAX_BYTES) throw new Error("PI_RPC_MAX_BYTES_INVALID");
  if (!Number.isSafeInteger(limits.rpc_chunk_bytes) || limits.rpc_chunk_bytes < PI_RPC_CHUNK_MIN_BYTES
    || limits.rpc_chunk_bytes > PI_RPC_CHUNK_BYTES_DEFAULT) throw new Error("PI_RPC_CHUNK_SIZE_INVALID");
  return String.raw`
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
const limit = ${limits.rpc_max_event_bytes};
const size = ${piRpcSliceBytes(limits)};
const hard = ${PI_RPC_CHUNK_HARD_MAX_BYTES};
const [cli, ...args] = process.argv.slice(2);
let child, closed, failure;
function fail(error) {
  if (failure) return;
  const allowed = ${JSON.stringify(SENDER_ERRORS)};
  failure = error instanceof Error && allowed.includes(error.message) ? error.message : 'PI_RPC_SENDER_FAILED';
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* 清理失败不能覆盖原错误。 */ }
  }
}
const blocks = [Buffer.alloc(size)];
let bytes = 0;
async function send(frame) {
  if (failure) throw new Error(failure);
  // write 返回 true 只说明缓冲区未满，最后一帧也要等写入回调。
  await new Promise((resolve, reject) => {
    process.stdout.write(frame, error => error ? reject(error) : resolve());
  });
}
async function flush() {
  if (bytes && blocks[Math.floor((bytes - 1) / size)][(bytes - 1) % size] === 13) bytes--;
  if (bytes > hard) throw new Error('PI_RPC_MESSAGE_TOO_LARGE');
  if (bytes <= limit) {
    const line = Buffer.concat(blocks, bytes + 1);
    line[bytes] = 10;
    await send(line);
  } else {
    const id = randomUUID();
    const total = Math.ceil(bytes / size);
    if (total > ${PI_RPC_CHUNK_MAX_PARTS}) throw new Error('PI_RPC_CHUNK_TOO_MANY_PARTS');
    for (let seq = 1; seq <= total; seq++) {
      const data = blocks[seq - 1].toString('base64', 0, Math.min(size, bytes - (seq - 1) * size));
      const frame = JSON.stringify({ type: 'chunk', id, seq, total, data }) + '\n';
      if (frame.length > limit) throw new Error('PI_RPC_MESSAGE_TOO_LARGE');
      await send(frame);
    }
  }
  blocks.length = 1;
  bytes = 0;
}
try {
  child = spawn(cli, args, { stdio: ['inherit', 'pipe', 'inherit'] });
  // error 可能早于读取结束。始终等到 close 回收子进程，不让退出等待提前拒绝。
  child.on('error', fail);
  closed = new Promise(resolve => child.once('close', (code, signal) => resolve([code, signal])));
  process.stdout.on('error', fail);
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(signal, () => {
    try { child.kill(signal); } catch (error) { fail(error); }
  });
  for await (const input of child.stdout) {
    for (let start = 0; start < input.length;) {
      const lf = input.indexOf(10, start);
      const end = lf < 0 ? input.length : lf;
      if (bytes + end - start > hard + 1) throw new Error('PI_RPC_MESSAGE_TOO_LARGE');
      while (start < end) {
        const index = Math.floor(bytes / size);
        const block = blocks[index] ??= Buffer.alloc(Math.min(size, hard + 1 - index * size));
        const count = input.copy(block, bytes % size, start, end);
        bytes += count;
        start += count;
      }
      if (lf < 0) break;
      await flush();
      start++;
    }
  }
  if (bytes) throw new Error('PI_RPC_TRUNCATED_FRAME');
} catch (error) {
  fail(error);
}
const [code, signal] = closed ? await closed : [];
const signum = constants.signals[signal];
if (Number.isInteger(code) && code >= 0 && code <= 255) process.exitCode = code;
else if (Number.isInteger(signum) && !failure) process.exitCode = 128 + signum;
else fail();
if (failure) {
  process.exitCode ||= 1;
  // Pi 可能没有为最后一条诊断换行，发送端标记必须独占一行。
  process.stderr.write('\n${SENDER_ERROR_PREFIX}' + failure + '\n');
}
`;
}

export const PI_RPC_CHUNK_TYPE = "chunk";

export interface PiRpcChunkFrame {
  type: typeof PI_RPC_CHUNK_TYPE;
  id: string;
  /** 1-based, inclusive. */
  seq: number;
  total: number;
  /** base64 of this slice. */
  data: string;
}

const isSafePositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function isPiRpcChunkFrame(record: Record<string, unknown>): boolean {
  return record.type === PI_RPC_CHUNK_TYPE;
}

interface PendingGroup {
  total: number;
  parts: Map<number, Buffer>;
  bytes: number;
  startedAt: number;
  /** Real deadline: fires without waiting for the next frame on the stream. */
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Reassemble chunk frames. Not thread-safe by design: it is driven from the
 * single RPC read loop, so ordering is the loop's ordering.
 */
export class PiRpcChunkAssembler {
  private readonly groups = new Map<string, PendingGroup>();

  constructor(
    private readonly options: {
      hardMaxBytes?: number;
      chunkBytes?: number;
      timeoutMs?: number;
      maxPending?: number;
      maxParts?: number;
      now?: () => number;
      /**
       * Called when a group passes its deadline while the stream is silent.
       * The runner wires this to its process-termination path so an incomplete
       * record fails the attempt instead of holding memory indefinitely.
       */
      onExpire?: (id: string) => void;
      /**
       * Arm real deadline timers. Defaults to on, except when a custom `now` is
       * injected: that means the caller drives the clock and calls `sweep()`.
       */
      armTimers?: boolean;
    } = {},
  ) {}

  private get hardMaxBytes() { return this.options.hardMaxBytes ?? PI_RPC_CHUNK_HARD_MAX_BYTES; }
  private get timeoutMs() { return this.options.timeoutMs ?? PI_RPC_CHUNK_TIMEOUT_MS; }
  private get maxPending() { return this.options.maxPending ?? PI_RPC_CHUNK_MAX_PENDING; }
  private get maxParts() { return this.options.maxParts ?? PI_RPC_CHUNK_MAX_PARTS; }
  private now() { return (this.options.now ?? Date.now)(); }
  private get armTimers() { return this.options.armTimers ?? !this.options.now; }

  /** Bytes currently held for incomplete groups. */
  get pendingBytes(): number {
    let total = 0;
    for (const group of this.groups.values()) total += group.bytes;
    return total;
  }

  get pendingGroups(): number {
    return this.groups.size;
  }

  /** Remove a group and cancel its deadline timer. */
  private drop(id: string): void {
    const group = this.groups.get(id);
    if (!group) return;
    if (group.timer) clearTimeout(group.timer);
    this.groups.delete(id);
  }

  /** A group passed its deadline while nothing else arrived on the stream. */
  private expire(id: string): void {
    if (!this.groups.has(id)) return;
    this.drop(id);
    this.options.onExpire?.(id);
  }

  /** Clear every timer; called when the attempt ends. */
  dispose(): void {
    for (const id of [...this.groups.keys()]) this.drop(id);
  }

  /**
   * 收齐后交回原字节，由同一 Pi 解析器校验 UTF-8、事件类型和重复尾帧。
   */
  accept(frame: PiRpcChunkFrame | Record<string, unknown>): Buffer | undefined {
    this.sweep();
    const id = frame.id;
    if (typeof id !== "string" || !id || id.length > 128) throw new Error("PI_RPC_CHUNK_ID_INVALID");
    if (!isSafePositiveInt(frame.seq) || !isSafePositiveInt(frame.total)) throw new Error("PI_RPC_CHUNK_INDEX_INVALID");
    if (frame.total > this.maxParts) throw new Error("PI_RPC_CHUNK_TOO_MANY_PARTS");
    if (frame.seq > frame.total) throw new Error("PI_RPC_CHUNK_INDEX_INVALID");
    if (typeof frame.data !== "string" || !frame.data || frame.data.length % 4) throw new Error("PI_RPC_CHUNK_DATA_INVALID");
    const maxSlice = this.options.chunkBytes ?? PI_RPC_CHUNK_BYTES_DEFAULT;
    if (frame.data.length > Math.ceil(maxSlice / 3) * 4) throw new Error("PI_RPC_CHUNK_SIZE_INVALID");
    const slice = Buffer.from(frame.data, "base64");
    if (slice.length > maxSlice) throw new Error("PI_RPC_CHUNK_SIZE_INVALID");
    if (slice.toString("base64") !== frame.data) throw new Error("PI_RPC_CHUNK_DATA_INVALID");
    let group = this.groups.get(id);
    if (!group) {
      if (this.groups.size >= this.maxPending) throw new Error("PI_RPC_CHUNK_TOO_MANY_PENDING");
      group = { total: frame.total, parts: new Map(), bytes: 0, startedAt: this.now() };
      this.groups.set(id, group);
      // #944 review P2: `sweep()` only runs when another frame arrives, so a
      // half-received group on a silent stream never expired. A real timer makes
      // the deadline independent of the read loop.
      if (this.armTimers) {
        group.timer = setTimeout(() => this.expire(id), this.timeoutMs);
        group.timer.unref?.();
      }
    } else if (group.total !== frame.total) {
      this.drop(id);
      throw new Error("PI_RPC_CHUNK_TOTAL_MISMATCH");
    }

    const existing = group.parts.get(frame.seq);
    if (existing) {
      // Idempotent replay: identical bytes are ignored, conflicting bytes are a
      // corrupt stream rather than a retry.
      if (!existing.equals(slice)) {
        this.drop(id);
        throw new Error("PI_RPC_CHUNK_DUPLICATE_CONFLICT");
      }
      return undefined;
    }

    if (this.pendingBytes + slice.length > this.hardMaxBytes) {
      this.drop(id);
      throw new Error("PI_RPC_MESSAGE_TOO_LARGE");
    }
    group.parts.set(frame.seq, slice);
    group.bytes += slice.length;
    if (group.parts.size < group.total) return undefined;

    this.drop(id);
    const ordered: Buffer[] = [];
    for (let seq = 1; seq <= group.total; seq += 1) {
      const part = group.parts.get(seq);
      if (!part) throw new Error("PI_RPC_CHUNK_INCOMPLETE");
      ordered.push(part);
    }
    return Buffer.concat(ordered, group.bytes);
  }

  /** Drop groups past their deadline. Call from the read loop and before dispatch. */
  sweep(now = this.now()): void {
    const expired: string[] = [];
    for (const [id, group] of this.groups) {
      if (now - group.startedAt >= this.timeoutMs) expired.push(id);
    }
    if (!expired.length) return;
    for (const id of expired) this.drop(id);
    throw new Error("PI_RPC_CHUNK_INCOMPLETE");
  }

  /** True when nothing is buffered; used by tests and by graceful shutdown checks. */
  get idle(): boolean {
    return this.groups.size === 0;
  }
}
