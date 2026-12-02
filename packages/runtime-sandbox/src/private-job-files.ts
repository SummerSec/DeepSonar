import { randomUUID } from "node:crypto";
import { shellQuote, type RuntimeHost } from "./runtime-host.js";

const PRIVATE_FILE_NAMES = new Set(["control-token", "gateway-token", "om-token", "pi-auth.json"]);

/** Descriptor-relative writes. Secrets arrive through live stdin, never SDK uploads. */
export const PRIVATE_JOB_FILES_SCRIPT = String.raw`
import json, os, re, stat, sys

def reject():
    raise ValueError("PRIVATE_JOB_FILES_REJECTED")

def directory_info(fd, private=False):
    info = os.fstat(fd)
    if not stat.S_ISDIR(info.st_mode): reject()
    if private and (info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700): reject()
    return info

def file_info(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1: reject()
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600: reject()
    return info

def same_entry(parent, name, fd):
    entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
    owned = os.fstat(fd)
    return (entry.st_dev, entry.st_ino) == (owned.st_dev, owned.st_ino)

def rollback_files(parent, entries):
    # Only names created by this invocation, relative to its still-open directory.
    # A replaced name is never followed, truncated or unlinked.
    for name, fd in reversed(entries):
        try:
            os.ftruncate(fd, 0)
            os.fsync(fd)
            if same_entry(parent, name, fd): os.unlink(name, dir_fd=parent)
        except OSError: pass

def main():
    root, operation, identity = sys.argv[1:]
    if not re.fullmatch(r"[a-f0-9-]{36}", identity): reject()
    if operation not in ("create", "check", "cleanup", "pi-auth"): reject()
    if not root.startswith("/") or root == "/" or any(p in ("", ".", "..") for p in root.split("/")[1:]): reject()
    payload = sys.stdin.buffer.readline(4 * 1024 * 1024 + 1)
    if not payload.endswith(b"\n") or len(payload) > 4 * 1024 * 1024: reject()
    files = json.loads(payload)
    names = {"control-token", "gateway-token", "om-token", "pi-auth.json"}
    if not isinstance(files, dict) or not files or not set(files).issubset(names): reject()
    if any(not isinstance(value, str) or "\x00" in value for value in files.values()): reject()
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    current = os.open("/", flags)
    try:
        for part in root.split("/")[1:]:
            child = os.open(part, flags, dir_fd=current)
            os.close(current)
            current = child
            directory_info(current)
        parent = os.fstat(current)
        if parent.st_uid != os.geteuid() or stat.S_IMODE(parent.st_mode) & 0o022: reject()
        name = ".deepsonar-credentials-" + identity
        if operation == "create":
            os.mkdir(name, 0o700, dir_fd=current)
        private = os.open(name, flags, dir_fd=current)
        created = []
        try:
            directory_info(private, True)
            if operation == "create":
                for filename, value in files.items():
                    fd = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=private)
                    created.append((filename, fd))
                    file_info(fd)
                    data = value.encode("utf-8")
                    while data:
                        written = os.write(fd, data)
                        if written <= 0: reject()
                        data = data[written:]
                    os.fsync(fd)
                    file_info(fd)
                os.fsync(private)
            if operation == "pi-auth":
                source = os.open("pi-auth.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=private)
                try:
                    info = file_info(source)
                    if info.st_size > 4 * 1024 * 1024: reject()
                    data = os.read(source, info.st_size + 1)
                    if len(data) != info.st_size: reject()
                finally:
                    os.close(source)
                target = os.dup(current)
                try:
                    for part in (".deepsonar-home", ".pi", "agent"):
                        try: os.mkdir(part, 0o700, dir_fd=target)
                        except FileExistsError: pass
                        child = os.open(part, flags, dir_fd=target)
                        os.close(target)
                        target = child
                        entry = directory_info(target)
                        if entry.st_uid != os.geteuid() or stat.S_IMODE(entry.st_mode) & 0o022: reject()
                    fd = os.open("auth.json", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=target)
                    try:
                        file_info(fd)
                        while data:
                            written = os.write(fd, data)
                            if written <= 0: reject()
                            data = data[written:]
                        os.fsync(fd)
                        file_info(fd)
                    except Exception:
                        rollback_files(target, [("auth.json", fd)])
                        raise
                    finally:
                        os.close(fd)
                finally:
                    os.close(target)
            # Validate every entry before cleanup, including inode identity.
            if set(os.listdir(private)) != set(files): reject()
            for filename in files:
                fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=private)
                try:
                    info = file_info(fd)
                    entry = os.stat(filename, dir_fd=private, follow_symlinks=False)
                    if (info.st_dev, info.st_ino) != (entry.st_dev, entry.st_ino): reject()
                finally:
                    os.close(fd)
            directory_info(private, True)
            entry = os.stat(name, dir_fd=current, follow_symlinks=False)
            info = os.fstat(private)
            if (entry.st_dev, entry.st_ino) != (info.st_dev, info.st_ino): reject()
            if operation == "cleanup":
                for filename in files:
                    os.unlink(filename, dir_fd=private)
                os.rmdir(name, dir_fd=current)
            print("ok", flush=True)
        except Exception:
            if operation == "create":
                rollback_files(private, created)
                try:
                    if same_entry(current, name, private): os.rmdir(name, dir_fd=current)
                except OSError: pass
            raise
        finally:
            for _, fd in created: os.close(fd)
            os.close(private)
    finally:
        os.close(current)

try:
    os.umask(0o077)
    main()
except Exception:
    # 只打印常量码：异常文本可能带上文件内容或凭据，不得进入日志/事件（#1311 评审）。
    print("PRIVATE_JOB_FILES_REJECTED", file=sys.stderr)
    sys.exit(1)
`;

export interface PrivateJobFiles {
  directory: string;
  paths: Record<string, string>;
  check(): Promise<void>;
  cleanup(): Promise<void>;
  installPiAuth(): Promise<void>;
}

export function privateCredentialEnvironment(
  environment: Record<string, string>,
  files: Pick<PrivateJobFiles, "paths">,
): Record<string, string> {
  const result = { ...environment };
  for (const key of ["DEEPSONAR_API_TOKEN", "DEEPSONAR_GATEWAY_TOKEN", "DEEPSONAR_OM_GATEWAY_TOKEN",
    "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY",
    "OTEL_EXPORTER_OTLP_HEADERS"]) delete result[key];
  for (const [filename, key] of [["control-token", "DEEPSONAR_CONTROL_TOKEN_FILE"],
    ["gateway-token", "DEEPSONAR_GATEWAY_TOKEN_FILE"], ["om-token", "DEEPSONAR_OM_GATEWAY_TOKEN_FILE"]] as const) {
    const file = files.paths[filename];
    if (file) result[key] = file;
  }
  return result;
}

/**
 * 私有文件协议的稳定错误码；后缀只放代码定义的 reason / operation 与数字或布尔量
 * （退出码、长度、是否收到 stderr），绝不写原始 stderr、异常文本或文件名（#1311 评审）：
 * 按完整文件值替换挡不住片段化或结构化凭据，截断也不是脱敏。
 */
function privateFilesRejected(
  reason: "exit_nonzero" | "stdout_too_long" | "protocol_unexpected" | "transport_unreachable" | "timeout" | "invalid_names",
  operation: "create" | "check" | "cleanup" | "pi-auth",
  detail?: { exit?: number | null; length?: number; exited?: boolean; stderr_present?: boolean; timeout_ms?: number; count?: number },
): Error {
  const parts = Object.entries(detail ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${String(value)}`);
  const error = new Error(`PRIVATE_JOB_FILES_REJECTED reason=${reason} operation=${operation}`
    + (parts.length ? ` detail=${parts.join(",")}` : ""));
  rejectedByProtocol.add(error);
  return error;
}

/**
 * 结构化标记：只有本模块自己产出的错误才按分支归因上抛。
 * 用消息前缀判断会把「别人恰好以同样文字开头」的异常当成自己的，评审 r3 要求改成标记。
 */
const rejectedByProtocol = new WeakSet<Error>();

/** 协议截止时间默认 15s；环境变量只能**收紧**到 100ms..15s，不能放宽（#1311 评审 r4）。 */
export function privateFilesDeadlineMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.DEEPSONAR_PRIVATE_FILES_TIMEOUT_MS);
  return Number.isSafeInteger(raw) && raw >= 100 && raw < 15_000 ? raw : 15_000;
}

async function runPrivateFileProtocol(
  host: RuntimeHost,
  operation: "create" | "check" | "cleanup" | "pi-auth",
  identity: string,
  files: Record<string, string>,
): Promise<void> {
  const command = `python3 -c ${shellQuote(PRIVATE_JOB_FILES_SCRIPT)} /workspace ${operation} ${identity}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 只记「有没有收到 stderr」，不保留任何文本（#1311 评审）。
  let stderrSeen = false;
  let process: Awaited<ReturnType<RuntimeHost["runAsync"]>> | undefined;
  // #1311 评审 r2：Promise.race 不会取消后台工作。超时（或已失败）之后迟到的句柄
  // 不得再写入，清理只做一次，避免重复 kill 或超时后仍落盘。
  let settled = false;
  const killOnce = async (): Promise<void> => {
    const late = process;
    process = undefined;
    // 覆盖同步抛错（同步 throw 不会被 .catch 接到）与异步拒绝：清理失败既不覆盖主错误，
    // 也不把宿主原始信息带出来；发起清理一次不等于清理成功。
    try { await late?.kill(); } catch { /* 忽略：清理失败不影响主错误归因 */ }
  };
  // #1311：截止时间必须覆盖整个操作。此前从 runAsync 返回后才开始计时，
  // 宿主启动慢、或启动阶段卡住时永远等不到 15 秒边界。
  const deadlineMs = privateFilesDeadlineMs();
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(privateFilesRejected("timeout", operation, { timeout_ms: deadlineMs })), deadlineMs);
  });
  const run = async (): Promise<void> => {
    // 宿主启动也在 try 内：启动失败同样是可归因的协议异常，不能裸抛原始消息。
    process = await host.runAsync(command, { pty: false, diagnosticSecrets: Object.values(files) });
    if (settled) { await killOnce(); return; }
    const completion = (async () => {
      let output = "";
      let exited = false;
      const consume = (async () => {
        for await (const chunk of process) {
          if (chunk.type === "exit") {
            exited = true;
            if (chunk.exitCode !== 0) {
              throw privateFilesRejected("exit_nonzero", operation,
                { exit: chunk.exitCode, stderr_present: stderrSeen });
            }
          } else if (chunk.type === "stdout") {
            output += chunk.chunk;
            if (output.length > 128) {
              throw privateFilesRejected("stdout_too_long", operation, { length: output.length });
            }
          } else if (chunk.type === "stderr") {
            stderrSeen = true;
          }
        }
        // #1394：没有 exit 帧 = 宿主没跑完（冷启动握手超时/流提前结束），属传输类；
        // 有 exit 帧但输出不符才是真正的协议不符。两者归因必须分开。
        if (!exited) {
          throw privateFilesRejected("transport_unreachable", operation,
            { exited: false, stderr_present: stderrSeen });
        }
        if (output !== "ok\n") {
          throw privateFilesRejected("protocol_unexpected", operation,
            { exited: true, stderr_present: stderrSeen });
        }
      })();
      await Promise.all([consume, process.write(`${JSON.stringify(files)}\n`)]);
    })();
    await completion;
  };
  try {
    await Promise.race([run(), deadline]);
  } catch (error) {
    settled = true;
    // 失败要尽快返回：清理不阻塞错误上抛（评审 r3 的旧意见）。
    void killOnce();
    // 已带结构化标记的直接上抛（保留分支归因），其余一律兜底为协议异常。
    if (error instanceof Error && rejectedByProtocol.has(error)) throw error;
    // 宿主启动失败、写入失败、读写流中断都在这里：同属传输类，不再冒充协议不符。
    throw privateFilesRejected("transport_unreachable", operation,
      { exited: false, stderr_present: stderrSeen });
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
  }
}

/**
 * #1394：沙箱冷启动时 execd 尚未监听会让首次 create 以握手超时结束
 * （宿主侧 websockets 16 还会在错误路径抛 AttributeError，客户端只看到流中断，
 * 于是被归成 protocol_unexpected）。create 阶段尚未落盘任何凭据，重试是安全的，
 * 因此对这两种可安全重试的失败做**有界**重试；其它失败（exit_nonzero、
 * invalid_names、stdout_too_long）立即上抛，不掩盖真实问题。
 */
const CREATE_RETRY_ATTEMPTS = 3;

function isRetryableCreateFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !rejectedByProtocol.has(error)) return false;
  // 消息由本模块构造，只含代码定义的枚举值，不含外部文本。
  // 只重试传输类（#1394：冷启动握手超时/流提前结束/启动失败）。
  // 真正的协议不符（有 exit 帧但内容不符）、timeout 与其它显式失败都不重试，
  // 避免把真实的协议缺陷或预算耗尽掩盖成瞬时抖动。
  return / reason=transport_unreachable operation=create(?: detail=|$)/u.test(error.message);
}

async function createWithBoundedRetry(
  host: RuntimeHost,
  identity: string,
  files: Record<string, string>,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await runPrivateFileProtocol(host, "create", identity, files);
      return;
    } catch (error) {
      if (attempt >= CREATE_RETRY_ATTEMPTS || !isRetryableCreateFailure(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }
}

export async function materializePrivateJobFiles(host: RuntimeHost, files: Record<string, string>): Promise<PrivateJobFiles> {
  const names = Object.keys(files);
  if (!names.length || names.some(name => !PRIVATE_FILE_NAMES.has(name))) {
    // 只报个数：文件名本身可能携带信息，不进错误文本（#1311）。
    throw privateFilesRejected("invalid_names", "create", { count: names.length });
  }
  const identity = randomUUID();
  const directory = `/workspace/.deepsonar-credentials-${identity}`;
  await createWithBoundedRetry(host, identity, files);
  const entries = Object.fromEntries(names.map(name => [name, ""]));
  return {
    directory,
    paths: Object.fromEntries(names.map(name => [name, `${directory}/${name}`])),
    check: () => runPrivateFileProtocol(host, "check", identity, entries),
    cleanup: () => runPrivateFileProtocol(host, "cleanup", identity, entries),
    installPiAuth: () => runPrivateFileProtocol(host, "pi-auth", identity, entries),
  };
}
