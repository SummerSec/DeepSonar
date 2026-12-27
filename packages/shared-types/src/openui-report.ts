import {
  createLibrary,
  createParser,
  defineComponent,
  type ValidationError,
} from "@openuidev/lang-core";
import { z } from "zod/v4";

export const OPENUI_REPORT_MAX_BYTES = 32_768;

export const OPENUI_REPORT_ACTION_TYPES = ["open_finding", "open_fact", "copy_text"] as const;
export type OpenUIReportActionType = (typeof OPENUI_REPORT_ACTION_TYPES)[number];

export const OpenUIReportTone = z.enum(["neutral", "info", "success", "warn", "danger"]);
export type OpenUIReportTone = z.infer<typeof OpenUIReportTone>;

export const OpenUIReportVerdict = z.enum(["critical", "high", "medium", "low", "clean", "needs_review"]);
export type OpenUIReportVerdict = z.infer<typeof OpenUIReportVerdict>;

export const OpenUIMetricItemProps = z.object({
  label: z.string().min(1).describe("指标名称，简短中文标签"),
  value: z.string().min(1).describe("指标数值或状态文本，必须与冻结数据逐字一致"),
  tone: OpenUIReportTone.optional().describe("语义色调：neutral/info/success/warn/danger"),
  hint: z.string().optional().describe("指标补充说明"),
});

export const OpenUIMetricGridProps = z.object({
  items: z.array(OpenUIMetricItemProps).min(1).max(8).describe("指标卡片数组，建议 2 到 6 项"),
});

export const OpenUICalloutProps = z.object({
  tone: z.enum(["info", "warn", "danger", "success"]).describe("提示级别"),
  title: z.string().min(1).describe("提示标题"),
  body: z.string().min(1).describe("提示正文，简明扼要"),
});

export const OpenUIFindingItemProps = z.object({
  id: z.string().min(1).describe("冻结输入中的精确 Finding ID"),
  title: z.string().min(1).describe("漏洞或发现标题"),
  severity: z.string().min(1).describe("严重度：critical/high/medium/low/info"),
  verifyStatus: z.string().min(1).describe("验证状态：confirmed/refuted/inconclusive/needs_human/excluded"),
  location: z.string().optional().describe("漏洞位置，如文件行号或接口路径"),
  summary: z.string().optional().describe("一句话影响与结论摘要"),
  cvss: z.string().optional().describe("CVSS 分数或口径文本（可选）"),
});

export const OpenUIFindingTableProps = z.object({
  title: z.string().optional().describe("漏洞清单标题"),
  items: z.array(OpenUIFindingItemProps).describe("来自冻结输入的 Finding 列表，严禁编造或遗漏 ID"),
});

export const OpenUIAttackStepProps = z.object({
  phase: z.string().min(1).describe("阶段标签，例如：入口、利用、提权、影响"),
  title: z.string().min(1).describe("步骤标题"),
  detail: z.string().min(1).describe("步骤说明，必须基于实际证据"),
  evidenceRef: z.string().optional().describe("关联证据或 Fact/Finding ID（可选）"),
  codeSnippet: z.string().optional().describe("关键报文、命令或代码片段（可选，不得包含真实凭据）"),
});

export const OpenUIAttackPathProps = z.object({
  title: z.string().min(1).describe("攻击路径标题"),
  severity: z.string().optional().describe("关联风险级别"),
  findingId: z.string().optional().describe("关联 Finding ID，点击可打开详情"),
  steps: z.array(OpenUIAttackStepProps).min(1).max(12).describe("按时间或利用链顺序排列的步骤列表"),
});

export const OpenUIEvidenceMatrixProps = z.object({
  title: z.string().optional().describe("矩阵标题"),
  columns: z.array(z.string().min(1)).min(1).max(8).describe("列标题数组"),
  rows: z.array(z.array(z.string())).max(60).describe("行数据二维数组，每行长度与列数对齐"),
  caption: z.string().optional().describe("矩阵口径说明"),
});

export const OpenUIRemediationItemProps = z.object({
  priority: z.enum(["p0", "p1", "p2"]).describe("修复优先级：p0 立即/p1 近期/p2 加固"),
  title: z.string().min(1).describe("修复项标题"),
  target: z.string().min(1).describe("修复目标（模块、接口或配置项）"),
  action: z.string().min(1).describe("可执行修复动作"),
  effort: z.string().optional().describe("预计工作量，例如：低/中/高"),
  findingId: z.string().optional().describe("关联 Finding ID（可选）"),
});

export const OpenUIRemediationChecklistProps = z.object({
  title: z.string().optional().describe("修复清单标题"),
  items: z.array(OpenUIRemediationItemProps).min(1).max(30).describe("修复项数组"),
});

export const OpenUIMarkdownBlockProps = z.object({
  content: z.string().min(1).describe("补充说明 Markdown 文本"),
});

const MetricGridSpec = defineComponent({
  name: "MetricGrid",
  description: "展示 2-6 个关键统计指标卡片（数量、风险等级、覆盖率等）",
  props: OpenUIMetricGridProps,
  component: () => null,
});

const CalloutSpec = defineComponent({
  name: "Callout",
  description: "展示关键风险提示、策略说明或结论边界提示条",
  props: OpenUICalloutProps,
  component: () => null,
});

const FindingTableSpec = defineComponent({
  name: "FindingTable",
  description: "展示可筛选、可搜索并可点击跳转详情的漏洞发现表格",
  props: OpenUIFindingTableProps,
  component: () => null,
});

const AttackPathSpec = defineComponent({
  name: "AttackPath",
  description: "按利用阶段时间线展示攻击路径、证据引用与折叠代码片段",
  props: OpenUIAttackPathProps,
  component: () => null,
});

const EvidenceMatrixSpec = defineComponent({
  name: "EvidenceMatrix",
  description: "展示证据对照表、覆盖范围矩阵或事实数值口径表",
  props: OpenUIEvidenceMatrixProps,
  component: () => null,
});

const RemediationChecklistSpec = defineComponent({
  name: "RemediationChecklist",
  description: "展示按 P0/P1/P2 分级且支持本地勾选复核的修复清单",
  props: OpenUIRemediationChecklistProps,
  component: () => null,
});

const MarkdownBlockSpec = defineComponent({
  name: "MarkdownBlock",
  description: "展示补充叙述、背景说明或限制条件 Markdown 文本",
  props: OpenUIMarkdownBlockProps,
  component: () => null,
});

const sectionChildRef = z.union([
  MetricGridSpec.ref,
  CalloutSpec.ref,
  FindingTableSpec.ref,
  AttackPathSpec.ref,
  EvidenceMatrixSpec.ref,
  RemediationChecklistSpec.ref,
  MarkdownBlockSpec.ref,
]);

export const OpenUISectionProps = z.object({
  title: z.string().min(1).describe("章节标题"),
  badge: z.string().optional().describe("章节右侧简短徽标"),
  defaultOpen: z.boolean().optional().describe("是否默认展开，默认 true"),
  children: z.array(sectionChildRef).min(1).describe("章节内的只读报告组件列表"),
});

const SectionSpec = defineComponent({
  name: "Section",
  description: "可折叠的报告章节容器",
  props: OpenUISectionProps,
  component: () => null,
});

const rootChildRef = z.union([
  SectionSpec.ref,
  MetricGridSpec.ref,
  CalloutSpec.ref,
  FindingTableSpec.ref,
  AttackPathSpec.ref,
  EvidenceMatrixSpec.ref,
  RemediationChecklistSpec.ref,
  MarkdownBlockSpec.ref,
]);

export const OpenUIReportDocumentProps = z.object({
  title: z.string().min(1).describe("报告主标题"),
  subtitle: z.string().optional().describe("报告副标题或范围摘要"),
  verdict: OpenUIReportVerdict.describe("总体风险结论：critical/high/medium/low/clean/needs_review"),
  executiveSummary: z.string().min(1).describe("管理层一两句核心结论"),
  sections: z.array(rootChildRef).min(1).describe("报告主体组件列表"),
  verdictLabel: z.string().min(1).optional().describe("自定义结论徽标文案（可选，缺省时按 verdict 映射）"),
});

const ReportDocumentSpec = defineComponent({
  name: "ReportDocument",
  description: "DeepSonar 交互报告唯一合法根节点",
  props: OpenUIReportDocumentProps,
  component: () => null,
});

export const OPENUI_REPORT_COMPONENT_NAMES = [
  "ReportDocument",
  "Section",
  "MetricGrid",
  "Callout",
  "FindingTable",
  "AttackPath",
  "EvidenceMatrix",
  "RemediationChecklist",
  "MarkdownBlock",
] as const;

export const openuiReportLibrary = createLibrary({
  root: "ReportDocument",
  components: [
    ReportDocumentSpec,
    SectionSpec,
    MetricGridSpec,
    CalloutSpec,
    FindingTableSpec,
    AttackPathSpec,
    EvidenceMatrixSpec,
    RemediationChecklistSpec,
    MarkdownBlockSpec,
  ],
  componentGroups: [
    {
      name: "Report layout",
      components: ["ReportDocument", "Section", "MetricGrid", "Callout", "MarkdownBlock"],
      notes: ["根节点必须为 root = ReportDocument(...)。"],
    },
    {
      name: "Security evidence",
      components: ["FindingTable", "AttackPath", "EvidenceMatrix", "RemediationChecklist"],
      notes: ["所有 Finding ID、数量与口径必须逐字取自冻结输入 report-input.json。"],
    },
  ],
});

const OPENUI_REPORT_TASK_EXAMPLE = `root = ReportDocument("支付网关安全审计报告", "v1 · 覆盖 2 个接口域", "high", "确认 1 项高危 SSRF 漏洞，其余 0 项待人工确认。", [metrics, findingsSec, pathSec, fixSec])
metrics = MetricGrid([{label: "已确认漏洞", value: "1", tone: "danger"}, {label: "待人工确认", value: "0", tone: "neutral"}, {label: "未自动验证", value: "0", tone: "info"}])
findingsSec = Section("漏洞发现清单", "1 项", true, [findings])
findings = FindingTable("全量 Finding", [{id: "finding-id-1", title: "Webhook URL SSRF", severity: "high", verifyStatus: "confirmed", location: "POST /api/webhooks/test", summary: "可访问内网元数据服务"}])
pathSec = Section("攻击路径", "高危链路", true, [path1])
path1 = AttackPath("SSRF 读取实例元数据", "high", "finding-id-1", [{phase: "入口", title: "提交内网 Webhook 地址", detail: "服务端未校验目标 IP 归属。", evidenceRef: "finding-id-1"}])
fixSec = Section("修复建议", "P0", true, [fixes])
fixes = RemediationChecklist("优先修复项", [{priority: "p0", title: "增加出站 IP 黑名单", target: "POST /api/webhooks/test", action: "解析 DNS 后拦截回环与链路本地网段。", effort: "低", findingId: "finding-id-1"}])`;

const OPENUI_REPORT_FINDING_EXAMPLE = `root = ReportDocument("[high] Webhook URL SSRF", "Finding ID: finding-id-1 · v1", "high", "确认可通过 Webhook 探测接口访问内网元数据端点。", [metrics, pathSec, fixSec])
metrics = MetricGrid([{label: "严重度", value: "high", tone: "danger"}, {label: "验证状态", value: "confirmed", tone: "success"}, {label: "验证轮次", value: "1", tone: "info"}])
pathSec = Section("复现与攻击路径", "1 条链路", true, [path1])
path1 = AttackPath("SSRF 利用步骤", "high", "finding-id-1", [{phase: "入口", title: "构造回调请求", detail: "传入元数据地址触发服务端请求。", evidenceRef: "finding-id-1"}])
fixSec = Section("修复清单", "P0", true, [fixes])
fixes = RemediationChecklist("整改动作", [{priority: "p0", title: "拦截私有网段", target: "WebhookClient", action: "在建连阶段校验真实目标 IP。", effort: "低", findingId: "finding-id-1"}])`;

export function buildOpenUIReportPrompt(kind: "task_report" | "finding_report"): string {
  return openuiReportLibrary.prompt({
    preamble:
      kind === "finding_report"
        ? "你可以同时在 mark_job_done.openui 中输出单条 Finding 的只读交互报告（OpenUI Lang 语法）。"
        : "你可以同时在 mark_job_done.openui 中输出任务级只读交互报告（OpenUI Lang 语法）。",
    additionalRules: [
      `仅允许使用已注册组件：${OPENUI_REPORT_COMPONENT_NAMES.join("、")}。`,
      "根节点必须为 root = ReportDocument(...)，不得声明 Query/Mutation 或未注册组件。",
      "所有 Finding ID、数量、单位与口径必须与冻结 report-input.json 逐字一致，严禁编造。",
      "总 UTF-8 字节数不得超过 32768 字节。",
    ],
    examples: [kind === "finding_report" ? OPENUI_REPORT_FINDING_EXAMPLE : OPENUI_REPORT_TASK_EXAMPLE],
    toolCalls: false,
    bindings: false,
  });
}

export interface OpenUIReportValidationIssue {
  code: string;
  message: string;
  line?: number;
}

export type OpenUIReportValidationResult =
  | { ok: true; rootName: "ReportDocument" }
  | { ok: false; errors: OpenUIReportValidationIssue[] };

const reportParser = createParser(openuiReportLibrary.toJSONSchema());

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function collectNodeErrors(
  node: unknown,
  out: OpenUIReportValidationIssue[],
  depth = 0,
): void {
  if (depth > 24 || !node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectNodeErrors(item, out, depth + 1);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === "element" && typeof rec.typeName === "string") {
    const schema = COMPONENT_PROP_SCHEMAS.get(rec.typeName);
    if (!schema) {
      out.push({
        code: "unknown-component",
        message: `未注册组件 ${rec.typeName}。允许的组件：${OPENUI_REPORT_COMPONENT_NAMES.join("、")}`,
      });
    } else if (rec.typeName !== "ReportDocument" && rec.typeName !== "Section" && rec.props && typeof rec.props === "object") {
      const check = schema.safeParse(rec.props);
      if (!check.success) {
        for (const issue of check.error.issues.slice(0, 4)) {
          out.push({
            code: "props-invalid",
            message: `${rec.typeName}.${issue.path.join(".") || "props"}：${issue.message}`,
          });
        }
      }
    }
    if (rec.props && typeof rec.props === "object") {
      collectNodeErrors(rec.props, out, depth + 1);
    }
    return;
  }
  for (const val of Object.values(rec)) collectNodeErrors(val, out, depth + 1);
}

const COMPONENT_PROP_SCHEMAS = new Map<string, z.ZodType>([
  ["ReportDocument", OpenUIReportDocumentProps],
  ["Section", OpenUISectionProps],
  ["MetricGrid", OpenUIMetricGridProps],
  ["Callout", OpenUICalloutProps],
  ["FindingTable", OpenUIFindingTableProps],
  ["AttackPath", OpenUIAttackPathProps],
  ["EvidenceMatrix", OpenUIEvidenceMatrixProps],
  ["RemediationChecklist", OpenUIRemediationChecklistProps],
  ["MarkdownBlock", OpenUIMarkdownBlockProps],
]);

function mapParserErrors(errors: readonly ValidationError[] | undefined): OpenUIReportValidationIssue[] {
  if (!errors?.length) return [];
  return errors.map((err) => ({
    code: err.code || "parse-failed",
    message: err.statementId ? `[${err.statementId}] ${err.message}` : err.message,
  }));
}

export function validateOpenUIReportSource(source: string): OpenUIReportValidationResult {
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, errors: [{ code: "empty", message: "openui 正文为空，请提供有效的 OpenUI Lang 报告。" }] };
  }
  const bytes = utf8Length(trimmed);
  if (bytes > OPENUI_REPORT_MAX_BYTES) {
    return {
      ok: false,
      errors: [
        {
          code: "size-limit",
          message: `openui 长度 ${bytes} 字节超过上限 ${OPENUI_REPORT_MAX_BYTES} 字节，请精简章节内容后重交。`,
        },
      ],
    };
  }
  let parsed: ReturnType<typeof reportParser.parse>;
  try {
    parsed = reportParser.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      errors: [{ code: "parse-exception", message: err instanceof Error ? err.message : String(err) }],
    };
  }
  const errors: OpenUIReportValidationIssue[] = [];
  errors.push(...mapParserErrors(parsed.meta.errors));
  if (!parsed.root) {
    errors.push({ code: "no-root", message: "缺少合法根节点，必须以 root = ReportDocument(...) 开头。" });
  } else if (parsed.root.typeName !== "ReportDocument") {
    errors.push({
      code: "invalid-root",
      message: `根节点必须为 ReportDocument，当前为 ${parsed.root.typeName}。`,
    });
  } else {
    if (parsed.meta.incomplete) {
      errors.push({ code: "incomplete", message: "OpenUI Lang 语句不完整，请检查括号与引号是否闭合。" });
    }
    if (parsed.meta.unresolved.length > 0) {
      errors.push({
        code: "unresolved-ref",
        message: `存在未定义引用：${parsed.meta.unresolved.join("、")}。`,
      });
    }
    collectNodeErrors(parsed.root, errors);
  }
  if (errors.length > 0) return { ok: false, errors };
  const rootProps = parsed.root!.props ?? {};
  const rootScalarCheck = OpenUIReportDocumentProps.omit({ sections: true }).safeParse(rootProps);
  if (!rootScalarCheck.success) {
    return {
      ok: false,
      errors: rootScalarCheck.error.issues.slice(0, 8).map((issue) => ({
        code: "props-invalid",
        message: `ReportDocument.${issue.path.join(".") || "props"}：${issue.message}`,
      })),
    };
  }
  const sections = (rootProps as Record<string, unknown>).sections;
  if (!Array.isArray(sections) || sections.length === 0) {
    return {
      ok: false,
      errors: [{ code: "props-invalid", message: "ReportDocument.sections 必须为非空数组。" }],
    };
  }
  return { ok: true, rootName: "ReportDocument" };
}
