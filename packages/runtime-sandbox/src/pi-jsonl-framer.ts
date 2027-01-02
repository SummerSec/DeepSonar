import { createHash, type Hash } from "node:crypto";
import { piOmWorkerStatus } from "./pi-observational-memory.js";

/** #944 的绝对上限也适用于已验证的重复尾帧。 */
export const PI_RPC_HARD_MAX_BYTES = 256 * 1024 * 1024;

export interface PiJsonlFrame { line: string; bytes: number; originalBytes?: number }

const AGENT_END_PREFIX = '{"type":"agent_end","messages":[';
const AGENT_END_SUFFIXES = [false, true].map(willRetry => ({
  suffix: `],"willRetry":${willRetry}}`, line: JSON.stringify({ type: "agent_end", willRetry }),
}));
const MAX_SUFFIX_BYTES = Math.max(...AGENT_END_SUFFIXES.map(({ suffix }) => suffix.length));

/** LF framing with bounded accumulation and incremental UTF-8 decoding. */
export class PiJsonlFramer {
  private parts: string[] = [];
  private partial = "";
  private bytes = 0;
  private trailingCR = false;
  private ended = false;
  private pendingHigh = "";
  private history?: { hash: Hash; bytes: number };
  private overflow?: Hash;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  constructor(readonly limit = 8 * 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > PI_RPC_HARD_MAX_BYTES) throw new Error("PI_RPC_MAX_BYTES_INVALID");
  }

  /** Pi 1.12.0 将本轮 message_end.message 原序重发。仅用已解析、尚未投影的记录计算预期整帧摘要。 */
  observeRecord(record: Record<string, unknown>): void {
    if (record.type === "agent_start") {
      this.history = { hash: createHash("sha256").update(AGENT_END_PREFIX), bytes: AGENT_END_PREFIX.length };
    } else if (record.type === "agent_end" || record.type === "agent_settled") {
      this.history = undefined;
    } else if (record.type === "message_end" && this.history) {
      const message = record.message;
      if (!message || typeof message !== "object" || !("role" in message) || typeof message.role !== "string") {
        this.history = undefined;
        return;
      }
      // AgentSession 单独投递的 OM 降级通知仍由适配器处理，但不属于本轮 newMessages。
      if (piOmWorkerStatus(message) === "degraded") return;
      let json: string;
      try { json = JSON.stringify(message); } catch {
        // 嵌套过深无法重新序列化时，仍按原上限处理，不影响正常帧。
        this.history = undefined;
        return;
      }
      const separator = this.history.bytes === AGENT_END_PREFIX.length ? "" : ",";
      this.history.hash.update(separator).update(json);
      this.history.bytes += separator.length + Buffer.byteLength(json);
      if (this.history.bytes > PI_RPC_HARD_MAX_BYTES) this.history = undefined;
    }
  }

  /** 重组不重新序列化。重复尾帧仍须逐字节匹配原始消息，不能按事件名跳过。 */
  reassembled(payload: Buffer): PiJsonlFrame {
    if (payload.length > PI_RPC_HARD_MAX_BYTES) this.fail("PI_RPC_MESSAGE_TOO_LARGE");
    if (payload.includes(10) || payload.includes(13)) this.fail("PI_RPC_CHUNK_INVALID_JSON");
    const bytes = payload.length;
    if (bytes > this.limit && payload.subarray(0, AGENT_END_PREFIX.length).equals(Buffer.from(AGENT_END_PREFIX))) {
      this.overflow = createHash("sha256").update(payload);
      return this.takeFrame(bytes);
    }
    try {
      return { line: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload), bytes };
    } catch { this.fail("PI_RPC_INVALID_UTF8"); }
  }

  push(chunk: string | Uint8Array): string[] {
    return [...this.frames(chunk)].map((frame) => frame.line);
  }

  /** Lazy consumption provides backpressure: the caller persists a frame before requesting another. */
  *frames(chunk: string | Uint8Array): Generator<PiJsonlFrame> {
    if (this.ended) throw new Error("PI_RPC_FRAMER_ENDED");
    // Decode bounded slices, not the entire incoming SDK chunk. The SDK-owned chunk is outside this buffer.
    for (let offset = 0; offset < chunk.length; offset += 16 * 1024) {
      let text: string;
      try {
        text = typeof chunk === "string" ? chunk.slice(offset, offset + 16 * 1024)
          : this.decoder.decode(chunk.subarray(offset, offset + 16 * 1024), { stream: true });
      } catch { this.fail("PI_RPC_INVALID_UTF8"); }
      text = this.pendingHigh + text!;
      this.pendingHigh = "";
      if (/[\uD800-\uDBFF]$/u.test(text)) {
        this.pendingHigh = text.slice(-1);
        text = text.slice(0, -1);
      }
      if (/[\uD800-\uDFFF]/u.test(text)) this.fail("PI_RPC_INVALID_UTF8");
      let start = 0;
      while (start < text.length) {
        const lf = text.indexOf("\n", start);
        const end = lf < 0 ? text.length : lf;
        const part = text.slice(start, end);
        this.bytes += Buffer.byteLength(part, "utf8");
        if (part) this.trailingCR = part.endsWith("\r");
        // One additional byte is allowed only for CR in CRLF.
        const bytes = this.bytes - Number(this.trailingCR);
        if (bytes > this.limit) this.hashOverflow(part, bytes);
        else {
          this.partial += part;
          if (this.partial.length >= 16 * 1024) { this.parts.push(this.partial); this.partial = ""; }
        }
        if (lf < 0) break;
        const frame = this.takeFrame(bytes);
        this.parts = [];
        this.partial = "";
        this.bytes = 0;
        this.trailingCR = false;
        yield frame;
        start = lf + 1;
      }
    }
  }

  private hashOverflow(part: string, bytes: number): void {
    if (!this.history || bytes > PI_RPC_HARD_MAX_BYTES || bytes > this.history.bytes + MAX_SUFFIX_BYTES) {
      this.fail("PI_RPC_MESSAGE_TOO_LARGE");
    }
    if (!this.overflow) {
      // 前缀只用于提前拒绝。超过单帧上限后释放原文，只保留摘要到 LF。
      if (!(this.parts[0] ?? this.partial + part).startsWith(AGENT_END_PREFIX)) this.fail("PI_RPC_MESSAGE_TOO_LARGE");
      this.overflow = createHash("sha256");
      for (const piece of this.parts) this.overflow.update(piece);
      this.overflow.update(this.partial);
      this.parts = [];
      this.partial = "";
    }
    this.overflow.update(part);
  }

  private takeFrame(bytes: number): PiJsonlFrame {
    if (!bytes) this.fail("PI_RPC_EMPTY_FRAME");
    if (!this.overflow) {
      const line = this.parts.join("") + this.partial;
      return { line: this.trailingCR ? line.slice(0, -1) : line, bytes };
    }
    const history = this.history;
    if (!history) this.fail("PI_RPC_MESSAGE_TOO_LARGE");
    const end = AGENT_END_SUFFIXES.find(({ suffix }) => history.bytes + suffix.length === bytes);
    if (!end || end.line.length > this.limit) this.fail("PI_RPC_MESSAGE_TOO_LARGE");
    const expected = history.hash.update(end.suffix).update(this.trailingCR ? "\r" : "").digest();
    if (!this.overflow.digest().equals(expected)) this.fail("PI_RPC_MESSAGE_TOO_LARGE");
    this.overflow = undefined;
    this.history = undefined;
    return { line: end.line, bytes: end.line.length, originalBytes: bytes };
  }

  finish(): string[] {
    if (this.ended) return [];
    try { this.decoder.decode(); } catch { this.fail("PI_RPC_INVALID_UTF8"); }
    if (this.pendingHigh) this.fail("PI_RPC_INVALID_UTF8");
    if (this.bytes) this.fail(`PI_RPC_TRUNCATED_FRAME: ${this.bytes}`);
    this.ended = true;
    return [];
  }

  private fail(code: string): never {
    this.ended = true;
    this.parts = [];
    this.partial = "";
    this.history = undefined;
    this.overflow = undefined;
    this.pendingHigh = "";
    this.bytes = 0;
    throw new Error(code);
  }
}
