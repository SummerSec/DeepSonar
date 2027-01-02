// #944: chunk framing must round-trip, and every malformed or incomplete group
// must fail closed with a stable PI_RPC_* code instead of dispatching partial data.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parsePiJsonlRecord, PiJsonlFramer } from "./runtime-adapters.js";
import {
  PI_RPC_CHUNK_BYTES_DEFAULT,
  PI_RPC_CHUNK_HARD_MAX_BYTES,
  PI_RPC_CHUNK_MAX_PARTS,
  PI_RPC_CHUNK_MAX_PENDING,
  PI_RPC_CHUNK_TIMEOUT_MS,
  PiRpcChunkAssembler,
  isPiRpcChunkFrame,
  piRpcSenderSource,
  type PiRpcChunkFrame,
} from "./pi-rpc-chunking.js";

const frame = (overrides: Partial<PiRpcChunkFrame> = {}): PiRpcChunkFrame => ({
  type: "chunk", id: "a", seq: 1, total: 1, data: Buffer.from("{}").toString("base64"), ...overrides,
});

function send(input: Buffer, chunkBytes = 65536, code: number | "SIGKILL" = 0,
  fixture: { missing?: boolean; preload?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-sender-"));
  try {
    const file = path.join(dir, "sender.mjs");
    writeFileSync(file, piRpcSenderSource({ rpc_chunking: true, rpc_chunk_bytes: chunkBytes, rpc_max_event_bytes: 1024 * 1024 }));
    const source = code === "SIGKILL" ? 'process.kill(process.pid, "SIGKILL")' : `process.exitCode=${code}; process.stdin.pipe(process.stdout)`;
    const args = ["--unhandled-rejections=strict"];
    if (fixture.preload) {
      const preload = path.join(dir, "fault.mjs");
      writeFileSync(preload, fixture.preload);
      args.push("--import", preload);
    }
    const cli = fixture.missing ? path.join(dir, "missing-private-fixture") : process.execPath;
    return spawnSync(process.execPath, [...args, file, cli, "-e", source],
      { input, maxBuffer: 8 * 1024 * 1024, timeout: 10000 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const limit = 1024 * 1024;
const record = (bytes: number) => {
  const body = { type: "message_end", text: "" };
  return JSON.stringify({ ...body, text: "x".repeat(bytes - JSON.stringify(body).length) });
};

test("发送端按 UTF-8 字节切片，等于上限直通，多一字节分片，保留退出码", () => {
  const exact = record(limit);
  const over = record(limit + 1).replace("xxx", "中");
  const result = send(Buffer.from(`${exact}\r\n${over}\n${exact}\n`), PI_RPC_CHUNK_BYTES_DEFAULT, 7);
  assert.equal(result.status, 7, result.stderr.toString());
  const lines = new PiJsonlFramer(limit).push(result.stdout);
  assert.equal(lines.shift(), exact);
  assert.equal(lines.pop(), exact);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(line => Buffer.byteLength(line) + 1 <= limit));
  const assembler = new PiRpcChunkAssembler();
  const [first, last] = lines.map(line => parsePiJsonlRecord(line, limit));
  assert.equal(assembler.accept(last!), undefined);
  assert.equal(assembler.accept(last!), undefined);
  assert.equal(assembler.accept(first!)?.toString(), over);
  assert.ok(assembler.idle);
});

test("发送端保留 Pi 收到的终止信号，不把信号退出误报成普通拒绝", { skip: process.platform === "win32" }, () => {
  assert.equal(send(Buffer.alloc(0), 65536, "SIGKILL").status, 137);
});

const senderFailure = "\nPI_RPC_SENDER_ERROR:PI_RPC_SENDER_FAILED\n";

test("发送端启动失败只报固定错误，不泄露命令路径或未处理拒绝", () => {
  const result = send(Buffer.alloc(0), 65536, 0, { missing: true });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.toString(), senderFailure);
  assert.equal(result.stdout.length, 0);
});

// 只给本次启动的包装进程注入操作系统难以稳定复现的事件，子进程仍是真实的 Node。
for (const signal of [null, "SIG_UNKNOWN"]) {
  test(`发送端拒绝没有退出码且信号为 ${signal} 的关闭事件`, () => {
    const result = send(Buffer.alloc(0), 65536, 0, { preload: `
      import { ChildProcess } from 'node:child_process';
      const emit = ChildProcess.prototype.emit;
      ChildProcess.prototype.emit = function(event, ...args) {
        return event === 'close' ? emit.call(this, event, null, ${JSON.stringify(signal)}) : emit.call(this, event, ...args);
      };
    ` });
    assert.equal(result.status, 1);
    assert.equal(result.stderr.toString(), senderFailure);
  });
}

test("发送失败与子进程异常并发时只报一次安全错误，非 Error 异常不引发二次异常", () => {
  const result = send(Buffer.from("{}\n"), 65536, 0, { preload: `
    import { ChildProcess } from 'node:child_process';
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function(options) {
      process.stdout.write = () => {
        this.emit('error', new Error('private-child-failure'));
        throw null;
      };
      return spawn.call(this, options);
    };
  ` });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.toString(), senderFailure);
  assert.equal(result.stdout.length, 0);
});

test("发送端等待最后一次写入，异步失败不得被子进程的正常退出覆盖", () => {
  const result = send(Buffer.from("{}\n"), 65536, 0, { preload: `
    process.stdout.write = (frame, callback) => {
      setTimeout(() => {
        const error = new Error('PI_RPC_PRIVATE_FIXTURE');
        callback?.(error);
        process.stdout.emit('error', error);
      }, 100);
      return true;
    };
  ` });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.toString(), senderFailure);
});

test("发送端完整帧正常退出，截断时仍保留子进程非零退出码", () => {
  const ok = send(Buffer.from("{}\n"));
  assert.equal(ok.status, 0);
  assert.equal(ok.stderr.length, 0);
  assert.equal(ok.stdout.toString(), "{}\n");
  const truncated = send(Buffer.from("{"), 65536, 23);
  assert.equal(truncated.status, 23);
  assert.equal(truncated.stderr.toString(), "\nPI_RPC_SENDER_ERROR:PI_RPC_TRUNCATED_FRAME\n");
});

test("发送端拒绝缺少 LF 的尾帧", () => {
  const result = send(Buffer.from('{"type":"agent_end"}'));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr.toString(), /PI_RPC_TRUNCATED_FRAME/);
  assert.equal(result.stdout.length, 0);
});

test("a chunk frame is recognised without being treated as an event", () => {
  assert.equal(isPiRpcChunkFrame({ type: "chunk" }), true);
  assert.equal(isPiRpcChunkFrame({ type: "message_end" }), false);
});

test("恰好整片与多出一字节的序号、总数和重组字节都一致", () => {
  const exact = record(limit + 65536);
  const over = record(limit + 65537);
  const result = send(Buffer.from(`${exact}\n${over}\n`));
  assert.equal(result.status, 0, result.stderr.toString());
  const assembler = new PiRpcChunkAssembler({ chunkBytes: 65536 });
  const output: string[] = [];
  for (const line of new PiJsonlFramer(limit).push(result.stdout)) {
    const part = parsePiJsonlRecord(line);
    assert.equal(part.total, output.length ? 18 : 17);
    const payload = assembler.accept(part);
    if (payload) output.push(payload.toString());
  }
  assert.deepEqual(output, [exact, over]);
});

test("an identical replayed slice is ignored, a conflicting one fails", () => {
  const assembler = new PiRpcChunkAssembler();
  const first = frame({ total: 2 });
  assembler.accept(first);
  assert.equal(assembler.accept(first), undefined, "replay is idempotent");
  assert.throws(
    () => assembler.accept({ ...first, data: Buffer.from("different").toString("base64") }),
    /PI_RPC_CHUNK_DUPLICATE_CONFLICT/,
  );
  assert.equal(assembler.idle, true, "a conflicting group is dropped");
});

test("malformed frames fail closed", () => {
  const cases: Array<[Partial<PiRpcChunkFrame>, RegExp]> = [
    [{ id: "" }, /PI_RPC_CHUNK_ID_INVALID/],
    [{ seq: 0 }, /PI_RPC_CHUNK_INDEX_INVALID/],
    [{ total: 0 }, /PI_RPC_CHUNK_INDEX_INVALID/],
    [{ seq: 5, total: 2 }, /PI_RPC_CHUNK_INDEX_INVALID/],
    [{ total: PI_RPC_CHUNK_MAX_PARTS + 1 }, /PI_RPC_CHUNK_TOO_MANY_PARTS/],
    [{ data: "not base64!" }, /PI_RPC_CHUNK_DATA_INVALID/],
    [{ data: "" }, /PI_RPC_CHUNK_DATA_INVALID/],
    [{ data: "Zh==" }, /PI_RPC_CHUNK_DATA_INVALID/],
    [{ data: "AA=A" }, /PI_RPC_CHUNK_DATA_INVALID/],
  ];
  for (const [overrides, expected] of cases) {
    const assembler = new PiRpcChunkAssembler();
    assert.throws(() => assembler.accept(frame(overrides)), expected, JSON.stringify(overrides));
  }
});

test("an inconsistent total drops the group instead of mixing slices", () => {
  const assembler = new PiRpcChunkAssembler();
  assembler.accept(frame({ id: "t", seq: 1, total: 2 }));
  assert.throws(() => assembler.accept(frame({ id: "t", seq: 2, total: 3 })), /PI_RPC_CHUNK_TOTAL_MISMATCH/);
  assert.equal(assembler.idle, true);
});

test("an incomplete group is discarded after the deadline", () => {
  let now = 0;
  const assembler = new PiRpcChunkAssembler({ timeoutMs: 30, now: () => now });
  assembler.accept(frame({ id: "late", seq: 1, total: 2 }));
  now = 29;
  assert.doesNotThrow(() => assembler.sweep());
  assert.equal(assembler.idle, false, "still inside the deadline");
  now = 30;
  assert.throws(() => assembler.sweep(), /PI_RPC_CHUNK_INCOMPLETE/);
  assert.equal(assembler.idle, true, "the expired group no longer holds memory");
});

test("a late slice after expiry is treated as a new group", () => {
  let now = 0;
  const assembler = new PiRpcChunkAssembler({ timeoutMs: 10, now: () => now });
  assembler.accept(frame({ id: "r", seq: 1, total: 2 }));
  now = 11;
  assert.throws(() => assembler.accept(frame({ id: "r", seq: 2, total: 2 })), /PI_RPC_CHUNK_INCOMPLETE/);
  assert.equal(assembler.idle, true);
});

test("pending groups and reassembled bytes are bounded", () => {
  const assembler = new PiRpcChunkAssembler({ maxPending: 2, hardMaxBytes: 8 });
  assembler.accept(frame({ id: "p1", seq: 1, total: 2, data: Buffer.from("ab").toString("base64") }));
  assembler.accept(frame({ id: "p2", seq: 1, total: 2, data: Buffer.from("cd").toString("base64") }));
  assert.throws(
    () => assembler.accept(frame({ id: "p3", seq: 1, total: 2, data: Buffer.from("ef").toString("base64") })),
    /PI_RPC_CHUNK_TOO_MANY_PENDING/,
  );

  const bytesBound = new PiRpcChunkAssembler({ hardMaxBytes: 4 });
  bytesBound.accept(frame({ id: "b", seq: 1, total: 2, data: Buffer.from("abcd").toString("base64") }));
  assert.throws(
    () => bytesBound.accept(frame({ id: "b", seq: 2, total: 2, data: Buffer.from("efgh").toString("base64") })),
    /PI_RPC_MESSAGE_TOO_LARGE/,
  );
});

test("跨组总量和冻结片长分别限流", () => {
  const assembler = new PiRpcChunkAssembler({ hardMaxBytes: 3, chunkBytes: 2 });
  assembler.accept(frame({ total: 2 }));
  assert.throws(() => assembler.accept(frame({ id: "b", total: 2 })), /PI_RPC_MESSAGE_TOO_LARGE/);
  assert.throws(() => assembler.accept(frame({ data: "YWJj" })), /PI_RPC_CHUNK_SIZE_INVALID/);
  assembler.dispose();
});

test("重组后拒绝非对象、损坏的 JSON、嵌套分片、未知事件、非法编码和多行", () => {
  const parse = (bytes: Buffer) => {
    const payload = new PiRpcChunkAssembler().accept(frame({ data: bytes.toString("base64") }));
    assert.ok(payload);
    return parsePiJsonlRecord(new PiJsonlFramer().reassembled(payload).line, PI_RPC_CHUNK_HARD_MAX_BYTES, true);
  };
  assert.throws(() => parse(Buffer.from("[1,2]")), /PI_RPC_CHUNK_RECORD_NOT_OBJECT/);
  assert.throws(() => parse(Buffer.from("{not json")), /PI_RPC_CHUNK_INVALID_JSON/);
  assert.throws(() => parse(Buffer.from('{"type":"chunk"}')), /PI_RPC_UNEXPECTED_EVENT/);
  assert.throws(() => parse(Buffer.from('{"type":"other"}')), /PI_RPC_UNEXPECTED_EVENT/);
  assert.throws(() => parse(Buffer.from([255])), /PI_RPC_INVALID_UTF8/);
  assert.throws(() => parse(Buffer.from('{}\n{}')), /PI_RPC_CHUNK_INVALID_JSON/);
});

test("defaults stay within the documented bounds", () => {
  assert.equal(PI_RPC_CHUNK_BYTES_DEFAULT, 4 * 1024 * 1024);
  assert.equal(PI_RPC_CHUNK_HARD_MAX_BYTES, 256 * 1024 * 1024);
  assert.equal(PI_RPC_CHUNK_TIMEOUT_MS, 30_000);
  assert.equal(PI_RPC_CHUNK_MAX_PENDING, 8);
  assert.ok(PI_RPC_CHUNK_BYTES_DEFAULT < 8 * 1024 * 1024, "chunks must fit the default per-event bound");
});

test("the deadline fires on a silent stream without another frame", async () => {
  const expired: string[] = [];
  // Real clock on purpose: the point is that no further frame is needed.
  const assembler = new PiRpcChunkAssembler({ timeoutMs: 20, onExpire: (id) => expired.push(id) });
  try {
    assembler.accept(frame({ id: "silent", seq: 1, total: 2 }));
    assert.equal(assembler.idle, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(expired, ["silent"], "the group expires while the stream stays open and quiet");
    assert.equal(assembler.idle, true, "the buffered bytes are released");
  } finally {
    assembler.dispose();
  }
});

test("completing a group cancels its deadline", async () => {
  const expired: string[] = [];
  const assembler = new PiRpcChunkAssembler({ timeoutMs: 20, onExpire: (id) => expired.push(id) });
  try {
    assembler.accept(frame({ total: 2 }));
    assert.equal(assembler.accept(frame({ seq: 2, total: 2 }))?.toString(), "{}{}");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(expired, [], "a completed group must not report an expiry");
  } finally {
    assembler.dispose();
  }
});
