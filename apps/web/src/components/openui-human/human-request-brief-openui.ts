import {
  createLibrary,
  createParser,
  defineComponent,
} from "@openuidev/react-lang";
import type { HumanRequestGuidance } from "@deepsonar/shared-types";
import { z } from "zod/v4";
import { openuiQuote, serializeOpenUIObject } from "../openui-report/openui-lang-encode";

const MAX_BRIEF_FIELD_CHARS = 4_000;
const MAX_BRIEF_SECTIONS = 8;
const MAX_BRIEF_OPTIONS = 10;
const MIN_OPTION_BODY_CHARS = 4;

const SUBJECT_LABELS: Record<string, string> = {
  credential: "凭据配置",
  authorization: "授权确认",
  high_risk_action: "高风险操作确认",
  business_decision: "业务决定",
};

export const OpenUIHumanBriefTone = z.enum(["neutral", "info", "warn"]);
export type OpenUIHumanBriefTone = z.infer<typeof OpenUIHumanBriefTone>;

export const OpenUIHumanBriefOptionProps = z.object({
  key: z.string().trim().min(1).max(16),
  text: z.string().trim().min(1).max(MAX_BRIEF_FIELD_CHARS),
});

export const OpenUIHumanBriefBlockProps = z.object({
  label: z.string().trim().min(1).max(60),
  tone: OpenUIHumanBriefTone,
  body: z.string().trim().min(1).max(MAX_BRIEF_FIELD_CHARS),
});

export const OpenUIHumanBriefOptionsProps = z.object({
  label: z.string().trim().min(1).max(60),
  lead: z.string().trim().max(400).optional(),
  options: z.array(OpenUIHumanBriefOptionProps).min(2).max(MAX_BRIEF_OPTIONS),
});

const BriefBlockSpec = defineComponent({
  name: "BriefBlock",
  description: "只读的人工请求分区说明块",
  props: OpenUIHumanBriefBlockProps,
  component: () => null,
});

const BriefOptionsSpec = defineComponent({
  name: "BriefOptions",
  description: "只读的结构化候选选项列表",
  props: OpenUIHumanBriefOptionsProps,
  component: () => null,
});

const sectionRef = z.union([BriefBlockSpec.ref, BriefOptionsSpec.ref]);

export const OpenUIHumanRequestBriefProps = z.object({
  eyebrow: z.string().trim().min(1).max(80),
  question: z.string().trim().min(1).max(MAX_BRIEF_FIELD_CHARS),
  sections: z.array(sectionRef).max(MAX_BRIEF_SECTIONS),
});

const HumanRequestBriefSpec = defineComponent({
  name: "HumanRequestBrief",
  description: "人工介入请求确定性只读 OpenUI 简报根节点",
  props: OpenUIHumanRequestBriefProps,
  component: () => null,
});

export const OPENUI_HUMAN_REQUEST_BRIEF_COMPONENTS = [
  "HumanRequestBrief",
  "BriefBlock",
  "BriefOptions",
] as const;

export const openuiHumanRequestBriefLibrary = createLibrary({
  root: "HumanRequestBrief",
  components: [HumanRequestBriefSpec, BriefBlockSpec, BriefOptionsSpec],
});

const briefParser = createParser(openuiHumanRequestBriefLibrary.toJSONSchema());

export interface ParsedStructuredOptions {
  lead: string;
  options: Array<{ key: string; text: string }>;
}

interface RawOptionMarker {
  key: string;
  markerStart: number;
  contentStart: number;
}

function collectSequentialMarkers(
  text: string,
  pattern: RegExp,
  sequence: readonly string[],
): RawOptionMarker[] {
  const candidates: RawOptionMarker[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const key = match[1]!;
    const full = match[0];
    const keyOffset = full.indexOf(key);
    if (keyOffset < 0) continue;
    candidates.push({
      key,
      markerStart: match.index + keyOffset,
      contentStart: match.index + full.length,
    });
  }

  const startIdx = candidates.findIndex((item) => item.key === sequence[0]);
  if (startIdx < 0) return [];

  const chosen: RawOptionMarker[] = [candidates[startIdx]!];
  for (let i = startIdx + 1; i < candidates.length && chosen.length < sequence.length; i += 1) {
    const expected = sequence[chosen.length];
    if (candidates[i]!.key === expected) {
      chosen.push(candidates[i]!);
    }
  }
  return chosen.length >= 2 ? chosen : [];
}

function buildParsedOptions(text: string, markers: readonly RawOptionMarker[]): ParsedStructuredOptions | null {
  if (markers.length < 2 || markers.length > MAX_BRIEF_OPTIONS) return null;
  const lead = text
    .slice(0, markers[0]!.markerStart)
    .trim()
    .replace(/[：:；;\s]+$/u, "")
    .trim();
  if (lead.length > 400) return null;

  const options: Array<{ key: string; text: string }> = [];
  for (let i = 0; i < markers.length; i += 1) {
    const current = markers[i]!;
    const end = i + 1 < markers.length ? markers[i + 1]!.markerStart : text.length;
    const rawBody = text.slice(current.contentStart, end).trim();
    const cleanedBody = i + 1 < markers.length
      ? rawBody.replace(/[；;\s]+$/u, "").trim()
      : rawBody;
    if (cleanedBody.length < MIN_OPTION_BODY_CHARS || cleanedBody.length > MAX_BRIEF_FIELD_CHARS) {
      return null;
    }
    options.push({ key: current.key, text: cleanedBody });
  }
  return { lead, options };
}

const LETTER_SEQUENCE = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"] as const;
const DIGIT_SEQUENCE = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

/**
 * 识别连续递增的「A) ...；B) ...」或「1) ...；2) ...」选项清单。
 * 未命中连续两项或单条过短时返回 null，保留原段落完整展示。
 */
export function parseStructuredOptions(text: string): ParsedStructuredOptions | null {
  const source = text.trim();
  if (!source) return null;

  const letterMarkers = collectSequentialMarkers(
    source,
    /(?:^|[\s：:；;。])([A-Z])[)）、.](?!\w)\s*/g,
    LETTER_SEQUENCE,
  );
  const fromLetters = buildParsedOptions(source, letterMarkers);
  if (fromLetters) return fromLetters;

  const digitMarkers = collectSequentialMarkers(
    source,
    /(?:^|[\s：:；;。])([1-9])[)）、.](?!\w)\s*/g,
    DIGIT_SEQUENCE,
  );
  return buildParsedOptions(source, digitMarkers);
}

export function resolveHumanRequestBriefEyebrow(subjectKind?: string | null): string {
  const label = (subjectKind && SUBJECT_LABELS[subjectKind]) || "人工请求";
  return `${label} · 未经核验`;
}

export interface HumanRequestBriefInput {
  reason: string;
  guidance: HumanRequestGuidance | null;
  subjectKind?: string | null;
}

/**
 * 将人工请求的必填四字段 guidance 与 reason 确定性投影为只读 OpenUI Lang。
 * 该输出仅包含纯文本与结构化容器，不包含任何可点击链接或表单交互控件。
 */
export function buildHumanRequestBriefOpenUI({
  reason,
  guidance,
  subjectKind,
}: HumanRequestBriefInput): string {
  const eyebrow = resolveHumanRequestBriefEyebrow(subjectKind);
  const trimmedReason = reason.trim();

  if (!guidance) {
    const fallbackQuestion = trimmedReason || "此请求没有提供原因正文。";
    return `root = HumanRequestBrief(${openuiQuote(eyebrow)}, ${openuiQuote(fallbackQuestion)}, [])`;
  }

  const lines: string[] = [];
  const sectionRefs: string[] = [];

  const question = guidance.question.trim() || trimmedReason || "此请求没有提供问题正文。";
  const requiredAction = guidance.required_action.trim();
  if (requiredAction) {
    const parsedOptions = parseStructuredOptions(requiredAction);
    if (parsedOptions) {
      const optionExprs = parsedOptions.options.map((opt) =>
        serializeOpenUIObject([
          ["key", openuiQuote(opt.key)],
          ["text", openuiQuote(opt.text)],
        ]),
      );
      const leadExpr = parsedOptions.lead ? openuiQuote(parsedOptions.lead) : '""';
      lines.push(
        `sec_action = BriefOptions(${openuiQuote("请求方建议")}, ${leadExpr}, [${optionExprs.join(", ")}])`,
      );
      sectionRefs.push("sec_action");
    } else {
      lines.push(
        `sec_action = BriefBlock(${openuiQuote("请求方建议")}, "info", ${openuiQuote(requiredAction)})`,
      );
      sectionRefs.push("sec_action");
    }
  }

  const replyInstructions = guidance.reply_instructions.trim();
  if (replyInstructions) {
    lines.push(
      `sec_reply = BriefBlock(${openuiQuote("建议回复方式")}, "warn", ${openuiQuote(replyInstructions)})`,
    );
    sectionRefs.push("sec_reply");
  }

  const afterReply = guidance.after_reply.trim();
  if (afterReply) {
    lines.push(
      `sec_after = BriefBlock(${openuiQuote("回复后计划")}, "neutral", ${openuiQuote(afterReply)})`,
    );
    sectionRefs.push("sec_after");
  }

  if (trimmedReason && trimmedReason !== question) {
    lines.push(
      `sec_reason = BriefBlock(${openuiQuote("请求原因")}, "neutral", ${openuiQuote(trimmedReason)})`,
    );
    sectionRefs.push("sec_reason");
  }

  return [
    `root = HumanRequestBrief(${openuiQuote(eyebrow)}, ${openuiQuote(question)}, [${sectionRefs.join(", ")}])`,
    ...lines,
  ].join("\n");
}

export interface BriefValidationIssue {
  code: string;
  message: string;
}

export type BriefValidationResult =
  | { ok: true; rootName: "HumanRequestBrief" }
  | { ok: false; errors: BriefValidationIssue[] };

function mapParserErrors(
  errors: ReadonlyArray<{ code?: string; message: string; statementId?: string }> | undefined,
): BriefValidationIssue[] {
  if (!errors?.length) return [];
  return errors.map((err) => ({
    code: err.code || "parse-failed",
    message: err.statementId ? `[${err.statementId}] ${err.message}` : err.message,
  }));
}

export function validateHumanRequestBriefOpenUISource(source: string): BriefValidationResult {
  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: false, errors: [{ code: "empty", message: "brief 不能为空。" }] };
  }
  let parsed: ReturnType<typeof briefParser.parse>;
  try {
    parsed = briefParser.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      errors: [{ code: "parse-exception", message: err instanceof Error ? err.message : String(err) }],
    };
  }
  const errors = mapParserErrors(parsed.meta.errors);
  if (parsed.meta.incomplete) {
    errors.push({ code: "incomplete", message: "OpenUI 简报语句不完整。" });
  }
  if (parsed.meta.unresolved.length > 0) {
    errors.push({
      code: "unresolved-ref",
      message: `存在未定义引用：${parsed.meta.unresolved.join("、")}。`,
    });
  }
  if (!parsed.root || parsed.root.typeName !== "HumanRequestBrief") {
    errors.push({ code: "invalid-root", message: "根节点必须为 HumanRequestBrief。" });
    return { ok: false, errors };
  }
  const rootCheck = OpenUIHumanRequestBriefProps.omit({ sections: true }).safeParse(parsed.root.props);
  if (!rootCheck.success) {
    for (const issue of rootCheck.error.issues.slice(0, 4)) {
      errors.push({ code: "props-invalid", message: issue.message });
    }
  }
  const sections = (parsed.root.props as Record<string, unknown>)?.sections;
  if (!Array.isArray(sections) || sections.length > MAX_BRIEF_SECTIONS) {
    errors.push({ code: "props-invalid", message: "sections 必须为有界数组。" });
  } else {
    for (const sec of sections) {
      if (!sec || typeof sec !== "object") continue;
      const rec = sec as Record<string, unknown>;
      if (rec.typeName === "BriefBlock") {
        const check = OpenUIHumanBriefBlockProps.safeParse(rec.props);
        if (!check.success) errors.push({ code: "props-invalid", message: check.error.issues[0]?.message ?? "BriefBlock 无效。" });
      } else if (rec.typeName === "BriefOptions") {
        const check = OpenUIHumanBriefOptionsProps.safeParse(rec.props);
        if (!check.success) errors.push({ code: "props-invalid", message: check.error.issues[0]?.message ?? "BriefOptions 无效。" });
      } else {
        errors.push({ code: "unknown-component", message: `未注册组件：${String(rec.typeName)}` });
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, rootName: "HumanRequestBrief" };
}
