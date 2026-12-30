import {
  PI_EXTENSION_IMAGE_ROOT,
  PI_OBSERVATIONAL_MEMORY_PACKAGE,
  PI_OBSERVATIONAL_MEMORY_VERSION,
  PI_OBSERVATIONAL_MEMORY_WRAPPER_PATH,
} from "@deepsonar/shared-types";

// Binds the image-owned wrapper to the allowance/request-id/settlement contract.
// Kept in sync with agent-harness/pi-observational-memory-governed.ts by regression.
export const PI_MEMORY_GOVERNED_WRAPPER_SHA256 = "4a5451eac7ab4dfbe9c00dc56bc7af04368eef3f11eefe77a3da0cce24f9b0f2";
// OM imports this image-owned SDK context policy; bind its bytes as well as the wrapper.
// #1262: rotated with the bodyHint diagnostic projection in pi-main-request-budget.ts.
// #1476: 再次轮换——退避上限与绝对截止时间守卫（readJobDeadlineMs / 等待前后复核）改了这个文件的字节。
// #1519: 再次轮换——allowance pending 等待预算与单次 15s HTTP 超时拆离改了这个文件的字节。
// #1572: 再次轮换——Pi 1.10.0 升级将 1.10.0 加入 SDK_VERSIONS 改了这个文件的字节。
// #1609: 再次轮换——clamp 异常宿主码经 hostFailures 写入序列化诊断投影改了这个文件的字节。
// Pi 1.12.0 升级将 1.12.0 加入 SDK_VERSIONS 改了这个文件的字节。
// #1997: 再次轮换——首轮 pendingDeadline 约束、按尝试追踪取消来源（不覆盖已记录 local）、有界 local_deadline 重试改了这个文件的字节。
export const PI_MEMORY_CONTEXT_POLICY_SHA256 = "3a83fe3b32303e2c3c67728a697e8edccd0adbee2d774432aba8685d940537cf";

/** Runs inside the selected image before Pi can receive a prompt. */
export const PI_MEMORY_IMAGE_GUARD_SOURCE = `
const fs = require("node:fs");
const { createHash } = require("node:crypto");
try {
  const root = ${JSON.stringify(`${PI_EXTENSION_IMAGE_ROOT}/${PI_OBSERVATIONAL_MEMORY_PACKAGE}`)};
  const pkg = JSON.parse(fs.readFileSync(root + "/package.json", "utf8"));
  if (pkg.name !== ${JSON.stringify(PI_OBSERVATIONAL_MEMORY_PACKAGE)}
    || pkg.version !== ${JSON.stringify(PI_OBSERVATIONAL_MEMORY_VERSION)}
    || pkg.license !== "MIT"
    || !Array.isArray(pkg.pi?.extensions) || !pkg.pi.extensions.includes("./src/index.ts")) {
    throw new Error("package identity mismatch");
  }
  for (const file of [root + "/src/index.ts", ${JSON.stringify(PI_OBSERVATIONAL_MEMORY_WRAPPER_PATH)}]) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size === 0) throw new Error("runtime file missing");
  }
  const wrapper = fs.readFileSync(${JSON.stringify(PI_OBSERVATIONAL_MEMORY_WRAPPER_PATH)});
  if (createHash("sha256").update(wrapper).digest("hex") !== ${JSON.stringify(PI_MEMORY_GOVERNED_WRAPPER_SHA256)}) {
    throw new Error("governed wrapper contract mismatch");
  }
  const contextPolicy = fs.readFileSync("/opt/deepsonar/request-budget-source/pi-main-request-budget.ts");
  if (createHash("sha256").update(contextPolicy).digest("hex") !== ${JSON.stringify(PI_MEMORY_CONTEXT_POLICY_SHA256)}) {
    throw new Error("model context policy mismatch");
  }
  process.stdout.write("PI_OM_RUNTIME_IMAGE_READY\\n");
} catch {
  process.stderr.write("PI_OM_RUNTIME_IMAGE_CONTENT_INVALID\\n");
  process.exitCode = 78;
}
`;
