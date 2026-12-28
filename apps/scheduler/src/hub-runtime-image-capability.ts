/**
 * Hub-facing runtime image capability catalog (#565).
 *
 * list_available_runtime_images merges these fields into each catalog entry so
 * Hub can match task needs → image_key (never guess keys from memory).
 * Keep in sync with docs/RUNTIME_ROLE_IMAGE_MATRIX.md and Worker specialty
 * policies in domains/role-runtime-snapshot/runtime-image-boundary-policy.ts.
 */

import { agentCliIdsCompatibleWithImage } from "@deepsonar/runtime-sandbox";
import type { RuntimeImageReadiness, RuntimeImageReadinessView } from "./runtime-image-readiness.js";
import { formatRuntimeImageToolNames, summarizeRuntimeImageTools } from "./runtime-image-tools.js";

export type HubRuntimeImageCapability = {
  /** What this image is for (Hub matching). */
  purpose: string;
  /** Preinstalled tools / protocols summary. */
  tool_summary: string;
  /** Explicit NOT included. */
  not_included: string;
  /** Roles that typically use this image. */
  suited_roles: string[];
  /** Evidence / work kinds this image supports. */
  suited_evidence: string[];
  /** Task→image selection hints for Hub. */
  selection_hints: string[];
  /** Machine-ish capability tags for matching. */
  capabilities: string[];
};

/** Hub 本轮可提案的运行镜像目录条目；只含决策摘要，不含可执行 OCI 引用或 digest。 */
export interface HubRuntimeImageCatalogEntry extends HubRuntimeImageCapability {
  image_key: string;
  name: string;
  description: string;
  official: boolean;
  project_opt_in: boolean;
  source_kind: string;
  compatible_agent_clis: string[];
  /** 从 `runtime_image_versions.tools_json` 提取的真实可用工具列表（不含内部依赖噪音）。 */
  tools: string[];
  readiness: RuntimeImageReadiness;
  preparing: boolean;
  error_code: string | null;
  error: string | null;
  checked_at: string;
  task_id: string | null;
}

const UNKNOWN_CAPABILITY: HubRuntimeImageCapability = Object.freeze({
  purpose: "未在官方能力表登记的镜像；勿假设预装专项工具",
  tool_summary: "以镜像 description 与 Job 内 tool-manifest 为准",
  not_included: "未登记专项能力；禁止凭记忆假设 Chrome/移动端/OH 工具",
  suited_roles: [],
  suited_evidence: [],
  selection_hints: ["仅当任务明确要求该 image_key 且角色 CLI 兼容时提案；否则省略字段走角色缺省"],
  capabilities: [],
});

const OFFICIAL_HUB_IMAGE_CAPABILITIES: Readonly<Record<string, HubRuntimeImageCapability>> = Object.freeze({
  "deepsonar-base": {
    purpose: "最小通用 Agent 运行时：探索/分析/复核/代码/Hub/Verify/报告缺省底座",
    tool_summary: "Node 22 + 受治理通用 CLI 能力（text.search.rg / json.query.jq / source.control.git / file.inspect.file / evidence.hash.sha256sum / execution.timeout / archive.extract 等）",
    not_included: "完整 JDK/Maven/Go/Rust 矩阵、专项浏览器/DB/设备协议、Kali metapackage；fd/yq/diff/patch 本阶段目录已登记但镜像未钉死",
    suited_roles: ["explore", "analyze", "review", "code", "hub_reason", "verify", "report"],
    suited_evidence: ["只读事实", "轻量分析", "缺省 verify"],
    selection_hints: ["无专项工具需求时省略 runtime_image_key", "不要为动态 PoC/APK/CDP 选 base", "通用 CLI 通过 list_capabilities 选 cli 能力 id，勿猜测未登记命令"],
    capabilities: ["base-cli", "agent-runtime", "text.search.rg", "json.query.jq", "source.control.git", "file.inspect.file", "evidence.hash.sha256sum", "execution.timeout", "archive.extract"],
  },
  "deepsonar-audit": {
    purpose: "通用代码审计：读仓与 Agent 自选启发式，产出 Finding",
    tool_summary: "Base 受治理 CLI 能力 + binutils 等审计辅助；不预装决策型 SAST/密钥扫描器",
    not_included: "Semgrep/gitleaks/shellcheck 决策扫描器、Chromium/adb/hdc；fd/yq/diff/patch 本阶段未钉死",
    suited_roles: ["audit"],
    suited_evidence: ["静态审计 Finding", "源码阅读"],
    selection_hints: ["通用源码审计选 audit", "Chrome/C++ 专项审计选 chrome-audit；移动端选 mobile", "CLI 能力 id 见 list_capabilities（#611）"],
    capabilities: ["source-audit", "binutils", "text.search.rg", "json.query.jq", "source.control.git", "file.inspect.file", "evidence.hash.sha256sum", "execution.timeout", "archive.extract"],
  },
  "deepsonar-kali-minimal": {
    purpose: "动态测试 / PoC：多语言编译运行时与协议/进程/本地库调试工具（Test 默认）",
    tool_summary: "Temurin JDK 8/11/17 + Maven 3.10.3、Python 3.10–3.14+uv、Go、Rust，以及 netcat(nc)/socat/openssl/dig/ip/ss/ps/sqlite3",
    not_included: "Kali metapackage/GUI、Docker-in-Docker、完整 DB/Compose 全家桶",
    suited_roles: ["test", "verify"],
    suited_evidence: ["runtime_test", "PoC", "多语言动态复现"],
    selection_hints: ["需要编译/跑 Java/Python/Go/Rust PoC 或做协议/TLS/端口/SQLite 动态验证选 kali-minimal", "浏览器 CDP 选 chrome-test；APK 选 mobile"],
    capabilities: ["java", "maven", "python", "go", "rust", "runtime-test", "netcat", "socat", "openssl", "dnsutils", "iproute2", "procps", "sqlite3"],
  },
  "deepsonar-chrome-test": {
    purpose: "浏览器动态证据：钉死 Chromium + CDP",
    tool_summary: "Chromium headless + playwright-core connectOverCDP + chrome-headless.sh",
    not_included: "第二套浏览器、Selenium Grid、完整 Playwright browsers、桌面 GUI",
    suited_roles: ["test", "verify", "explore"],
    suited_evidence: ["CDP", "DOM/网络观察", "headless 浏览器复现"],
    selection_hints: ["任务需要 Chromium/CDP/页面动态行为 → chrome-test", "不要猜 chrome 或随意 image_key"],
    capabilities: ["chromium", "cdp", "headless-browser"],
  },
  "deepsonar-chrome-audit": {
    purpose: "Chrome/C++ 源码审计工具链（无固定扫描脚本）",
    tool_summary: "git + Clang/LLVM + clang-tidy/clangd + binutils",
    not_included: "固定扫描规则包、Chromium 浏览器本体、决策扫描器",
    suited_roles: ["audit", "analyze"],
    suited_evidence: ["C++ 静态检查", "Chrome 源码阅读"],
    selection_hints: ["审计 Chromium/C++ 树选 chrome-audit", "需要跑浏览器选 chrome-test", "需要 C/C++ 符号导航时提案 language-server.clangd（需 compile_commands.json）"],
    capabilities: ["cpp-toolchain", "clang", "source-inspection", "language-server.clangd"],
  },
  "deepsonar-chrome-fuzz": {
    purpose: "V8/Chrome 模糊测试：钉死 d8 + sanitizer/libFuzzer",
    tool_summary: "钉死 V8 d8、v8_json_libfuzzer、Clang/LLVM sanitizer、AFL++",
    not_included: "toy d8、第二套 V8、完整 Chrome 浏览器",
    suited_roles: ["test"],
    suited_evidence: ["fuzz crash", "d8 复现"],
    selection_hints: ["需要 V8 d8/libFuzzer → chrome-fuzz"],
    capabilities: ["v8", "d8", "libfuzzer", "afl", "sanitizer"],
  },
  "deepsonar-chrome-asan": {
    purpose: "Chromium 内存安全动态验证：钉死预编译 ASAN Chromium（linux/amd64）+ llvm-symbolizer",
    tool_summary: "预编译 Chromium ASAN (position 1739884) + /opt/deepsonar/bin/chromium-asan.sh + llvm-symbolizer + clang",
    not_included: "arm64、运行时下载浮动版本、V8 d8 fuzz 矩阵、第二套浏览器、桌面 GUI",
    suited_roles: ["test", "verify"],
    suited_evidence: ["fully symbolized ASAN 栈", "UAF/OOB/类型混淆动态复现"],
    selection_hints: [
      "需要 Chromium ASAN 崩溃栈（UAF/OOB/类型混淆）→ chrome-asan（仅 linux/amd64）",
      "建议项目/沙箱内存至少 4096 MiB（推荐 4096-8192 MiB），默认 ASAN_OPTIONS=detect_leaks=0:abort_on_error=1:symbolize=1",
      "普通 CDP/DOM 测试用 chrome-test；V8 d8 fuzz 用 chrome-fuzz",
    ],
    capabilities: ["chromium-asan", "headless-browser", "asan-symbolizer", "llvm-symbolizer"],
  },
  "deepsonar-openharmony-test": {
    purpose: "OpenHarmony 构建 + 官方 hdc 设备协议",
    tool_summary: "源码同步/构建工具 + 钉死官方 hdc（list targets/shell/file/install/hilog/fport/tconn）",
    not_included: "DevEco/完整 SDK；勿把 gdb/strace 当设备协议",
    suited_roles: ["test", "verify"],
    suited_evidence: ["hdc 设备证据", "OH 构建/安装"],
    selection_hints: ["需要 hdc 真机/模拟设备证据 → openharmony-test", "仅主机静态分析 → openharmony-audit"],
    capabilities: ["hdc", "openharmony", "device-protocol"],
  },
  "deepsonar-openharmony-audit": {
    purpose: "OpenHarmony 主机静态审计（Clang/sanitizer 工具链）",
    tool_summary: "Clang/clang-tidy/cppcheck/sparse + ASan/UBSan 构建支持",
    not_included: "hdc 设备协议、DevEco、密钥扫描器",
    suited_roles: ["audit"],
    suited_evidence: ["OH 主机静态分析", "内存安全假设"],
    selection_hints: ["OH 源码静态审计 → openharmony-audit；设备 I/O → openharmony-test"],
    capabilities: ["clang", "asan", "openharmony-host-audit"],
  },
  "deepsonar-openharmony-fuzz": {
    purpose: "OpenHarmony 主机 fuzz（libFuzzer/AFL++）",
    tool_summary: "主机 libFuzzer/AFL++ + sanitizer 构建",
    not_included: "DevEco、toy harness、hdc 设备协议",
    suited_roles: ["test"],
    suited_evidence: ["host fuzz crash"],
    selection_hints: ["OH 主机 fuzz → openharmony-fuzz"],
    capabilities: ["libfuzzer", "afl", "openharmony-host-fuzz"],
  },
  "deepsonar-mobile": {
    purpose: "移动端审计/测试：Android / iOS 宿主 / OpenHarmony HAP+hdc",
    tool_summary: "Android JADX/apktool/androguard/rust-asc（droidasc 兼容入口；droidasc-python 显式回退）/apkcheckpack/adb/Frida；iOS idevice*；OH HAP/hdc；native .so radare2/LIEF",
    not_included: "MobSF/jadx-gui/Burp/IDA/Ghidra/DevEco/第三方 MCP/mitmproxy；禁止 droidasc --gui",
    suited_roles: ["audit", "test", "verify", "explore"],
    suited_evidence: ["APK/AAB 静态", "adb/Frida 动态", "IPA/HAP", "mobile native"],
    selection_hints: [
      "APK/AAB/移动端包或 adb/Frida → mobile",
      "按需 class/manifest/xref 默认 rust-asc；droidasc 适配 --threads；droidasc-python 仅显式回退，不自动切换；完整反编译用 JADX；勿用 ASC 叙述冒充设备/流量",
      "纯 OH 设备协议也可选 openharmony-test；通用源码审计不要用 mobile",
      "需要 Ghidra/REA 深度反编译选 deepsonar-reverse，不要用 mobile",
    ],
    capabilities: ["apk", "adb", "frida", "ios-host", "hdc", "mobile-native", "apk-xref-search"],
  },
  "deepsonar-reverse": {
    purpose: "深度原生二进制解析：REA CLI + Ghidra（project opt-in）",
    tool_summary: "钉死 rea-agents@7.2.0 CLI、Ghidra 12.2 headless、完整 JDK 25；能力 id binary.rea.cli",
    not_included: "MCP、常驻 REA 服务、Hopper/IDA、动态调试、设备执行；不改变全局默认镜像；不进入 mobile",
    suited_roles: ["audit", "analyze", "explore", "verify"],
    suited_evidence: ["函数伪代码", "汇编/指令", "交叉引用", "有界静态值流", "分析视图"],
    selection_hints: [
      "ELF/.so/PE 需要 Ghidra 级反编译/xrefs/值流 → deepsonar-reverse",
      "仅轻量 .so 元数据/radare2 仍可用 mobile；不要为 APK/设备协议选 reverse",
      "CLI-only：通过 list_capabilities 选 binary.rea.cli，禁止临时安装分析引擎",
    ],
    capabilities: ["rea-cli", "ghidra-headless", "native-decompile", "native-xrefs", "binary.rea.cli"],
  },
});

export function hubRuntimeImageCapability(imageKey: string): HubRuntimeImageCapability {
  return OFFICIAL_HUB_IMAGE_CAPABILITIES[imageKey] ?? UNKNOWN_CAPABILITY;
}

/** 启动环境只保留原有目录字段与内置摘要。清单工具名通过显式查询返回。 */
export function toHubStartupImage({ tools: _tools, ...image }: HubRuntimeImageCatalogEntry) {
  return { ...image, tool_summary: hubRuntimeImageCapability(image.image_key).tool_summary };
}

export function officialHubRuntimeImageCapabilityKeys(): string[] {
  return Object.keys(OFFICIAL_HUB_IMAGE_CAPABILITIES);
}

function defaultHubRuntimeImageReadiness(): RuntimeImageReadinessView {
  return {
    readiness: "ready",
    preparing: false,
    error_code: null,
    error: null,
    checked_at: new Date().toISOString(),
    task_id: null,
  };
}

/** 目录条目：无治理 CLI 能跑的 key（例如第三方尚未进适配器 allowlist）对 Hub 不可见。 */
export function toHubRuntimeImageCatalogEntry(row: Record<string, unknown>): HubRuntimeImageCatalogEntry | null {
  const image_key = String(row.image_key);
  const compatible_agent_clis = agentCliIdsCompatibleWithImage(image_key);
  if (compatible_agent_clis.length === 0) return null;
  const capability = hubRuntimeImageCapability(image_key);
  const tools = formatRuntimeImageToolNames(row.tools_json);
  const dynamicSummary = summarizeRuntimeImageTools(row.tools_json);
  const isOfficialCapability = Object.hasOwn(OFFICIAL_HUB_IMAGE_CAPABILITIES, image_key);
  const tool_summary = isOfficialCapability
    ? capability.tool_summary
    : (dynamicSummary || capability.tool_summary);
  return {
    image_key,
    name: String(row.name),
    description: String(row.description ?? ""),
    official: row.official === true,
    project_opt_in: row.project_opt_in === true,
    source_kind: String(row.source_kind),
    compatible_agent_clis,
    ...capability,
    tool_summary,
    tools,
    ...defaultHubRuntimeImageReadiness(),
  };
}
