/**
 * 共享资产按需发布与只读对账的 Docker/Podman 单卷隔离 helper 容器执行协议（#1773）。
 *
 * 背景：容器化 Scheduler 通过 Docker/Podman socket 管理命名卷，容器内无宿主机卷目录挂载，
 * 直接 `fs.lstat(inspected.Mountpoint)` 必然 ENOENT 并回落 `VOLUME_LAYOUT_INVALID` / `volume_unaccessible`。
 * 本模块复刻 `prepare()` 的同源隔离边界（单卷挂载、不可变 busybox digest、`--network none --cap-drop ALL --read-only`、
 * `docker cp` 仅写入 `/assets/staging/`），保留 ADR-0033 §7 全部不变量：
 * 1. 源文件在本地先验非符号链接、精确字节长度与 SHA-256；
 * 2. 经 `docker cp` 写入 `/assets/staging/` 后复核布局与内容，再执行短临界区 `verifyBeforePublish`；
 * 3. `published/` 内仅用同文件系统不可覆盖硬链接 `ln` 首次曝光，绝不 `docker cp` 直写 `published/` 或调用 `mv`；
 * 4. `reconcileOnDemand` 仅挂载 `-v <vol>:/assets:ro` 只读核验，绝不自动重放。
 */

import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { warnSwallowedError } from "./safe-error-log.js";
import {
  OnDemandPublishError,
  SHARED_ASSETS_PUBLISHED_SUBDIR,
  SHARED_ASSETS_STAGING_SUBDIR,
  SHARED_ASSETS_VOLUME_META_SCHEMA,
  assertClaimMatchesOrThrow,
  assertDeliveredMatchesOrThrow,
  attemptIntentFileNameFor,
  claimFileNameFor,
  deliveredFileNameFor,
  parseClaimRecord,
  parseDeliveredRecord,
  parseVolumeMetadata,
  stageSourceFileLocallyAndVerify,
  targetKeyHash,
  validateOnDemandFileParams,
  withInProcessTargetQueueKey,
  type DeliveredAttemptRecord,
  type PublishFrozenAssetOnceResult,
  type PublishedClaimRecord,
  type ReconcilePendingPublishResult,
} from "./shared-assets-on-demand-volume.js";
import {
  evaluateReconcileObservedSnapshot,
  type ReconcileObservedSnapshot,
} from "./shared-assets-reconcile-snapshot.js";
import type {
  SharedAssetOnDemandPublishInput,
  SharedAssetOnDemandReconcileInput,
} from "./shared-assets-volume.js";

export type DockerHelperCommand = (...args: string[]) => Promise<string>;

export interface IsolatedHelperRunner {
  executeDocker: DockerHelperCommand;
  executeCopy: DockerHelperCommand;
  helperImage: string;
  createOpHelper: (input: {
    volumeName: string;
    jobId: string;
    generation: string;
    allocationReceipt?: string;
    readOnly: boolean;
  }) => Promise<{ id: string; name: string }>;
  removeOpHelperById: (containerId: string) => Promise<void>;
}

/**
 * 辅助容器兜底存活秒数：覆盖整次按需操作预算（最多 2 次 `docker cp` 拷贝超时 + 多段 `docker exec`
 * 控制命令超时 + 60 秒裕量，下限 300 秒），防止合法慢拷贝在 `DEEPSONAR_ASSET_COPY_TIMEOUT_MS`
 * 预算内完成时辅助容器先一步退出导致交付落入 `unknown`。
 * 正常完成与异常路径均在 `finally` 立即 `docker rm -f`，残留容器由 `removeForJob` 清理。
 */
export function computeOpHelperKeepaliveSeconds(options: {
  copyTimeoutMs: number;
  commandTimeoutMs: number;
  readOnly?: boolean;
}): number {
  const copyStages = options.readOnly ? 0 : 2;
  const execStages = options.readOnly ? 2 : 6;
  const totalMs = copyStages * options.copyTimeoutMs + execStages * options.commandTimeoutMs + 60_000;
  return Math.max(300, Math.ceil(totalMs / 1_000));
}

export function opHelperKeepaliveCommand(options?: {
  copyTimeoutMs?: number;
  commandTimeoutMs?: number;
  readOnly?: boolean;
}): string {
  const seconds = options?.copyTimeoutMs !== undefined && options?.commandTimeoutMs !== undefined
    ? computeOpHelperKeepaliveSeconds({
        copyTimeoutMs: options.copyTimeoutMs,
        commandTimeoutMs: options.commandTimeoutMs,
        readOnly: options.readOnly,
      })
    : 300;
  return `trap 'exit 0' TERM INT; sleep ${seconds}`;
}

export function buildOpHelperName(generation: string): string {
  const genHex = generation.toLowerCase().replaceAll("-", "");
  const suffix = randomBytes(6).toString("hex");
  return `deepsonar-assets-op-g${genHex}-${suffix}`;
}

const DIR_PUBLISHED = "published";
const DIR_STAGING = "staging";
const DIR_HOST_META = "host-meta";
const DIR_CLAIMS = "claims";
const DIR_ATTEMPTS = "attempts";
const DIR_DELIVERED = "delivered";
const FILE_VOLUME_META = "volume-meta.json";
const DIR_FORBIDDEN_STAGING = ".staging";

/** 公共 POSIX sh 片段：校验单卷根下 published/、staging/、host-meta/ 隔离布局，不执行任何写入。 */
const SH_CHECK_LAYOUT = `
set -eu
set -f
is_real_dir() { [ ! -L "$1" ] && [ -d "$1" ]; }
is_real_file() { [ ! -L "$1" ] && [ -f "$1" ]; }
emit_b64_file() {
  if [ -L "$2" ]; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=meta_symlink\\n'; exit 0; fi
  if [ -e "$2" ]; then
    if [ ! -f "$2" ]; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=meta_not_file\\n'; exit 0; fi
    val=$(base64 "$2" | tr -d '\\r\\n')
    printf '%s=%s\\n' "$1" "$val"
  fi
}
emit_provenance() {
  th="$1"
  cf="$2"
  df="$3"
  emit_b64_file CLAIM_B64 "/assets/${DIR_HOST_META}/${DIR_CLAIMS}/$cf"
  emit_b64_file DELIVERED_B64 "/assets/${DIR_HOST_META}/${DIR_DELIVERED}/$df"
  adir="/assets/${DIR_HOST_META}/${DIR_ATTEMPTS}"
  if [ -L "$adir" ]; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=attempts_symlink\\n'; exit 0; fi
  if [ -e "$adir" ]; then
    if [ ! -d "$adir" ]; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=attempts_not_dir\\n'; exit 0; fi
    for f in $(ls -1 "$adir" 2>/dev/null | sort); do
      case "$f" in
        "\${th}--"*.json)
          fp="$adir/$f"
          if [ -L "$fp" ] || [ ! -f "$fp" ]; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=attempt_entry_invalid\\n'; exit 0; fi
          val=$(base64 "$fp" | tr -d '\\r\\n')
          printf 'ATTEMPT_B64=%s\\n' "$val"
          ;;
      esac
    done
  fi
}
if ! is_real_dir /assets; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=root_not_dir\\n'; exit 0; fi
if ! is_real_dir "/assets/${DIR_PUBLISHED}"; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=published_not_dir\\n'; exit 0; fi
if ! is_real_dir "/assets/${DIR_STAGING}"; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=staging_not_dir\\n'; exit 0; fi
pub_dev=$(stat -c '%d' "/assets/${DIR_PUBLISHED}")
pub_ino=$(stat -c '%i' "/assets/${DIR_PUBLISHED}")
stg_dev=$(stat -c '%d' "/assets/${DIR_STAGING}")
stg_ino=$(stat -c '%i' "/assets/${DIR_STAGING}")
if [ "$pub_dev" != "$stg_dev" ] || [ "$pub_ino" = "$stg_ino" ]; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=dev_or_ino_mismatch\\n'; exit 0; fi
if [ -e "/assets/${DIR_PUBLISHED}/${DIR_FORBIDDEN_STAGING}" ] || [ -L "/assets/${DIR_PUBLISHED}/${DIR_FORBIDDEN_STAGING}" ]; then
  printf 'ERR=STAGING_INSIDE_GUEST_MOUNT\\n'; exit 0
fi
if [ -e "/assets/${DIR_HOST_META}" ] || [ -L "/assets/${DIR_HOST_META}" ]; then
  if ! is_real_dir "/assets/${DIR_HOST_META}"; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=host_meta_not_dir\\n'; exit 0; fi
fi
`;

/** 阶段 1：只读核验卷布局、volume-meta.json、published 祖先/目标段及 staging 文件完整性。 */
export const STAGE_PRECHECK_SCRIPT = `${SH_CHECK_LAYOUT}
rel="$1"
part="$2"
emit_b64_file META_B64 "/assets/${DIR_HOST_META}/${FILE_VOLUME_META}"
staged="/assets/${DIR_STAGING}/$part"
if ! is_real_file "$staged"; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=staged_not_file\\n'; exit 0; fi
chmod 0444 "$staged"
cur="/assets/${DIR_PUBLISHED}"
rem="$rel"
while [ "\${rem#*/}" != "$rem" ]; do
  seg="\${rem%%/*}"
  rem="\${rem#*/}"
  cur="$cur/$seg"
  if [ -L "$cur" ]; then printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ ! -e "$cur" ]; then cur=""; break; fi
  if [ ! -d "$cur" ]; then printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
done
if [ -n "$cur" ]; then
  dst="$cur/$rem"
  if [ -L "$dst" ]; then printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ -d "$dst" ]; then printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
  if [ -e "$dst" ] && [ ! -f "$dst" ]; then printf 'ERR=TARGET_CONTENT_CONFLICT\\n'; exit 0; fi
fi
sz=$(stat -c '%s' "$staged")
sh=$(sha256sum "$staged")
sh="\${sh%% *}"
printf 'STATUS=OK\\nSTAGED_SIZE=%s\\nSTAGED_SHA=%s\\n' "$sz" "$sh"
`;

/**
 * 阶段 3a-1：在触碰 published/ 与 attempts/ 之前核查目标是否已存在；不存在时仅原子硬链接 claims/。
 * 绝不在核验已有版本声明之前写入 attempts/，避免冲突请求污染崩溃恢复状态。
 */
export const PRE_LINK_RESERVE_CLAIM_SCRIPT = `${SH_CHECK_LAYOUT}
rel="$1"
th="$2"
cf="$3"
df="$4"
ctmp="$5"
ensure_dir() {
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then mkdir -m "$2" "$1" 2>/dev/null || true; fi
  if ! is_real_dir "$1"; then printf 'ERR=VOLUME_LAYOUT_INVALID\\nERR_DETAIL=ensure_dir_failed\\n'; exit 0; fi
}
ensure_dir "/assets/${DIR_HOST_META}" 0700
ensure_dir "/assets/${DIR_HOST_META}/${DIR_CLAIMS}" 0700
ensure_dir "/assets/${DIR_HOST_META}/${DIR_ATTEMPTS}" 0700
ensure_dir "/assets/${DIR_HOST_META}/${DIR_DELIVERED}" 0700
cur="/assets/${DIR_PUBLISHED}"
rem="$rel"
while [ "\${rem#*/}" != "$rem" ]; do
  seg="\${rem%%/*}"
  rem="\${rem#*/}"
  cur="$cur/$seg"
  if [ -L "$cur" ]; then printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ ! -e "$cur" ]; then cur=""; break; fi
  if [ ! -d "$cur" ]; then printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
done
if [ -n "$cur" ]; then
  dst="$cur/$rem"
  if [ -L "$dst" ]; then printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ -d "$dst" ]; then printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
  if [ -e "$dst" ] && [ ! -f "$dst" ]; then printf 'ERR=TARGET_CONTENT_CONFLICT\\n'; exit 0; fi
  if [ -f "$dst" ]; then
    tsz=$(stat -c '%s' "$dst")
    tsh=$(sha256sum "$dst")
    tsh="\${tsh%% *}"
    printf 'STATUS=TARGET_EXISTS\\nTARGET_SIZE=%s\\nTARGET_SHA=%s\\n' "$tsz" "$tsh"
    emit_provenance "$th" "$cf" "$df"
    exit 0
  fi
fi
cpath="/assets/${DIR_HOST_META}/${DIR_CLAIMS}/$cf"
if ln "/assets/${DIR_STAGING}/$ctmp" "$cpath" 2>/dev/null; then
  printf 'CLAIM_STATUS=created\\n'
else
  printf 'CLAIM_STATUS=exists\\n'
  emit_b64_file CLAIM_B64 "$cpath"
fi
sync
printf 'STATUS=CLAIM_RESERVED\\n'
`;

/** 阶段 3a-2：仅在 Node 端已确认 claims/ 与本次版本完全一致后，才原子硬链接 attempts/ 意向文件。 */
export const PRE_LINK_RESERVE_ATTEMPT_SCRIPT = `${SH_CHECK_LAYOUT}
af="$1"
atmp="$2"
apath="/assets/${DIR_HOST_META}/${DIR_ATTEMPTS}/$af"
if ln "/assets/${DIR_STAGING}/$atmp" "$apath" 2>/dev/null; then
  printf 'ATTEMPT_STATUS=created\\n'
else
  printf 'ATTEMPT_STATUS=exists\\n'
  emit_b64_file ATTEMPT_B64 "$apath"
fi
sync
printf 'STATUS=ATTEMPT_RESERVED\\n'
`;

/** 阶段 3b：建父目录（无符号链接逃逸）、原子硬链接首次曝光目标、落盘 delivered/。 */
export const LINK_AND_DELIVER_SCRIPT = `${SH_CHECK_LAYOUT}
rel="$1"
th="$2"
part="$3"
cf="$4"
df="$5"
dtmp="$6"
created=""
rollback_dirs() {
  if [ -z "$created" ]; then return; fi
  for d in $created; do rmdir "$d" 2>/dev/null || true; done
}
pub_real=$(cd -P -- "/assets/${DIR_PUBLISHED}" && pwd -P)
cur="/assets/${DIR_PUBLISHED}"
rem="$rel"
while [ "\${rem#*/}" != "$rem" ]; do
  seg="\${rem%%/*}"
  rem="\${rem#*/}"
  cur="$cur/$seg"
  if [ ! -e "$cur" ] && [ ! -L "$cur" ]; then
    if mkdir -m 0755 "$cur" 2>/dev/null; then
      created="$cur $created"
    fi
  fi
  if [ -L "$cur" ]; then rollback_dirs; printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ ! -d "$cur" ]; then rollback_dirs; printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
done
parent_real=$(cd -P -- "$cur" && pwd -P)
case "$parent_real" in
  "$pub_real"|"$pub_real/"*) ;;
  *) rollback_dirs; printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0 ;;
esac
dst="$cur/$rem"
src="/assets/${DIR_STAGING}/$part"
if [ -L "$dst" ]; then rollback_dirs; printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
if [ -d "$dst" ]; then rollback_dirs; printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
if [ -e "$dst" ]; then
  rollback_dirs
  if [ ! -f "$dst" ]; then printf 'ERR=TARGET_CONTENT_CONFLICT\\n'; exit 0; fi
  tsz=$(stat -c '%s' "$dst")
  tsh=$(sha256sum "$dst")
  tsh="\${tsh%% *}"
  printf 'STATUS=TARGET_EEXIST\\nTARGET_SIZE=%s\\nTARGET_SHA=%s\\n' "$tsz" "$tsh"
  emit_provenance "$th" "$cf" "$df"
  exit 0
fi
if ln "$src" "$dst" 2>/dev/null; then
  if [ -L "$dst" ]; then rollback_dirs; printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ -d "$dst" ]; then
    rm -f "$dst/$part" 2>/dev/null || true
    rollback_dirs
    printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0
  fi
  if [ ! -f "$dst" ]; then rollback_dirs; printf 'ERR=TARGET_CONTENT_CONFLICT\\n'; exit 0; fi
  src_id=$(stat -c '%d:%i' "$src")
  dst_id=$(stat -c '%d:%i' "$dst")
  if [ "$src_id" != "$dst_id" ]; then
    tsz=$(stat -c '%s' "$dst")
    tsh=$(sha256sum "$dst")
    tsh="\${tsh%% *}"
    printf 'STATUS=TARGET_EEXIST\\nTARGET_SIZE=%s\\nTARGET_SHA=%s\\n' "$tsz" "$tsh"
    emit_provenance "$th" "$cf" "$df"
    exit 0
  fi
else
  rollback_dirs
  if [ -L "$dst" ]; then printf 'ERR=SYMLINK_TRAVERSAL_REJECTED\\n'; exit 0; fi
  if [ -d "$dst" ]; then printf 'ERR=PATH_PREFIX_CONFLICT\\n'; exit 0; fi
  if [ -f "$dst" ]; then
    tsz=$(stat -c '%s' "$dst")
    tsh=$(sha256sum "$dst")
    tsh="\${tsh%% *}"
    printf 'STATUS=TARGET_EEXIST\\nTARGET_SIZE=%s\\nTARGET_SHA=%s\\n' "$tsz" "$tsh"
    emit_provenance "$th" "$cf" "$df"
    exit 0
  fi
  printf 'ERR=IO_ERROR\\n'; exit 0
fi
sync
dpath="/assets/${DIR_HOST_META}/${DIR_DELIVERED}/$df"
if ln "/assets/${DIR_STAGING}/$dtmp" "$dpath" 2>/dev/null; then
  printf 'DELIVERED_STATUS=created\\n'
else
  printf 'DELIVERED_STATUS=exists\\n'
  emit_b64_file DELIVERED_B64 "$dpath"
fi
sync
printf 'STATUS=PUBLISHED\\n'
`;

/** 崩溃恢复补落 delivered/（仅在 Node 端证实已有原始合法 claim + 唯一匹配 attempt 意向且字节一致时调用）。 */
export const RECORD_DELIVERED_SCRIPT = `${SH_CHECK_LAYOUT}
df="$1"
dtmp="$2"
dpath="/assets/${DIR_HOST_META}/${DIR_DELIVERED}/$df"
if ln "/assets/${DIR_STAGING}/$dtmp" "$dpath" 2>/dev/null; then
  printf 'DELIVERED_STATUS=created\\n'
else
  printf 'DELIVERED_STATUS=exists\\n'
  emit_b64_file DELIVERED_B64 "$dpath"
fi
sync
printf 'STATUS=OK\\n'
`;

/** 只读对账脚本（在 `-v <vol>:/assets:ro` 只读容器内运行，零写入）。 */
export const RECONCILE_READONLY_SCRIPT = `${SH_CHECK_LAYOUT}
rel="$1"
th="$2"
cf="$3"
df="$4"
emit_b64_file META_B64 "/assets/${DIR_HOST_META}/${FILE_VOLUME_META}"
pub_real=$(cd -P -- "/assets/${DIR_PUBLISHED}" && pwd -P)
cur="/assets/${DIR_PUBLISHED}"
rem="$rel"
while [ "\${rem#*/}" != "$rem" ]; do
  seg="\${rem%%/*}"
  rem="\${rem#*/}"
  cur="$cur/$seg"
  if [ -L "$cur" ]; then printf 'TARGET_STATE=LAYOUT_INVALID\\n'; exit 0; fi
  if [ ! -e "$cur" ]; then printf 'TARGET_STATE=ABSENT\\n'; exit 0; fi
  if [ ! -d "$cur" ]; then printf 'TARGET_STATE=PATH_TYPE_MISMATCH\\n'; exit 0; fi
done
parent_real=$(cd -P -- "$cur" && pwd -P)
case "$parent_real" in
  "$pub_real"|"$pub_real/"*) ;;
  *) printf 'TARGET_STATE=LAYOUT_INVALID\\n'; exit 0 ;;
esac
dst="$cur/$rem"
if [ -L "$dst" ]; then printf 'TARGET_STATE=LAYOUT_INVALID\\n'; exit 0; fi
if [ ! -e "$dst" ]; then printf 'TARGET_STATE=ABSENT\\n'; exit 0; fi
if [ ! -f "$dst" ]; then printf 'TARGET_STATE=PATH_TYPE_MISMATCH\\n'; exit 0; fi
tsz=$(stat -c '%s' "$dst")
tsh=$(sha256sum "$dst")
tsh="\${tsh%% *}"
printf 'TARGET_STATE=FILE\\nTARGET_SIZE=%s\\nTARGET_SHA=%s\\n' "$tsz" "$tsh"
emit_provenance "$th" "$cf" "$df"
`;

interface ParsedHelperOutput {
  values: Record<string, string>;
  attemptsB64: string[];
}

function parseHelperOutput(stdout: string): ParsedHelperOutput {
  const values: Record<string, string> = {};
  const attemptsB64: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const val = line.slice(eq + 1);
    if (key === "ATTEMPT_B64") {
      attemptsB64.push(val);
    } else {
      values[key] = val;
    }
  }
  return { values, attemptsB64 };
}

function decodeB64Json(b64: string | undefined): unknown | null {
  if (b64 === undefined || b64.length === 0) return null;
  try {
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as unknown;
  } catch {
    throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有 JSON 元数据解析失败");
  }
}

function throwHelperScriptError(code: string, relativePath: string, detail?: string): never {
  switch (code) {
    case "STAGING_INSIDE_GUEST_MOUNT":
      throw new OnDemandPublishError("STAGING_INSIDE_GUEST_MOUNT", "检测到发布子树内存在禁止的 .staging 目录，拒绝继续发布");
    case "SYMLINK_TRAVERSAL_REJECTED":
      throw new OnDemandPublishError("SYMLINK_TRAVERSAL_REJECTED", "发布子树路径包含符号链接，拒绝穿越写入");
    case "PATH_PREFIX_CONFLICT":
      throw new OnDemandPublishError("PATH_PREFIX_CONFLICT", `路径前缀冲突：${relativePath} 与已有文件或目录冲突`);
    case "TARGET_CONTENT_CONFLICT":
      throw new OnDemandPublishError("TARGET_CONTENT_CONFLICT", `目标发布路径 ${relativePath} 不是普通文件`);
    case "VOLUME_LAYOUT_INVALID": {
      const safeDetail = detail && /^[a-z0-9_]{1,40}$/.test(detail) ? `（${detail}）` : "";
      throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", `共享资产卷 published/staging/host-meta 隔离布局校验失败${safeDetail}`);
    }
    default:
      throw new Error(`shared assets helper execution error: ${code}`);
  }
}

/** 通过单卷隔离 busybox helper 容器执行按需首次原子硬链接发布（不依赖宿主机卷根路径挂载）。 */
export async function publishOnDemandViaHelper(
  runner: IsolatedHelperRunner,
  volumeName: string,
  input: SharedAssetOnDemandPublishInput,
): Promise<PublishFrozenAssetOnceResult> {
  const {
    canonicalJobId,
    attemptId,
    canonicalGeneration,
    versionId,
    relativePath,
    expectedSha256,
    expectedByteLength,
    mountPath,
  } = validateOnDemandFileParams({
    jobId: input.jobId,
    attemptId: input.attemptId,
    volumeGeneration: input.generation,
    versionId: input.versionId,
    relativePath: input.relativePath,
    expectedSha256: input.expectedSha256,
    expectedByteLength: input.expectedByteLength,
  });

  const localTmp = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ondemand-stage-"));
  let helperId: string | null = null;
  const opToken = randomBytes(8).toString("hex");
  const partName = `tmp-${opToken}.part`;
  const claimTmp = `meta-claim-${opToken}.tmp`;
  const attemptTmp = `meta-attempt-${opToken}.tmp`;
  const deliveredTmp = `meta-delivered-${opToken}.tmp`;

  try {
    // 1. 在本地先验证源文件（非符号链接、精确长度与 SHA-256），校验失败时零容器启动且归类为前置错误。
    const localStagedPath = await stageSourceFileLocallyAndVerify({
      stagingDir: localTmp,
      sourcePath: input.sourcePath,
      expectedByteLength,
      expectedSha256,
    });
    const localPartPath = path.join(localTmp, partName);
    const { rename } = await import("node:fs/promises");
    await rename(localStagedPath, localPartPath);

    // 2. 启动仅挂载目标代际卷的单卷隔离 helper 容器。
    const helper = await runner.createOpHelper({
      volumeName,
      jobId: canonicalJobId,
      generation: canonicalGeneration,
      allocationReceipt: input.allocationReceipt,
      readOnly: false,
    });
    helperId = helper.id;
    await runner.executeDocker("start", helperId);

    // 3. 将已校验的暂存文件经 docker cp 拷入 /assets/staging/（绝不直拷 published/）。
    await runner.executeCopy("cp", localPartPath, `${helperId}:/assets/${SHARED_ASSETS_STAGING_SUBDIR}/${partName}`);

    // 4. 阶段 1：只读核验卷布局、volume-meta.json、published 祖先/目标段及暂存字节完整性。
    const stageRaw = await runner.executeDocker(
      "exec", helperId, "/bin/sh", "-c", STAGE_PRECHECK_SCRIPT, "helper", relativePath, partName,
    );
    const stageOut = parseHelperOutput(stageRaw);
    if (stageOut.values.ERR) throwHelperScriptError(stageOut.values.ERR, relativePath, stageOut.values.ERR_DETAIL);
    if (stageOut.values.STATUS !== "OK") {
      throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "共享资产卷暂存预检未返回有效确认");
    }

    const rawMeta = decodeB64Json(stageOut.values.META_B64);
    if (rawMeta === null) {
      throw new OnDemandPublishError("VOLUME_METADATA_MISSING", "缺少宿主私有卷代际元数据 host-meta/volume-meta.json，拒绝发布");
    }
    const metadata = parseVolumeMetadata(rawMeta);
    if (metadata.volumeGeneration !== canonicalGeneration) {
      throw new OnDemandPublishError("VOLUME_GENERATION_MISMATCH", "卷根代际与本次交付预期卷代际不一致，拒绝向旧代或新代卷写入");
    }
    if (metadata.jobId !== canonicalJobId || (metadata.attemptId !== undefined && metadata.attemptId !== attemptId)) {
      throw new OnDemandPublishError("VOLUME_OWNERSHIP_MISMATCH", "卷根归属的 Job 或 Attempt 与本次交付不符");
    }

    const stagedSize = Number(stageOut.values.STAGED_SIZE);
    const stagedSha = stageOut.values.STAGED_SHA ?? "";
    if (!Number.isSafeInteger(stagedSize) || stagedSize !== expectedByteLength) {
      throw new OnDemandPublishError(
        "BYTE_LENGTH_MISMATCH",
        `卷内暂存文件复核长度不符：预期 ${expectedByteLength}，实际 ${stageOut.values.STAGED_SIZE ?? "unknown"}`,
      );
    }
    if (stagedSha !== expectedSha256) {
      throw new OnDemandPublishError("SHA256_MISMATCH", "卷内暂存文件复核 SHA-256 摘要与冻结版本不符");
    }

    // 5. 阶段 2：短临界区复核（权限、撤权/隔离/取消、租约、代际）；失败时发布子树零残留。
    const checkResult = await input.verifyBeforePublish({
      jobId: canonicalJobId,
      attemptId,
      volumeGeneration: canonicalGeneration,
      versionId,
      relativePath,
      expectedSha256,
      expectedByteLength,
    });
    if (!checkResult.ok) {
      throw new OnDemandPublishError(
        "PRE_PUBLISH_CHECK_REJECTED",
        checkResult.message ?? `发布前临界区复核未通过（${checkResult.reason}）`,
        { reason: checkResult.reason },
      );
    }
    if (
      checkResult.observedGeneration !== undefined
      && checkResult.observedGeneration.toLowerCase() !== canonicalGeneration
    ) {
      throw new OnDemandPublishError("VOLUME_GENERATION_MISMATCH", "临界区复核观测到卷代际已切换，中止发布", {
        reason: "generation_mismatch",
      });
    }

    const expectedClaim: PublishedClaimRecord = {
      schema: SHARED_ASSETS_VOLUME_META_SCHEMA,
      jobId: canonicalJobId,
      volumeGeneration: canonicalGeneration,
      versionId,
      relativePath,
      sha256: expectedSha256,
      byteLength: expectedByteLength,
    };
    const expectedDelivered: DeliveredAttemptRecord = { ...expectedClaim, attemptId };
    const keyHash = targetKeyHash(relativePath);
    const claimFile = claimFileNameFor(relativePath);
    const attemptFile = attemptIntentFileNameFor(relativePath, attemptId);
    const deliveredFile = deliveredFileNameFor(relativePath);
    const publishedPath = `/assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/${relativePath}`;
    const guestReadPath = `${mountPath}/${relativePath}`;

    // 准备宿主私有元数据临时文件并拷入 /assets/staging/
    const metaDir = path.join(localTmp, "meta");
    await mkdir(metaDir, { mode: 0o700 });
    await writeFile(path.join(metaDir, claimTmp), `${JSON.stringify(expectedClaim)}\n`, { mode: 0o600 });
    await writeFile(path.join(metaDir, attemptTmp), `${JSON.stringify(expectedDelivered)}\n`, { mode: 0o600 });
    await writeFile(path.join(metaDir, deliveredTmp), `${JSON.stringify(expectedDelivered)}\n`, { mode: 0o600 });
    await runner.executeCopy("cp", `${metaDir}${path.sep}.`, `${helperId}:/assets/${SHARED_ASSETS_STAGING_SUBDIR}`);

    const verifyExistingFromHelperOutput = async (parsed: ParsedHelperOutput): Promise<PublishFrozenAssetOnceResult> => {
      const rawExistingClaim = decodeB64Json(parsed.values.CLAIM_B64);
      if (rawExistingClaim === null) {
        throw new OnDemandPublishError("TARGET_PROVENANCE_UNVERIFIED", `目标路径 ${relativePath} 缺少原始版本归属记录，禁止仅凭字节补造凭证`);
      }
      const existingClaim = parseClaimRecord(rawExistingClaim);
      if (!existingClaim) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有版本归属记录损坏，拒绝覆盖");
      assertClaimMatchesOrThrow(existingClaim, expectedClaim);

      const observedSize = Number(parsed.values.TARGET_SIZE);
      const observedSha = parsed.values.TARGET_SHA ?? "";
      const assertObservedBytesMatch = () => {
        if (!Number.isSafeInteger(observedSize) || observedSize !== expectedByteLength || observedSha !== expectedSha256) {
          throw new OnDemandPublishError("TARGET_CONTENT_CONFLICT", `目标路径 ${relativePath} 已存在不同内容，不可覆盖发布已拒绝`);
        }
      };

      const rawExistingDelivered = decodeB64Json(parsed.values.DELIVERED_B64);
      if (rawExistingDelivered !== null) {
        const existingDelivered = parseDeliveredRecord(rawExistingDelivered);
        if (!existingDelivered) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
        assertDeliveredMatchesOrThrow(existingDelivered, expectedDelivered);
        assertObservedBytesMatch();
      } else {
        const intents: DeliveredAttemptRecord[] = [];
        for (const itemB64 of parsed.attemptsB64) {
          const parsedIntent = parseDeliveredRecord(decodeB64Json(itemB64));
          if (!parsedIntent) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有 Attempt 提交意向记录损坏，拒绝信任");
          intents.push(parsedIntent);
        }
        if (intents.length === 0) {
          throw new OnDemandPublishError("TARGET_PROVENANCE_UNVERIFIED", `目标路径 ${relativePath} 缺少原始 Attempt 归属记录，拒绝补造 delivered`);
        }
        if (intents.length > 1) {
          throw new OnDemandPublishError("TARGET_PROVENANCE_UNVERIFIED", `目标路径 ${relativePath} 存在多条未落账 Attempt 意向，无法唯一证明归属`);
        }
        assertDeliveredMatchesOrThrow(intents[0]!, expectedDelivered);
        assertObservedBytesMatch();

        // 崩溃恢复补落 delivered/
        const recRaw = await runner.executeDocker(
          "exec", helperId!, "/bin/sh", "-c", RECORD_DELIVERED_SCRIPT, "helper", deliveredFile, deliveredTmp,
        );
        const recOut = parseHelperOutput(recRaw);
        if (recOut.values.ERR) throwHelperScriptError(recOut.values.ERR, relativePath, recOut.values.ERR_DETAIL);
        if (recOut.values.DELIVERED_STATUS === "exists") {
          const existingDelivered = parseDeliveredRecord(decodeB64Json(recOut.values.DELIVERED_B64));
          if (!existingDelivered) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
          assertDeliveredMatchesOrThrow(existingDelivered, expectedDelivered);
        }
      }

      return {
        status: "already_published",
        newlyPublished: false,
        countedBytes: 0,
        relativePath,
        guestReadPath,
        publishedPath,
        versionId,
        sha256: expectedSha256,
        byteLength: expectedByteLength,
        volumeGeneration: canonicalGeneration,
        attemptId,
      };
    };

    // 6. 阶段 3：同进程按 (volumeName, relativePath) 串行化提交，严格维持 claims/ 核验 -> attempts/ -> ln -> delivered/ 顺序。
    return await withInProcessTargetQueueKey(`docker-volume:${volumeName}`, relativePath, async () => {
      const claimRaw = await runner.executeDocker(
        "exec", helperId!, "/bin/sh", "-c", PRE_LINK_RESERVE_CLAIM_SCRIPT, "helper",
        relativePath, keyHash, claimFile, deliveredFile, claimTmp,
      );
      const claimOut = parseHelperOutput(claimRaw);
      if (claimOut.values.ERR) throwHelperScriptError(claimOut.values.ERR, relativePath, claimOut.values.ERR_DETAIL);
      if (claimOut.values.STATUS === "TARGET_EXISTS") {
        return await verifyExistingFromHelperOutput(claimOut);
      }
      if (claimOut.values.STATUS !== "CLAIM_RESERVED") {
        throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "共享资产卷版本归属预留未返回有效确认");
      }
      if (claimOut.values.CLAIM_STATUS === "exists") {
        const existingClaim = parseClaimRecord(decodeB64Json(claimOut.values.CLAIM_B64));
        if (!existingClaim) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有版本归属记录损坏，拒绝覆盖");
        assertClaimMatchesOrThrow(existingClaim, expectedClaim);
      }

      const attemptRaw = await runner.executeDocker(
        "exec", helperId!, "/bin/sh", "-c", PRE_LINK_RESERVE_ATTEMPT_SCRIPT, "helper",
        attemptFile, attemptTmp,
      );
      const attemptOut = parseHelperOutput(attemptRaw);
      if (attemptOut.values.ERR) throwHelperScriptError(attemptOut.values.ERR, relativePath, attemptOut.values.ERR_DETAIL);
      if (attemptOut.values.STATUS !== "ATTEMPT_RESERVED") {
        throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "共享资产卷 Attempt 意向预留未返回有效确认");
      }
      if (attemptOut.values.ATTEMPT_STATUS === "exists") {
        const existingAttempt = parseDeliveredRecord(decodeB64Json(attemptOut.values.ATTEMPT_B64));
        if (!existingAttempt) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有 Attempt 意向记录损坏，拒绝覆盖");
        assertDeliveredMatchesOrThrow(existingAttempt, expectedDelivered);
      }

      const linkRaw = await runner.executeDocker(
        "exec", helperId!, "/bin/sh", "-c", LINK_AND_DELIVER_SCRIPT, "helper",
        relativePath, keyHash, partName, claimFile, deliveredFile, deliveredTmp,
      );
      const linkOut = parseHelperOutput(linkRaw);
      if (linkOut.values.ERR) throwHelperScriptError(linkOut.values.ERR, relativePath, linkOut.values.ERR_DETAIL);
      if (linkOut.values.STATUS === "TARGET_EEXIST") {
        return await verifyExistingFromHelperOutput(linkOut);
      }
      if (linkOut.values.STATUS !== "PUBLISHED") {
        throw new Error("shared assets helper failed to confirm hard-link publish");
      }
      if (linkOut.values.DELIVERED_STATUS === "exists") {
        const existingDelivered = parseDeliveredRecord(decodeB64Json(linkOut.values.DELIVERED_B64));
        if (!existingDelivered) throw new OnDemandPublishError("VOLUME_LAYOUT_INVALID", "宿主私有交付归属记录损坏，拒绝覆盖");
        assertDeliveredMatchesOrThrow(existingDelivered, expectedDelivered);
      }
      return {
        status: "published",
        newlyPublished: true,
        countedBytes: expectedByteLength,
        relativePath,
        guestReadPath,
        publishedPath,
        versionId,
        sha256: expectedSha256,
        byteLength: expectedByteLength,
        volumeGeneration: canonicalGeneration,
        attemptId,
      };
    });
  } finally {
    if (helperId) {
      await runner.executeDocker(
        "exec", helperId, "/bin/sh", "-c",
        `rm -f "/assets/${SHARED_ASSETS_STAGING_SUBDIR}/$1" "/assets/${SHARED_ASSETS_STAGING_SUBDIR}/$2" "/assets/${SHARED_ASSETS_STAGING_SUBDIR}/$3" "/assets/${SHARED_ASSETS_STAGING_SUBDIR}/$4"`,
        "helper", partName, claimTmp, attemptTmp, deliveredTmp,
      ).catch(() => { /* best-effort: helper container may already be stopped before staging cleanup */ });
      await runner.removeOpHelperById(helperId).catch((err) => warnSwallowedError("shared-assets-docker-helper", "remove_publish_helper", err));
    }
    await rm(localTmp, { recursive: true, force: true }).catch((err) => warnSwallowedError("shared-assets-docker-helper", "remove_local_tmp", err));
  }
}

/** 通过单卷只读隔离 busybox helper 容器（`-v <vol>:/assets:ro`）执行 `effect_pending` / `unknown` 只读对账。 */
export async function reconcileOnDemandViaHelper(
  runner: IsolatedHelperRunner,
  volumeName: string,
  observedGeneration: string | null,
  input: SharedAssetOnDemandReconcileInput,
): Promise<ReconcilePendingPublishResult> {
  const {
    canonicalJobId,
    attemptId,
    canonicalGeneration,
    versionId,
    relativePath,
    expectedSha256,
    expectedByteLength,
  } = validateOnDemandFileParams({
    jobId: input.jobId,
    attemptId: input.attemptId,
    volumeGeneration: input.generation,
    versionId: input.versionId,
    relativePath: input.relativePath,
    expectedSha256: input.expectedSha256,
    expectedByteLength: input.expectedByteLength,
  });

  const unknown = (
    reason: Extract<ReconcilePendingPublishResult, { status: "unknown" }>["reason"],
  ): ReconcilePendingPublishResult => ({
    status: "unknown", canSettleDelivered: false, autoReplayAllowed: false,
    reason, volumeGeneration: canonicalGeneration, relativePath,
  });

  let helperId: string | null = null;
  try {
    const helper = await runner.createOpHelper({
      volumeName,
      jobId: canonicalJobId,
      generation: canonicalGeneration,
      allocationReceipt: input.allocationReceipt,
      readOnly: true,
    });
    helperId = helper.id;
    await runner.executeDocker("start", helperId);

    const keyHash = targetKeyHash(relativePath);
    const claimFile = claimFileNameFor(relativePath);
    const deliveredFile = deliveredFileNameFor(relativePath);
    const rawOut = await runner.executeDocker(
      "exec", helperId, "/bin/sh", "-c", RECONCILE_READONLY_SCRIPT, "helper",
      relativePath, keyHash, claimFile, deliveredFile,
    );
    const parsed = parseHelperOutput(rawOut);
    if (parsed.values.ERR) {
      return unknown(parsed.values.ERR === "IO_ERROR" ? "io_error" : "volume_layout_invalid");
    }

    const rawMeta = decodeB64Json(parsed.values.META_B64);
    const metadata = rawMeta === null ? null : parseVolumeMetadata(rawMeta);
    const targetKind = parsed.values.TARGET_STATE;
    let targetState: ReconcileObservedSnapshot["targetState"];
    if (targetKind === "ABSENT") {
      targetState = { kind: "absent" };
    } else if (targetKind === "LAYOUT_INVALID") {
      targetState = { kind: "symlink_or_layout_invalid" };
    } else if (targetKind === "PATH_TYPE_MISMATCH") {
      targetState = { kind: "path_type_mismatch" };
    } else if (targetKind === "FILE") {
      const byteLength = Number(parsed.values.TARGET_SIZE);
      const sha256 = parsed.values.TARGET_SHA ?? "";
      if (!Number.isSafeInteger(byteLength) || !/^[0-9a-f]{64}$/.test(sha256)) {
        return unknown("io_error");
      }
      targetState = {
        kind: "file",
        publishedPath: `/assets/${SHARED_ASSETS_PUBLISHED_SUBDIR}/${relativePath}`,
        byteLength,
        sha256,
      };
    } else {
      return unknown("io_error");
    }

    const rawClaim = targetState.kind === "file" ? decodeB64Json(parsed.values.CLAIM_B64) : null;
    const rawDelivered = targetState.kind === "file" ? decodeB64Json(parsed.values.DELIVERED_B64) : null;
    const rawAttempts = targetState.kind === "file" && rawDelivered === null
      ? parsed.attemptsB64.map((item) => decodeB64Json(item))
      : [];

    return evaluateReconcileObservedSnapshot(
      {
        jobId: canonicalJobId,
        attemptId,
        expectedVolumeGeneration: canonicalGeneration,
        observedVolumeGeneration: observedGeneration,
        versionId,
        relativePath,
        expectedSha256,
        expectedByteLength,
      },
      { metadata, targetState, rawClaim, rawDelivered, rawAttempts },
    );
  } catch (error) {
    if (
      error instanceof OnDemandPublishError
      && (error.code === "SYMLINK_TRAVERSAL_REJECTED" || error.code === "VOLUME_LAYOUT_INVALID")
    ) {
      return unknown("volume_layout_invalid");
    }
    return unknown("io_error");
  } finally {
    if (helperId) {
      await runner.removeOpHelperById(helperId).catch((err) => warnSwallowedError("shared-assets-docker-helper", "remove_reconcile_helper", err));
    }
  }
}
