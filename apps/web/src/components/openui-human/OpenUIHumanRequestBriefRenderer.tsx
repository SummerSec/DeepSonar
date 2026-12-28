import type { HumanRequestGuidance } from "@deepsonar/shared-types";
import { createLibrary, defineComponent, Renderer, type OpenUIError } from "@openuidev/react-lang";
import { Component, useCallback, useMemo, useState, type ReactNode } from "react";
import { z } from "zod/v4";
import {
  buildHumanRequestBriefOpenUI,
  OpenUIHumanBriefBlockProps,
  OpenUIHumanBriefOptionsProps,
  OpenUIHumanRequestBriefProps,
  resolveHumanRequestBriefEyebrow,
  validateHumanRequestBriefOpenUISource,
} from "./human-request-brief-openui";

function BriefBlockView({ props }: { props: z.infer<typeof OpenUIHumanBriefBlockProps> }) {
  const accentColor =
    props.tone === "warn"
      ? "var(--badge-warn)"
      : props.tone === "info"
        ? "var(--accent)"
        : null;

  return (
    <div
      className={`openui-human-option rounded-xl border px-3.5 py-2.5 ${accentColor ? "border-l-[3px]" : ""}`}
      style={accentColor ? { borderLeftColor: accentColor } : undefined}
    >
      <div
        className="mb-1 text-[11px] font-semibold"
        style={{ color: accentColor ?? "var(--muted)" }}
      >
        {props.label}
      </div>
      <p className="whitespace-pre-wrap break-words text-[13px] leading-6 text-[var(--text)] [overflow-wrap:anywhere]">
        {props.body}
      </p>
    </div>
  );
}

function BriefOptionsView({ props }: { props: z.infer<typeof OpenUIHumanBriefOptionsProps> }) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-[11px] font-semibold text-[var(--accent)]">{props.label}</span>
        {props.lead && (
          <span className="text-[12px] text-[var(--muted)]">{props.lead}</span>
        )}
      </div>
      <div className="grid gap-1.5">
        {props.options.map((option) => (
          <div
            key={option.key}
            className="openui-human-option flex min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5"
          >
            <span
              className="mt-0.5 flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md border px-1 font-mono text-[11px] font-semibold"
              style={{
                color: "var(--accent)",
                borderColor: "color-mix(in srgb, var(--accent) 36%, transparent)",
                background: "color-mix(in srgb, var(--accent) 10%, transparent)",
              }}
            >
              {option.key}
            </span>
            <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[13px] leading-6 text-[var(--text)] [overflow-wrap:anywhere]">
              {option.text}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

const BriefBlockWebSpec = defineComponent({
  name: "BriefBlock",
  description: "只读的人工请求分区说明块",
  props: OpenUIHumanBriefBlockProps,
  component: ({ props }) => <BriefBlockView props={props} />,
});

const BriefOptionsWebSpec = defineComponent({
  name: "BriefOptions",
  description: "只读的结构化候选选项列表",
  props: OpenUIHumanBriefOptionsProps,
  component: ({ props }) => <BriefOptionsView props={props} />,
});

const HumanRequestBriefWebSpec = defineComponent({
  name: "HumanRequestBrief",
  description: "人工介入请求确定性只读 OpenUI 简报根节点",
  props: OpenUIHumanRequestBriefProps,
  component: ({ props, renderNode }) => (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <span
          className="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium"
          style={{
            color: "var(--muted)",
            borderColor: "var(--line)",
            background: "color-mix(in srgb, var(--panel-raised) 70%, transparent)",
          }}
        >
          {props.eyebrow}
        </span>
        <p className="whitespace-pre-wrap break-words text-[13px] font-semibold leading-6 text-[var(--text-strong)] [overflow-wrap:anywhere]">
          {props.question}
        </p>
      </div>
      {props.sections.length > 0 && (
        <div className="space-y-2.5">{renderNode(props.sections)}</div>
      )}
    </div>
  ),
});

export const openuiHumanRequestBriefWebLibrary = createLibrary({
  root: "HumanRequestBrief",
  components: [HumanRequestBriefWebSpec, BriefBlockWebSpec, BriefOptionsWebSpec],
});

function PlainTextBriefFallback({
  reason,
  guidance,
  subjectKind,
}: {
  reason: string;
  guidance: HumanRequestGuidance | null;
  subjectKind?: string | null;
}) {
  const eyebrow = resolveHumanRequestBriefEyebrow(subjectKind);
  return (
    <div className="space-y-2 text-[13px] leading-6 text-[var(--text)]">
      <div className="text-[10px] font-medium text-[var(--muted)]">{eyebrow}</div>
      {guidance ? (
        <>
          <p className="whitespace-pre-wrap break-words font-semibold text-[var(--text-strong)] [overflow-wrap:anywhere]">
            {guidance.question}
          </p>
          <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">请求方建议 · {guidance.required_action}</p>
          <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">建议回复方式 · {guidance.reply_instructions}</p>
          <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">回复后计划 · {guidance.after_reply}</p>
        </>
      ) : null}
      <p className="whitespace-pre-wrap break-words text-[var(--muted)] [overflow-wrap:anywhere]">
        请求原因 · {reason || "此请求没有提供原因正文。"}
      </p>
    </div>
  );
}

class HumanBriefBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/**
 * 纯只读 OpenUI 人工请求简报渲染器。
 * 严格零交互控件（不渲染 a / button / input / textarea / form），
 * 全部不可信文本均以纯 React 文本节点输出，不解析 HTML 或 Markdown 链接。
 */
export function OpenUIHumanRequestBriefRenderer({
  reason,
  guidance,
  subjectKind,
}: {
  reason: string;
  guidance: HumanRequestGuidance | null;
  subjectKind?: string | null;
}) {
  const [fatalError, setFatalError] = useState(false);

  const source = useMemo(
    () => buildHumanRequestBriefOpenUI({ reason, guidance, subjectKind }),
    [reason, guidance, subjectKind],
  );
  const validation = useMemo(() => validateHumanRequestBriefOpenUISource(source), [source]);

  const handleError = useCallback((errors: OpenUIError[]) => {
    const hasFatal = errors.some((err) => err.severity !== "warning");
    setFatalError(hasFatal);
  }, []);

  const fallback = (
    <PlainTextBriefFallback reason={reason} guidance={guidance} subjectKind={subjectKind} />
  );

  if (!validation.ok || fatalError) return fallback;

  return (
    <HumanBriefBoundary key={source} fallback={fallback}>
      <Renderer
        response={source}
        library={openuiHumanRequestBriefWebLibrary}
        onError={handleError}
      />
    </HumanBriefBoundary>
  );
}
