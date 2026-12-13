import { CaretRight } from "@phosphor-icons/react";
import { normalizeTaskContract, TASK_CONTRACT_TEMPLATES, type TaskContract, type TaskOutcomeSpec, type TaskContractTemplateId } from "@deepsonar/shared-types";
import { outcomeModeNotes, parseTaskContractDraft, taskFeedbackItems, type TaskContractFeedback } from "../task-contract-editor";

export function TaskContractFeedbackView({ feedback }: { feedback: TaskContractFeedback }) {
  const items = taskFeedbackItems(feedback);
  if (!items.length) return null;
  return (
    <div className="ds-inline-warn" role="status">
      <p className="m-0 font-medium">任务条件反馈（结构化检查，不代表已验证目标环境）：</p>
      <ul className="m-0 list-disc pl-5">
        {items.map((item, index) => (
          <li key={`${item.code}-${item.path}-${index}`}>
            <code>{item.path}</code>：{item.message} {item.suggestion}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** All new templates start with the general task goal, never inferred program rules. */
export function taskContractTemplateDraft(id: TaskContractTemplateId): string {
  return JSON.stringify(normalizeTaskContract({
    schema_version: 1,
    template_id: id,
    template_version: TASK_CONTRACT_TEMPLATES[id].version,
    outcome: { mode: "task_defined" },
  }), null, 2);
}

/** Choosing a mode declares intent, never supplies or verifies program rules. */
export function taskContractWithOutcomeMode(contract: TaskContract, mode?: TaskOutcomeSpec["mode"]): string {
  const { outcome, ...rest } = contract;
  return JSON.stringify(normalizeTaskContract({
    ...rest,
    ...(mode === "task_defined" ? { outcome: { mode } } : mode === "bounty_submission"
      ? { outcome: outcome?.mode === mode ? outcome : { mode, rules_status: "unknown" } } : {}),
  }), null, 2);
}

/** One optional editor shared by full task creation and quick start. */
export function TaskContractEditor({ value, onChange, disabled = false }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const parsed = parseTaskContractDraft(value);
  const modeNotes = outcomeModeNotes(parsed.contract?.outcome);
  return (
    <details className="ds-inline-disclosure">
      <summary>
        <CaretRight size={13} className="ds-inline-disclosure-caret" aria-hidden="true" />
        <span>任务契约（JSON，可选）</span>
      </summary>
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2" aria-label="任务规格模板">
          {Object.entries(TASK_CONTRACT_TEMPLATES).map(([id, template]) => (
            <button
              key={id}
              type="button"
              disabled={disabled || Boolean(value.trim())}
              className="ds-chip-btn"
              onClick={() => onChange(taskContractTemplateDraft(id as TaskContractTemplateId))}
            >
              {template.label}
            </button>
          ))}
          {value && (
            <button
              type="button"
              disabled={disabled}
              className="ds-field-link"
              onClick={() => onChange("")}
            >
              清空契约
            </button>
          )}
        </div>
        {parsed.contract && (
          <fieldset className="ds-field m-0 border-0 p-0">
            <legend className="ds-field-meta px-0">成果模式</legend>
            <div className="ds-segmented" role="radiogroup" aria-label="成果模式">
              {([
                { mode: undefined, label: "未指定" },
                { mode: "task_defined", label: "任务自定" },
                { mode: "bounty_submission", label: "赏金提交" },
              ] as const).map(({ mode, label }) => (
                <button
                  key={mode ?? "unspecified"}
                  type="button"
                  role="radio"
                  aria-checked={parsed.contract?.outcome?.mode === mode}
                  disabled={disabled}
                  className="ds-segmented-btn"
                  onClick={() => onChange(taskContractWithOutcomeMode(parsed.contract!, mode))}
                >
                  {label}
                </button>
              ))}
            </div>
            {modeNotes.bounty && <p className="ds-field-hint">{modeNotes.bounty}</p>}
            {modeNotes.loss && <p className="ds-field-warn">{modeNotes.loss}</p>}
            {parsed.contract.outcome?.mode === "bounty_submission" && parsed.contract.outcome.rules_status === "unknown" && (
              <p className="ds-field-warn" role="status">
                成果规则未知：当前仅可观察与补证。
              </p>
            )}
          </fieldset>
        )}
        {parsed.contract && (
          <details className="ds-field-hint">
            <summary className="cursor-pointer font-medium">验收建议</summary>
            <ul className="mt-1.5 list-disc pl-5">
              {TASK_CONTRACT_TEMPLATES[parsed.contract.template_id].acceptance_suggestions.map((suggestion) => (
                <li key={suggestion}>{suggestion}</li>
              ))}
            </ul>
          </details>
        )}
        <label className="ds-field">
          <span className="ds-field-meta">任务契约 JSON</span>
          <textarea
            value={value}
            onChange={(event) => onChange(event.target.value)}
            disabled={disabled}
            rows={8}
            maxLength={30000}
            spellCheck={false}
            className="theme-input-surface ds-input ds-input-mono"
            placeholder="留空按自由文本创建"
          />
        </label>
        {parsed.error && <p role="alert" className="ds-field-error">{parsed.error}</p>}
        <TaskContractFeedbackView feedback={{ task_contract_warnings: parsed.warnings }} />
      </div>
    </details>
  );
}
