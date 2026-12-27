import {
  OpenUIHumanChecklistConfirmProps,
  OpenUIHumanContextBriefProps,
  OpenUIHumanDecisionChoiceProps,
  OpenUIHumanInterventionFormProps,
  OpenUIHumanRiskNoticeProps,
  OpenUIHumanTextInputProps,
  type HumanOpenUIFormValues,
} from "@deepsonar/shared-types";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { CircleCheck, Info, ShieldAlert, TriangleAlert } from "kubai-icons-react";
import { createContext, useContext, useId } from "react";
import { z } from "zod/v4";

export interface HumanFormContextValue {
  values: HumanOpenUIFormValues;
  setFieldValue: (name: string, value: string | string[]) => void;
  readOnly: boolean;
  disabled: boolean;
  showValidation: boolean;
}

const DEFAULT_CONTEXT: HumanFormContextValue = {
  values: {},
  setFieldValue: () => undefined,
  readOnly: true,
  disabled: false,
  showValidation: false,
};

export const HumanFormContext = createContext<HumanFormContextValue>(DEFAULT_CONTEXT);

const RISK_META: Record<string, { label: string; color: string }> = {
  critical: { label: "严重风险", color: "var(--badge-err, #f87171)" },
  high: { label: "高危风险", color: "var(--badge-err, #f87171)" },
  medium: { label: "中危风险", color: "var(--badge-warn, #fbbf24)" },
  low: { label: "低危风险", color: "var(--accent)" },
};

const NOTICE_COLOR: Record<string, string> = {
  danger: "var(--badge-err, #f87171)",
  warn: "var(--badge-warn, #fbbf24)",
  info: "var(--accent)",
};

function ContextBriefView({ props }: { props: z.infer<typeof OpenUIHumanContextBriefProps> }) {
  return (
    <div className="openui-human-option rounded-xl border p-3">
      {props.title && (
        <div className="mb-2 text-[11px] font-semibold" style={{ color: "var(--muted)" }}>
          {props.title}
        </div>
      )}
      <dl className="grid gap-1.5 text-[12px] sm:grid-cols-2">
        {props.items.map((item, idx) => (
          <div key={`${item.label}-${idx}`} className="min-w-0">
            <dt className="text-[11px]" style={{ color: "var(--muted)" }}>
              {item.label}
            </dt>
            <dd className="break-words font-medium" style={{ color: "var(--text)" }}>
              {item.value}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function RiskNoticeView({ props }: { props: z.infer<typeof OpenUIHumanRiskNoticeProps> }) {
  const color = NOTICE_COLOR[props.tone] ?? "var(--accent)";
  const Icon = props.tone === "danger" ? ShieldAlert : props.tone === "warn" ? TriangleAlert : Info;
  return (
    <div
      className="flex items-start gap-2.5 rounded-xl border px-3 py-2.5 text-[12px]"
      style={{
        borderColor: `color-mix(in srgb, ${color} 36%, var(--glass-card-border))`,
        background: `color-mix(in srgb, ${color} 9%, transparent)`,
      }}
    >
      <Icon size={15} trigger="none" className="mt-0.5 shrink-0" style={{ color }} />
      <div className="min-w-0 space-y-0.5">
        <div className="font-semibold" style={{ color }}>
          {props.title}
        </div>
        <p className="leading-5" style={{ color: "var(--text)" }}>
          {props.body}
        </p>
      </div>
    </div>
  );
}

function DecisionChoiceView({ props }: { props: z.infer<typeof OpenUIHumanDecisionChoiceProps> }) {
  const { values, setFieldValue, readOnly, disabled, showValidation } = useContext(HumanFormContext);
  const groupId = useId();
  const current = typeof values[props.name] === "string" ? (values[props.name] as string) : "";
  const missing = showValidation && props.required === true && !current.trim();

  return (
    <div className="space-y-1.5" role="radiogroup" aria-labelledby={`${groupId}-label`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span id={`${groupId}-label`} className="text-[12px] font-semibold" style={{ color: "var(--text)" }}>
          {props.label}
        </span>
        {props.required && (
          <span className="font-mono text-[10px]" style={{ color: "var(--badge-warn, #fbbf24)" }}>
            必填
          </span>
        )}
      </div>
      {props.help && (
        <p className="text-[11px] leading-4" style={{ color: "var(--muted)" }}>
          {props.help}
        </p>
      )}
      <div className="grid gap-1.5">
        {props.options.map((option) => {
          const selected = current === option.value;
          const body = (
            <div className="flex min-w-0 items-start gap-2.5">
              <span
                aria-hidden="true"
                className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border"
                style={{
                  borderColor: selected ? "var(--accent)" : "var(--line-strong)",
                  background: selected ? "color-mix(in srgb, var(--accent) 18%, transparent)" : "transparent",
                }}
              >
                {selected && (
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ background: "var(--accent)" }}
                  />
                )}
              </span>
              <div className="min-w-0 flex-1 text-left">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[12px] font-medium" style={{ color: "var(--text)" }}>
                    {option.label}
                  </span>
                  {option.recommended && (
                    <span
                      className="rounded-full px-1.5 py-0.5 font-mono text-[10px]"
                      style={{
                        color: "var(--accent)",
                        background: "color-mix(in srgb, var(--accent) 12%, transparent)",
                      }}
                    >
                      推荐
                    </span>
                  )}
                </div>
                {option.description && (
                  <p className="mt-0.5 text-[11px] leading-4" style={{ color: "var(--muted)" }}>
                    {option.description}
                  </p>
                )}
              </div>
            </div>
          );

          if (readOnly) {
            return (
              <div
                key={option.value}
                aria-disabled="true"
                className={`openui-human-option rounded-xl border px-3 py-2 opacity-90 ${selected ? "is-selected" : ""}`}
              >
                {body}
              </div>
            );
          }

          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => setFieldValue(props.name, option.value)}
              className={`openui-human-option w-full rounded-xl border px-3 py-2 transition-colors disabled:opacity-50 ${
                selected ? "is-selected" : ""
              }`}
            >
              {body}
            </button>
          );
        })}
      </div>
      {missing && (
        <p role="alert" className="text-[11px]" style={{ color: "var(--badge-err, #f87171)" }}>
          请选择「{props.label}」
        </p>
      )}
    </div>
  );
}

function ChecklistConfirmView({ props }: { props: z.infer<typeof OpenUIHumanChecklistConfirmProps> }) {
  const { values, setFieldValue, readOnly, disabled, showValidation } = useContext(HumanFormContext);
  const groupId = useId();
  const selectedList = Array.isArray(values[props.name]) ? (values[props.name] as string[]) : [];
  const selectedSet = new Set(selectedList);
  const missing = showValidation && props.required === true && selectedList.length === 0;

  const toggle = (value: string) => {
    const next = selectedSet.has(value)
      ? selectedList.filter((item) => item !== value)
      : [...selectedList, value];
    setFieldValue(props.name, next);
  };

  return (
    <div className="space-y-1.5" role="group" aria-labelledby={`${groupId}-label`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span id={`${groupId}-label`} className="text-[12px] font-semibold" style={{ color: "var(--text)" }}>
          {props.label}
        </span>
        {props.required && (
          <span className="font-mono text-[10px]" style={{ color: "var(--badge-warn, #fbbf24)" }}>
            至少选 1 项
          </span>
        )}
      </div>
      {props.help && (
        <p className="text-[11px] leading-4" style={{ color: "var(--muted)" }}>
          {props.help}
        </p>
      )}
      <div className="grid gap-1.5">
        {props.items.map((item) => {
          const checked = selectedSet.has(item.value);
          const content = (
            <div className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden="true"
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded border"
                style={{
                  borderColor: checked ? "var(--accent)" : "var(--line-strong)",
                  background: checked ? "color-mix(in srgb, var(--accent) 18%, transparent)" : "transparent",
                }}
              >
                {checked && <CircleCheck size={12} trigger="none" style={{ color: "var(--accent)" }} />}
              </span>
              <span className="text-[12px]" style={{ color: "var(--text)" }}>
                {item.label}
              </span>
            </div>
          );

          if (readOnly) {
            return (
              <div
                key={item.value}
                aria-disabled="true"
                className={`openui-human-option rounded-xl border px-3 py-2 opacity-90 ${checked ? "is-selected" : ""}`}
              >
                {content}
              </div>
            );
          }

          return (
            <label
              key={item.value}
              className={`openui-human-option flex cursor-pointer items-center rounded-xl border px-3 py-2 transition-colors ${
                checked ? "is-selected" : ""
              } ${disabled ? "opacity-50" : ""}`}
            >
              <input
                type="checkbox"
                className="sr-only"
                checked={checked}
                disabled={disabled}
                onChange={() => toggle(item.value)}
              />
              {content}
            </label>
          );
        })}
      </div>
      {missing && (
        <p role="alert" className="text-[11px]" style={{ color: "var(--badge-err, #f87171)" }}>
          请勾选「{props.label}」
        </p>
      )}
    </div>
  );
}

function TextInputView({ props }: { props: z.infer<typeof OpenUIHumanTextInputProps> }) {
  const { values, setFieldValue, readOnly, disabled, showValidation } = useContext(HumanFormContext);
  const inputId = useId();
  const value = typeof values[props.name] === "string" ? (values[props.name] as string) : "";
  const maxLength = props.maxLength ?? 500;
  const missing = showValidation && props.required === true && !value.trim();

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={inputId} className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: "var(--text)" }}>
          <span>{props.label}</span>
          {props.required && (
            <span className="font-mono text-[10px]" style={{ color: "var(--badge-warn, #fbbf24)" }}>
              必填
            </span>
          )}
        </label>
        {!readOnly && (
          <span className="font-mono text-[10px]" style={{ color: "var(--muted)" }}>
            {value.length} / {maxLength}
          </span>
        )}
      </div>
      {readOnly ? (
        <div className="openui-human-option rounded-xl border px-3 py-2 text-[12px]" style={{ color: "var(--muted)" }}>
          {value || props.placeholder || "待填写受管引用或说明（只读预览）"}
        </div>
      ) : props.multiline ? (
        <textarea
          id={inputId}
          value={value}
          disabled={disabled}
          maxLength={maxLength}
          rows={3}
          placeholder={props.placeholder ?? "请填写说明，请勿粘贴明文密钥。"}
          onChange={(event) => setFieldValue(props.name, event.target.value)}
          className="openui-human-option block w-full rounded-xl border px-3 py-2 text-[12px] outline-none focus:border-[var(--accent)]"
          style={{ color: "var(--text)" }}
        />
      ) : (
        <input
          id={inputId}
          type="text"
          value={value}
          disabled={disabled}
          maxLength={maxLength}
          placeholder={props.placeholder ?? "例如受管引用 ID，请勿粘贴明文密钥。"}
          onChange={(event) => setFieldValue(props.name, event.target.value)}
          className="openui-human-option block w-full rounded-xl border px-3 py-2 text-[12px] outline-none focus:border-[var(--accent)]"
          style={{ color: "var(--text)" }}
        />
      )}
      {missing && (
        <p role="alert" className="text-[11px]" style={{ color: "var(--badge-err, #f87171)" }}>
          请填写「{props.label}」
        </p>
      )}
    </div>
  );
}

const ContextBriefWebSpec = defineComponent({
  name: "ContextBrief",
  description: "展示只读的上下文摘要键值清单",
  props: OpenUIHumanContextBriefProps,
  component: ({ props }) => <ContextBriefView props={props} />,
});

const RiskNoticeWebSpec = defineComponent({
  name: "RiskNotice",
  description: "风险或权限边界提示条",
  props: OpenUIHumanRiskNoticeProps,
  component: ({ props }) => <RiskNoticeView props={props} />,
});

const DecisionChoiceWebSpec = defineComponent({
  name: "DecisionChoice",
  description: "单选决策项",
  props: OpenUIHumanDecisionChoiceProps,
  component: ({ props }) => <DecisionChoiceView props={props} />,
});

const ChecklistConfirmWebSpec = defineComponent({
  name: "ChecklistConfirm",
  description: "多选确认清单",
  props: OpenUIHumanChecklistConfirmProps,
  component: ({ props }) => <ChecklistConfirmView props={props} />,
});

const TextInputWebSpec = defineComponent({
  name: "TextInput",
  description: "文本或受管引用输入项",
  props: OpenUIHumanTextInputProps,
  component: ({ props }) => <TextInputView props={props} />,
});

const InterventionFormWebSpec = defineComponent({
  name: "InterventionForm",
  description: "DeepSonar 人工介入结构化表单根节点",
  props: OpenUIHumanInterventionFormProps,
  component: ({ props, renderNode }) => {
    const risk = RISK_META[props.riskLevel] ?? RISK_META.medium;
    return (
      <div className="openui-human-card space-y-3 rounded-2xl border p-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium"
              style={{
                color: risk.color,
                borderColor: `color-mix(in srgb, ${risk.color} 38%, transparent)`,
                background: `color-mix(in srgb, ${risk.color} 10%, transparent)`,
              }}
            >
              {risk.label}
            </span>
            <h4 className="text-[13px] font-semibold" style={{ color: "var(--text)" }}>
              {props.title}
            </h4>
          </div>
          <p className="text-[12px] leading-5" style={{ color: "var(--muted)" }}>
            {props.summary}
          </p>
        </div>
        <div className="space-y-3">{renderNode(props.items)}</div>
      </div>
    );
  },
});

export const openuiHumanFormWebLibrary = createLibrary({
  root: "InterventionForm",
  components: [
    InterventionFormWebSpec,
    ContextBriefWebSpec,
    DecisionChoiceWebSpec,
    ChecklistConfirmWebSpec,
    TextInputWebSpec,
    RiskNoticeWebSpec,
  ],
});
