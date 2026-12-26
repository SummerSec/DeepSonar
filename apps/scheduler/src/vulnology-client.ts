/**
 * DeepSonar-Vulnology 常驻 JSONL 客户端。
 * 复用单个 `deepsonar-vulnology serve` 子进程（一次加载 `.olean`），
 * 串行化请求并提供超时保护与异常退出后的自动拉起。
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

export type VulnologySourceBinding =
  | {
      kind?: "workspace";
      path: string;
      sha256: string;
      start_byte?: number;
      end_byte?: number;
    }
  | {
      kind: "cas_blob";
      blob_uri: string;
      sha256: string;
      start_byte?: number;
      end_byte?: number;
      slice_sha256?: string;
    };

export type VulnologyRequest = {
  rule?: string;
  cwe?: string;
  expect?: "vulnerable" | "safe";
  sources?: readonly VulnologySourceBinding[];
  evidence: Record<string, unknown>;
};

export type VulnologyVerifiedSource = {
  kind?: "workspace" | "cas_blob";
  path: string;
  sha256: string;
  start_byte: number;
  end_byte: number;
  byte_count: number;
  slice_sha256?: string;
};

export type VulnologyResponse = {
  verdict: "proved" | "safe" | "rejected";
  rule: string;
  reportable?: boolean;
  claim_state?: string;
  lifted_parents: string[];
  failed_gates: string[];
  axioms: string[];
  verified_sources: VulnologyVerifiedSource[];
  elapsed_ms: number;
  error?: string;
};

export type VulnologyClientOptions = {
  bin?: string;
  baseDir?: string;
  blobDir?: string;
  oleanDir?: string;
  timeoutMs?: number;
  /** 允许排队等待发送的最大请求数（含正在执行的一条）；超限立即背压拒绝，由调用方降级为 unavailable。 */
  maxPending?: number;
};

/**
 * 解析 deepsonar-vulnology 可执行文件与 `.olean` 目录。
 * 优先使用显式配置；留空时按容器标准路径与常见同级仓库路径自动探测，最终回退至 PATH。
 */
export function resolveVulnologyBinary(
  explicitBin = "",
  explicitOleanDir = "",
  cwd = process.cwd(),
): { bin: string; oleanDir: string } {
  const trimmedBin = explicitBin.trim();
  const trimmedOlean = explicitOleanDir.trim();
  if (trimmedBin) {
    return { bin: trimmedBin, oleanDir: trimmedOlean };
  }
  const repoCandidates = [
    path.resolve(cwd, "../DeepSonar-Vulnology"),
    path.resolve(cwd, "../DeepSonarVulnology"),
    path.resolve(cwd, "../../../DeepSonar-Vulnology"),
    path.resolve(cwd, "../../../DeepSonarVulnology"),
  ];
  const binCandidates: Array<{ bin: string; oleanDir: string }> = [
    { bin: "/usr/local/bin/deepsonar-vulnology", oleanDir: "/usr/local/lib/lean" },
    ...repoCandidates.map((dir) => ({
      bin: path.join(dir, ".lake/build/bin/deepsonar-vulnology"),
      oleanDir: path.join(dir, ".lake/build/lib/lean"),
    })),
  ];
  for (const cand of binCandidates) {
    if (existsSync(cand.bin)) {
      return {
        bin: cand.bin,
        oleanDir: trimmedOlean || (existsSync(cand.oleanDir) ? cand.oleanDir : ""),
      };
    }
  }
  return { bin: "deepsonar-vulnology", oleanDir: trimmedOlean };
}

type PendingCall = {
  resolve: (value: VulnologyResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class VulnologyServeClient {
  private readonly bin: string;
  private readonly baseDir: string;
  private readonly blobDir: string;
  private readonly oleanDir: string;
  private readonly timeoutMs: number;
  private readonly maxPending: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private inFlight: PendingCall | null = null;
  private pendingCount = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(opts: VulnologyClientOptions) {
    const resolved = resolveVulnologyBinary(opts.bin ?? "", opts.oleanDir ?? "");
    this.bin = resolved.bin;
    this.baseDir = (opts.baseDir ?? "").trim();
    this.blobDir = (opts.blobDir ?? "").trim();
    this.oleanDir = resolved.oleanDir;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.maxPending = Math.max(1, Math.trunc(opts.maxPending ?? 16));
  }

  get pending(): number {
    return this.pendingCount;
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.disposed) {
      throw new Error("VulnologyServeClient 已销毁");
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    if (!this.bin) {
      throw new Error("未配置 DEEPSONAR_VULNOLOGY_BIN");
    }
    const args = ["serve"];
    if (this.baseDir) args.push("--base-dir", this.baseDir);
    if (this.blobDir) args.push("--blob-dir", this.blobDir);
    if (this.oleanDir) args.push("--olean-dir", this.oleanDir);

    const elanBin = path.join(os.homedir(), ".elan", "bin");
    const currentPath = process.env.PATH ?? "";
    const childPath = currentPath.split(path.delimiter).includes(elanBin)
      ? currentPath
      : currentPath
        ? `${currentPath}${path.delimiter}${elanBin}`
        : elanBin;
    const proc = spawn(this.bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: childPath },
    });
    let stderrTail = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2048);
    });
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const active = this.inFlight;
      if (!active) return;
      this.inFlight = null;
      clearTimeout(active.timer);
      try {
        const parsed = JSON.parse(trimmed) as VulnologyResponse;
        active.resolve(parsed);
      } catch (err) {
        active.reject(
          new Error(`deepsonar-vulnology 返回非 JSON 响应: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    });

    const failActive = (msg: string) => {
      const active = this.inFlight;
      if (active) {
        this.inFlight = null;
        clearTimeout(active.timer);
        active.reject(new Error(msg));
      }
      if (this.child === proc) {
        this.child = null;
        this.rl?.close();
        this.rl = null;
      }
    };

    proc.on("error", (err) => failActive(`启动 deepsonar-vulnology 失败: ${err.message}`));
    proc.on("exit", (code, signal) => {
      const detail = stderrTail.trim();
      failActive(
        `deepsonar-vulnology 进程意外退出 (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`,
      );
    });

    this.child = proc;
    this.rl = rl;
    return proc;
  }

  /** 向常驻 Lean 4 内核发送单条 JSONL 请求并等待结果；强制有界队列背压与排队+执行总硬超时。 */
  verify(request: VulnologyRequest, timeoutMs = this.timeoutMs): Promise<VulnologyResponse> {
    if (this.disposed) {
      return Promise.reject(new Error("VulnologyServeClient 已销毁"));
    }
    if (this.pendingCount >= this.maxPending) {
      return Promise.reject(
        new Error(`deepsonar-vulnology 并发队列已满 (${this.pendingCount}/${this.maxPending})，触发背压降级`),
      );
    }
    const deadlineAt = Date.now() + Math.max(1, timeoutMs);
    this.pendingCount += 1;
    const run = this.tail
      .then(() => {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`deepsonar-vulnology 排队等待超时 (${timeoutMs} ms)`);
        }
        return this.sendOnce(request, remainingMs);
      })
      .finally(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
    this.tail = run.catch(() => { /* best-effort: keep serialized request queue advancing; caller observes run rejection */ });
    return run;
  }

  private sendOnce(request: VulnologyRequest, timeoutMs: number): Promise<VulnologyResponse> {
    return new Promise<VulnologyResponse>((resolve, reject) => {
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = this.ensureProcess();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const timer = setTimeout(() => {
        if (this.inFlight) {
          this.inFlight = null;
          this.killProcess();
          reject(new Error(`deepsonar-vulnology 核验超时 (${timeoutMs} ms)`));
        }
      }, timeoutMs);
      this.inFlight = { resolve, reject, timer };
      try {
        proc.stdin.write(`${JSON.stringify(request)}\n`);
      } catch (err) {
        this.inFlight = null;
        clearTimeout(timer);
        this.killProcess();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private killProcess(): void {
    this.rl?.close();
    this.rl = null;
    if (this.child) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // 忽略已退出进程错误
      }
      this.child = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    const active = this.inFlight;
    if (active) {
      this.inFlight = null;
      clearTimeout(active.timer);
      active.reject(new Error("VulnologyServeClient 已关闭"));
    }
    this.killProcess();
  }
}
