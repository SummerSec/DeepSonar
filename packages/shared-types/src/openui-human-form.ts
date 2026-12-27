import {
  createLibrary,
  createParser,
  defineComponent,
  type ValidationError,
} from "@openuidev/lang-core";
import { z } from "zod/v4";

export const HUMAN_OPENUI_FORM_MAX_CHARS = 16_000;
export const HUMAN_OPENUI_FORM_MAX_NODES = 80;
export const HUMAN_OPENUI_FORM_MAX_DEPTH = 8;

const FIELD_NAME_RE = /^[a-z][a-z0-9_]*$/;
const REF_NAME_RE = /_(ref|id|name)$/;
const PLAINTEXT_CUE_RE =
  /(明文|plaintext|raw\s*(secret|key|token|password)|直接(填写|输入|粘贴)|粘贴.{0,6}(密钥|密码|令牌|token|key|secret))/i;
const SECRET_TERM_RE =
  /(\b(password|passwd|pwd|secret|api[_ -]?key|access[_ -]?token|private[_ -]?key|bearer|cookie|session[_ -]?token|auth[_ -]?token|token)\b|密码|私钥|口令|令牌|密钥|凭据值)/i;

const FieldNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(FIELD_NAME_RE, "字段名必须为小写字母开头的 snake_case");

export const OpenUIHumanRiskLevel = z.enum(["low", "medium", "high", "critical"]);
export type OpenUIHumanRiskLevel = z.infer<typeof OpenUIHumanRiskLevel>;

export const OpenUIHumanNoticeTone = z.enum(["info", "warn", "danger"]);
export type OpenUIHumanNoticeTone = z.infer<typeof OpenUIHumanNoticeTone>;

export const OpenUIHumanContextItemProps = z.object({
  label: z.string().trim().min(1).max(80),
  value: z.string().trim().min(1).max(500),
});

export const OpenUIHumanContextBriefProps = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  items: z.array(OpenUIHumanContextItemProps).min(1).max(12),
});

export const OpenUIHumanDecisionOptionProps = z.object({
  value: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(400).optional(),
  recommended: z.boolean().optional(),
});

export const OpenUIHumanDecisionChoiceProps = z.object({
  name: FieldNameSchema,
  label: z.string().trim().min(1).max(200),
  required: z.boolean().optional(),
  help: z.string().trim().min(1).max(500).optional(),
  options: z.array(OpenUIHumanDecisionOptionProps).min(2).max(10),
});

export const OpenUIHumanChecklistItemProps = z.object({
  value: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(200),
});

export const OpenUIHumanChecklistConfirmProps = z.object({
  name: FieldNameSchema,
  label: z.string().trim().min(1).max(200),
  required: z.boolean().optional(),
  help: z.string().trim().min(1).max(500).optional(),
  items: z.array(OpenUIHumanChecklistItemProps).min(1).max(12),
});

export const OpenUIHumanTextInputProps = z.object({
  name: FieldNameSchema,
  label: z.string().trim().min(1).max(200),
  required: z.boolean().optional(),
  placeholder: z.string().trim().max(240).optional(),
  multiline: z.boolean().optional(),
  maxLength: z.number().int().min(1).max(2000).optional(),
});

export const OpenUIHumanRiskNoticeProps = z.object({
  tone: OpenUIHumanNoticeTone,
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(1000),
});

const ContextBriefSpec = defineComponent({
  name: "ContextBrief",
  description: "展示只读的上下文摘要键值清单",
  props: OpenUIHumanContextBriefProps,
  component: () => null,
});

const DecisionChoiceSpec = defineComponent({
  name: "DecisionChoice",
  description: "单选决策项，供人工选择处理方案",
  props: OpenUIHumanDecisionChoiceProps,
  component: () => null,
});

const ChecklistConfirmSpec = defineComponent({
  name: "ChecklistConfirm",
  description: "多选确认清单，供人工勾选已核实条件",
  props: OpenUIHumanChecklistConfirmProps,
  component: () => null,
});

const TextInputSpec = defineComponent({
  name: "TextInput",
  description: "文本或受管引用输入项（禁止要求明文密钥或密码）",
  props: OpenUIHumanTextInputProps,
  component: () => null,
});

const RiskNoticeSpec = defineComponent({
  name: "RiskNotice",
  description: "风险或权限边界提示条",
  props: OpenUIHumanRiskNoticeProps,
  component: () => null,
});

const formItemRef = z.union([
  ContextBriefSpec.ref,
  DecisionChoiceSpec.ref,
  ChecklistConfirmSpec.ref,
  TextInputSpec.ref,
  RiskNoticeSpec.ref,
]);

export const OpenUIHumanInterventionFormProps = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(1000),
  riskLevel: OpenUIHumanRiskLevel,
  items: z.array(formItemRef).min(1).max(24),
});

const InterventionFormSpec = defineComponent({
  name: "InterventionForm",
  description: "DeepSonar 人工介入结构化表单唯一合法根节点",
  props: OpenUIHumanInterventionFormProps,
  component: () => null,
});

export const OPENUI_HUMAN_FORM_COMPONENT_NAMES = [
  "InterventionForm",
  "ContextBrief",
  "DecisionChoice",
  "ChecklistConfirm",
  "TextInput",
  "RiskNotice",
] as const;

export const openuiHumanFormLibrary = createLibrary({
  root: "InterventionForm",
  components: [
    InterventionFormSpec,
    ContextBriefSpec,
    DecisionChoiceSpec,
    ChecklistConfirmSpec,
    TextInputSpec,
    RiskNoticeSpec,
  ],
  componentGroups: [
    {
      name: "Human intervention form",
      components: [...OPENUI_HUMAN_FORM_COMPONENT_NAMES],
      notes: [
        "根节点必须为 root = InterventionForm(...)。",
        "至少包含 1 个交互字段（DecisionChoice / ChecklistConfirm / TextInput）。",
        "禁止要求用户输入明文密码、私钥、Token 或 API Key；只允许受管引用字段（*_ref / *_id / *_name）。",
      ],
    },
  ],
});

const HUMAN_FORM_COMPONENT_SCHEMAS = new Map<string, z.ZodType>([
  ["InterventionForm", OpenUIHumanInterventionFormProps],
  ["ContextBrief", OpenUIHumanContextBriefProps],
  ["DecisionChoice", OpenUIHumanDecisionChoiceProps],
  ["ChecklistConfirm", OpenUIHumanChecklistConfirmProps],
  ["TextInput", OpenUIHumanTextInputProps],
  ["RiskNotice", OpenUIHumanRiskNoticeProps],
]);

export interface HumanOpenUIFormValidationIssue {
  code: string;
  message: string;
}

export type HumanOpenUIFormField =
  | {
      kind: "decision";
      name: string;
      label: string;
      required: boolean;
      options: Array<{ value: string; label: string }>;
    }
  | {
      kind: "checklist";
      name: string;
      label: string;
      required: boolean;
      items: Array<{ value: string; label: string }>;
    }
  | {
      kind: "text";
      name: string;
      label: string;
      required: boolean;
      maxLength: number;
    };

export type HumanOpenUIFormValues = Record<string, string | string[]>;

export type HumanOpenUIFormValidationResult =
  | { ok: true; rootName: "InterventionForm"; nodeCount: number; fields: HumanOpenUIFormField[] }
  | { ok: false; errors: HumanOpenUIFormValidationIssue[] };

const humanFormParser = createParser(openuiHumanFormLibrary.toJSONSchema());

function mapHumanFormParserErrors(
  errors: readonly ValidationError[] | undefined,
): HumanOpenUIFormValidationIssue[] {
  if (!errors?.length) return [];
  return errors.map((err) => ({
    code: err.code || "parse-failed",
    message: err.statementId ? `[${err.statementId}] ${err.message}` : err.message,
  }));
}

function isPlaintextSecretPrompt(props: {
  name: string;
  label: string;
  placeholder?: string;
}): boolean {
  const combined = `${props.label} ${props.placeholder ?? ""}`;
  if (PLAINTEXT_CUE_RE.test(combined)) return true;
  if (REF_NAME_RE.test(props.name)) return false;
  return SECRET_TERM_RE.test(`${props.name} ${combined}`);
}

interface WalkState {
  nodeCount: number;
  seenNames: Set<string>;
  fields: HumanOpenUIFormField[];
  errors: HumanOpenUIFormValidationIssue[];
}

function walkHumanFormNode(node: unknown, depth: number, state: WalkState): void {
  if (!node || typeof node !== "object") return;
  if (depth > HUMAN_OPENUI_FORM_MAX_DEPTH) {
    state.errors.push({
      code: "depth-limit",
      message: `表单嵌套深度超过上限 ${HUMAN_OPENUI_FORM_MAX_DEPTH}。`,
    });
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) walkHumanFormNode(item, depth, state);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type !== "element" || typeof rec.typeName !== "string") {
    for (const val of Object.values(rec)) walkHumanFormNode(val, depth, state);
    return;
  }

  state.nodeCount += 1;
  if (state.nodeCount > HUMAN_OPENUI_FORM_MAX_NODES) {
    state.errors.push({
      code: "node-limit",
      message: `表单节点数超过上限 ${HUMAN_OPENUI_FORM_MAX_NODES}。`,
    });
    return;
  }

  const schema = HUMAN_FORM_COMPONENT_SCHEMAS.get(rec.typeName);
  if (!schema) {
    state.errors.push({
      code: "unknown-component",
      message: `未注册组件 ${rec.typeName}。允许的组件：${OPENUI_HUMAN_FORM_COMPONENT_NAMES.join("、")}`,
    });
    return;
  }

  const props = (rec.props && typeof rec.props === "object" ? rec.props : {}) as Record<string, unknown>;

  if (rec.typeName === "InterventionForm") {
    const scalar = OpenUIHumanInterventionFormProps.omit({ items: true }).safeParse(props);
    if (!scalar.success) {
      for (const issue of scalar.error.issues.slice(0, 6)) {
        state.errors.push({
          code: "props-invalid",
          message: `InterventionForm.${issue.path.join(".") || "props"}：${issue.message}`,
        });
      }
    }
    if (!Array.isArray(props.items) || props.items.length === 0) {
      state.errors.push({
        code: "props-invalid",
        message: "InterventionForm.items 必须为非空数组。",
      });
      return;
    }
    if (props.items.length > 24) {
      state.errors.push({
        code: "props-invalid",
        message: "InterventionForm.items 最多支持 24 项。",
      });
    }
    for (const child of props.items) walkHumanFormNode(child, depth + 1, state);
    return;
  }

  const parsed = schema.safeParse(props);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 4)) {
      state.errors.push({
        code: "props-invalid",
        message: `${rec.typeName}.${issue.path.join(".") || "props"}：${issue.message}`,
      });
    }
    return;
  }

  if (rec.typeName === "DecisionChoice") {
    const data = parsed.data as z.infer<typeof OpenUIHumanDecisionChoiceProps>;
    if (state.seenNames.has(data.name)) {
      state.errors.push({ code: "duplicate-field", message: `重复的字段名：${data.name}` });
      return;
    }
    state.seenNames.add(data.name);
    state.fields.push({
      kind: "decision",
      name: data.name,
      label: data.label,
      required: data.required === true,
      options: data.options.map((opt) => ({ value: opt.value, label: opt.label })),
    });
    return;
  }

  if (rec.typeName === "ChecklistConfirm") {
    const data = parsed.data as z.infer<typeof OpenUIHumanChecklistConfirmProps>;
    if (state.seenNames.has(data.name)) {
      state.errors.push({ code: "duplicate-field", message: `重复的字段名：${data.name}` });
      return;
    }
    state.seenNames.add(data.name);
    state.fields.push({
      kind: "checklist",
      name: data.name,
      label: data.label,
      required: data.required === true,
      items: data.items.map((item) => ({ value: item.value, label: item.label })),
    });
    return;
  }

  if (rec.typeName === "TextInput") {
    const data = parsed.data as z.infer<typeof OpenUIHumanTextInputProps>;
    if (state.seenNames.has(data.name)) {
      state.errors.push({ code: "duplicate-field", message: `重复的字段名：${data.name}` });
      return;
    }
    if (isPlaintextSecretPrompt(data)) {
      state.errors.push({
        code: "secret-input-forbidden",
        message: `TextInput(${data.name}) 不得收集明文密码、私钥或令牌。请改用受管引用字段（以 _ref / _id / _name 结尾）。`,
      });
      return;
    }
    state.seenNames.add(data.name);
    state.fields.push({
      kind: "text",
      name: data.name,
      label: data.label,
      required: data.required === true,
      maxLength: data.maxLength ?? 500,
    });
  }
}

export function validateHumanOpenUIFormSource(source: string): HumanOpenUIFormValidationResult {
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, errors: [{ code: "empty", message: "openui_form 不能为空。" }] };
  }
  if (trimmed.length > HUMAN_OPENUI_FORM_MAX_CHARS) {
    return {
      ok: false,
      errors: [
        {
          code: "size-limit",
          message: `openui_form 长度 ${trimmed.length} 字符超过上限 ${HUMAN_OPENUI_FORM_MAX_CHARS} 字符。`,
        },
      ],
    };
  }
  let parsed: ReturnType<typeof humanFormParser.parse>;
  try {
    parsed = humanFormParser.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      errors: [{ code: "parse-exception", message: err instanceof Error ? err.message : String(err) }],
    };
  }

  const errors = mapHumanFormParserErrors(parsed.meta.errors);
  if (parsed.meta.incomplete) {
    errors.push({ code: "incomplete", message: "OpenUI 表单语句不完整，请检查括号与引号是否闭合。" });
  }
  if (parsed.meta.unresolved.length > 0) {
    errors.push({
      code: "unresolved-ref",
      message: `存在未定义引用：${parsed.meta.unresolved.join("、")}。`,
    });
  }
  if (!parsed.root) {
    errors.push({ code: "no-root", message: "缺少合法根节点，必须以 root = InterventionForm(...) 开头。" });
    return { ok: false, errors };
  }
  if (parsed.root.typeName !== "InterventionForm") {
    errors.push({
      code: "invalid-root",
      message: `根节点必须为 InterventionForm，当前为 ${parsed.root.typeName}。`,
    });
    return { ok: false, errors };
  }

  const state: WalkState = {
    nodeCount: 0,
    seenNames: new Set(),
    fields: [],
    errors,
  };
  walkHumanFormNode(parsed.root, 0, state);

  if (state.errors.length === 0 && state.fields.length === 0) {
    state.errors.push({
      code: "no-interactive-field",
      message: "InterventionForm 至少需要包含 1 个交互字段（DecisionChoice / ChecklistConfirm / TextInput）。",
    });
  }

  if (state.errors.length > 0) {
    return { ok: false, errors: state.errors };
  }
  return {
    ok: true,
    rootName: "InterventionForm",
    nodeCount: state.nodeCount,
    fields: state.fields,
  };
}

export function extractHumanOpenUIFormFields(source: string): HumanOpenUIFormField[] {
  const result = validateHumanOpenUIFormSource(source);
  return result.ok ? result.fields : [];
}

export function missingRequiredHumanFormFields(
  fields: readonly HumanOpenUIFormField[],
  values: HumanOpenUIFormValues,
): HumanOpenUIFormField[] {
  return fields.filter((field) => {
    if (!field.required) return false;
    const raw = values[field.name];
    if (field.kind === "checklist") {
      return !Array.isArray(raw) || raw.length === 0;
    }
    return typeof raw !== "string" || raw.trim().length === 0;
  });
}

export function hasAnyHumanFormInput(
  fields: readonly HumanOpenUIFormField[],
  values: HumanOpenUIFormValues,
): boolean {
  return fields.some((field) => {
    const raw = values[field.name];
    if (field.kind === "checklist") {
      return Array.isArray(raw) && raw.length > 0;
    }
    return typeof raw === "string" && raw.trim().length > 0;
  });
}

export function formatHumanOpenUIFormReply(
  fields: readonly HumanOpenUIFormField[],
  values: HumanOpenUIFormValues,
): string {
  const lines: string[] = [];
  for (const field of fields) {
    const raw = values[field.name];
    if (field.kind === "decision") {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const option = field.options.find((item) => item.value === raw);
      const display = option ? `${option.label}（${option.value}）` : raw.trim();
      lines.push(`- ${field.label}：${display}`);
      continue;
    }
    if (field.kind === "checklist") {
      if (!Array.isArray(raw) || raw.length === 0) continue;
      const labels = raw.map((val) => field.items.find((item) => item.value === val)?.label ?? val);
      lines.push(`- ${field.label}：${labels.join("、")}`);
      continue;
    }
    if (typeof raw === "string" && raw.trim()) {
      lines.push(`- ${field.label}：${raw.trim()}`);
    }
  }
  if (lines.length === 0) return "";
  return `【结构化人工回复】\n${lines.join("\n")}`;
}
