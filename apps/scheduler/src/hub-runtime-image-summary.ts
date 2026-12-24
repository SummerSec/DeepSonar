/**
 * Hub 首轮（及跨轮）零摩擦运行镜像能力摘要辅助模块。
 *
 * 设计约束：
 * - 仅展示当前项目已启用、存在可信版本且 `readiness === "ready"` 的镜像；
 * - 每行严格压缩为 `image_key | 适用场景 | 核心工具`，单行与总字节均受硬上限保护；
 * - 绝不暴露可执行 OCI 引用、digest 或未就绪镜像；
 * - 严格置于动态尾段（`PROMPT_DYNAMIC_BOUNDARY` 之后），不破坏静态前缀缓存；
 * - 查询异常时安全降级为空串并记告警，不阻断 Hub 启动。
 */
import type { SqlExecutor } from "./db-types.js";
import type { HubRuntimeImageCatalogEntry } from "./hub-runtime-image-capability.js";
import { listHubRuntimeImageCatalog } from "./runtime-images.js";
import { summarizeRuntimeImageTools } from "./runtime-image-tools.js";

export const HUB_RUNTIME_IMAGE_SUMMARY_MAX_ENTRIES = 16;
export const HUB_RUNTIME_IMAGE_SUMMARY_MAX_BYTES = 2_400;
const PURPOSE_MAX_CHARS = 72;
const TOOLS_MAX_CHARS = 96;

const FORBIDDEN_JOB_TYPES = new Set([
  "verify_finding",
  "verify",
  "independent_review",
  "review",
  "report",
  "goal_dispatcher",
]);

function cleanCell(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trim()}…`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

function coreToolsForEntry(entry: HubRuntimeImageCatalogEntry): string {
  if (Array.isArray(entry.tools) && entry.tools.length > 0) {
    const compact = summarizeRuntimeImageTools(
      entry.tools.map((name) => ({ name, version: "bundled" })),
      8,
    );
    if (compact) return cleanCell(compact, TOOLS_MAX_CHARS);
  }
  return cleanCell(entry.tool_summary || entry.description || "基础运行时", TOOLS_MAX_CHARS);
}

/** 将 `ready` 运行镜像目录渲染为有界的 1 行/镜像能力索引；无就绪镜像时返回空串。 */
export function formatHubReadyRuntimeImageSummary(
  entries: readonly HubRuntimeImageCatalogEntry[],
  options: { maxEntries?: number; maxBytes?: number } = {},
): string {
  const maxEntries = Math.max(1, options.maxEntries ?? HUB_RUNTIME_IMAGE_SUMMARY_MAX_ENTRIES);
  const maxBytes = Math.max(256, options.maxBytes ?? HUB_RUNTIME_IMAGE_SUMMARY_MAX_BYTES);
  const readyEntries = entries
    .filter((entry) => entry.readiness === "ready" && !entry.preparing)
    .sort((left, right) => {
      if (left.official !== right.official) return left.official ? -1 : 1;
      return left.image_key.localeCompare(right.image_key);
    });
  if (readyEntries.length === 0) return "";

  const header = [
    "## 当前项目就绪运行镜像能力索引（readiness=ready，可直接原样用于 intent.runtime_image_key）",
    "格式：`image_key | 适用场景 | 核心工具`（省略字段走角色缺省；如需完整 not_included/compatible_agent_clis 或实时状态再调 list_available_runtime_images）：",
  ].join("\n");
  const lines: string[] = [header];
  let usedBytes = Buffer.byteLength(header, "utf8");
  let included = 0;
  const reserveTailBytes = Buffer.byteLength(
    `\n（另有 ${readyEntries.length} 个就绪镜像，按需调用 list_available_runtime_images 查看）`,
    "utf8",
  );

  for (const entry of readyEntries) {
    if (included >= maxEntries) break;
    const purpose = cleanCell(entry.purpose || entry.description || entry.name, PURPOSE_MAX_CHARS);
    const tools = coreToolsForEntry(entry);
    const line = `- ${entry.image_key} | ${purpose} | ${tools}`;
    const lineBytes = Buffer.byteLength(`\n${line}`, "utf8");
    const isLastOverall = included + 1 === readyEntries.length;
    const effectiveLimit = isLastOverall ? maxBytes : Math.max(usedBytes, maxBytes - reserveTailBytes);
    if (usedBytes + lineBytes > effectiveLimit) break;
    lines.push(line);
    usedBytes += lineBytes;
    included += 1;
  }
  if (included === 0) return "";

  const omitted = readyEntries.length - included;
  if (omitted > 0) {
    const tail = `（另有 ${omitted} 个就绪镜像，按需调用 list_available_runtime_images 查看）`;
    if (usedBytes + Buffer.byteLength(`\n${tail}`, "utf8") <= maxBytes) {
      lines.push(tail);
    }
  }
  return truncateUtf8(lines.join("\n"), maxBytes);
}

export interface LoadHubReadyRuntimeImageSummaryInput {
  readonly jobType: string;
  readonly roleKind?: string | null;
  readonly projectId: string;
  readonly hasKnowledgeAssignment?: boolean;
  readonly controlToolNames: readonly string[];
}

export function isEligibleForHubRuntimeImageSummary(input: LoadHubReadyRuntimeImageSummaryInput): boolean {
  if (input.hasKnowledgeAssignment) return false;
  const normalizedType = input.jobType.trim().toLowerCase();
  if (FORBIDDEN_JOB_TYPES.has(normalizedType)) return false;
  if (normalizedType !== "hub_reason" && input.roleKind !== "hub") return false;
  if (!input.controlToolNames.includes("list_available_runtime_images")) return false;
  return Boolean(input.projectId && input.projectId.trim().length > 0);
}

/** 读取当前项目就绪镜像并生成有界单行索引；异常时安全降级为空串。 */
export async function loadHubReadyRuntimeImageSummaryPrompt(
  db: SqlExecutor,
  input: LoadHubReadyRuntimeImageSummaryInput,
  listCatalog: (
    database: SqlExecutor,
    projectId: string,
  ) => Promise<HubRuntimeImageCatalogEntry[]> = (database, projectId) =>
    listHubRuntimeImageCatalog(database as never, projectId),
): Promise<string> {
  if (!isEligibleForHubRuntimeImageSummary(input)) return "";
  try {
    const entries = await listCatalog(db, input.projectId);
    return formatHubReadyRuntimeImageSummary(entries);
  } catch (error) {
    console.warn("[hub-runtime-image-summary] failed to load ready runtime images", {
      projectId: input.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}
