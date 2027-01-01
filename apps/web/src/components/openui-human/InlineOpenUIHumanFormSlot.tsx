import {
  validateHumanOpenUIFormSource,
  type HumanOpenUIFormValues,
} from "@deepsonar/shared-types";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { SlidingTabPill } from "../interactions/ActionPrimitives";
import {
  OpenUIHumanFormRenderer,
  type HumanFormDraftState,
} from "./OpenUIHumanFormRenderer";

/** 转为普通消息后仅剩文本编辑器。保留两份不同输入，已同步的正文只出现一次。 */
export function ordinaryDraftBody(text: string, formatted: string): string {
  if (!formatted.trim() || text.includes(formatted.trim())) return text;
  return text.trim() ? `${text}\n\n${formatted}` : formatted;
}

export const EMPTY_HUMAN_FORM_DRAFT: HumanFormDraftState = {
  formattedBody: "",
  missingRequired: [],
  hasInput: false,
};

export interface UseInlineOpenUIHumanFormOptions {
  /** 当宿主需要提前读取 formValues / formDraft（如群聊版本锁护栏）时传入外部 state。 */
  values?: HumanOpenUIFormValues;
  setValues?: Dispatch<SetStateAction<HumanOpenUIFormValues>>;
  draft?: HumanFormDraftState;
  setDraft?: Dispatch<SetStateAction<HumanFormDraftState>>;
}

/**
 * 管理内联 OpenUI 人工介入表单的校验、降级与草稿状态。
 * 仅在 resetKey 变化或显式调用 resetForm() 时清空用户已填值，
 * 请求变更 / 护栏阻断期间绝不静默丢弃草稿。
 */
export function useInlineOpenUIHumanForm(
  rawOpenUIForm: string | null | undefined,
  resetKey: string,
  options?: UseInlineOpenUIHumanFormOptions,
) {
  const [internalValues, setInternalValues] = useState<HumanOpenUIFormValues>({});
  const [internalDraft, setInternalDraft] = useState<HumanFormDraftState>(EMPTY_HUMAN_FORM_DRAFT);
  const [composerMode, setComposerMode] = useState<"form" | "text">("form");
  const [formInvalid, setFormInvalid] = useState(false);
  const [showFormValidation, setShowFormValidation] = useState(false);

  const formValues = options?.values ?? internalValues;
  const setFormValues = options?.setValues ?? setInternalValues;
  const formDraft = options?.draft ?? internalDraft;
  const setFormDraft = options?.setDraft ?? setInternalDraft;

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setFormValues({});
    setFormDraft(EMPTY_HUMAN_FORM_DRAFT);
    setComposerMode("form");
    setFormInvalid(false);
    setShowFormValidation(false);
  }, [resetKey, setFormDraft, setFormValues]);

  const validOpenUIForm = useMemo(() => {
    if (!rawOpenUIForm) return null;
    return validateHumanOpenUIFormSource(rawOpenUIForm).ok ? rawOpenUIForm : null;
  }, [rawOpenUIForm]);

  useEffect(() => {
    setFormInvalid(false);
  }, [rawOpenUIForm]);

  const hasValidOpenUIForm = Boolean(validOpenUIForm && !formInvalid);
  const activeComposerMode: "form" | "text" = hasValidOpenUIForm ? composerMode : "text";

  const handleFormDraftChange = useCallback(
    (next: HumanFormDraftState) => {
      setFormDraft(next);
    },
    [setFormDraft],
  );

  const handleFormInvalid = useCallback(() => {
    setFormInvalid(true);
    setComposerMode("text");
  }, []);

  const resetForm = useCallback(() => {
    setFormValues({});
    setFormDraft(EMPTY_HUMAN_FORM_DRAFT);
    setComposerMode("form");
    setFormInvalid(false);
    setShowFormValidation(false);
  }, [setFormDraft, setFormValues]);

  return {
    validOpenUIForm,
    hasValidOpenUIForm,
    activeComposerMode,
    setComposerMode,
    formValues,
    setFormValues,
    formDraft,
    showFormValidation,
    setShowFormValidation,
    handleFormDraftChange,
    handleFormInvalid,
    resetForm,
  };
}

/** 胶囊双模式切换：结构化表单 / 自由文本。 */
export function InlineOpenUIHumanFormSwitch({
  mode,
  disabled = false,
  onSelectForm,
  onSelectText,
  ariaLabel = "回复编辑模式",
}: {
  mode: "form" | "text";
  disabled?: boolean;
  onSelectForm: () => void;
  onSelectText: () => void;
  ariaLabel?: string;
}) {
  const layoutId = useId();
  return (
    <div
      className="inline-flex self-start items-center gap-0.5 rounded-full border p-0.5"
      role="tablist"
      aria-label={ariaLabel}
      data-glass="thin"
      style={{ borderColor: "var(--line)" }}
    >
      <button
        type="button"
        role="tab"
        aria-selected={mode === "form"}
        disabled={disabled}
        onClick={onSelectForm}
        className={`relative rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
          mode === "form" ? "text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"
        }`}
      >
        {mode === "form" && <SlidingTabPill layoutId={`openui-human-mode-${layoutId}`} />}
        <span className="relative z-10">结构化表单</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "text"}
        disabled={disabled}
        onClick={onSelectText}
        className={`relative rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
          mode === "text" ? "text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"
        }`}
      >
        {mode === "text" && <SlidingTabPill layoutId={`openui-human-mode-${layoutId}`} />}
        <span className="relative z-10">自由文本</span>
      </button>
    </div>
  );
}

/** 限制最大高度的内联结构化表单滚动容器，防止长表单把底部发送操作栏顶出视口。 */
export function InlineOpenUIHumanFormBody({
  source,
  disabled,
  showValidation,
  values,
  onValuesChange,
  onDraftChange,
  onInvalid,
}: {
  source: string;
  disabled: boolean;
  showValidation: boolean;
  values: HumanOpenUIFormValues;
  onValuesChange: Dispatch<SetStateAction<HumanOpenUIFormValues>>;
  onDraftChange: (draft: HumanFormDraftState) => void;
  onInvalid: () => void;
}) {
  return (
    <div className="ds-pi-composer-openui max-h-[42vh] overflow-y-auto pr-0.5">
      <OpenUIHumanFormRenderer
        source={source}
        disabled={disabled}
        showValidation={showValidation}
        values={values}
        onValuesChange={onValuesChange}
        onDraftChange={onDraftChange}
        onInvalid={onInvalid}
      />
    </div>
  );
}
