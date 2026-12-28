import { Sparkles, Target } from "kubai-icons-react";
import type React from "react";
import { TaskCountStepper } from "./ProjectGoalBarPanels";

export function GoalUnsetForm({
  projectActive,
  submitting,
  draft,
  taskCount,
  onDraftChange,
  onTaskCountChange,
  onSubmit,
}: {
  projectActive: boolean;
  submitting: boolean;
  draft: string;
  taskCount: number;
  onDraftChange: (next: string) => void;
  onTaskCountChange: (next: number) => void;
  onSubmit: (event?: React.FormEvent) => void;
}) {
  return (
    <form
      className="ds-goal-empty-form"
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          onSubmit();
        }
      }}
    >
      <div className="ds-goal-empty-input-row">
        <span className="ds-goal-empty-icon" aria-hidden="true">
          <Target size={16} trigger="none" />
        </span>
        <textarea
          className="ds-goal-inline-textarea"
          aria-label="项目目标"
          placeholder={projectActive ? "输入项目目标与达成标准，开启目标驱动…" : "项目已归档，无法设定新目标"}
          rows={2}
          value={draft}
          disabled={!projectActive || submitting}
          maxLength={4000}
          onChange={(e) => onDraftChange(e.target.value)}
        />
      </div>
      {projectActive && (
        <div className="ds-goal-empty-footer">
          <TaskCountStepper
            value={taskCount}
            disabled={submitting}
            onChange={onTaskCountChange}
          />
          <button
            type="submit"
            className="ds-goal-btn ds-goal-btn-primary"
            disabled={!draft.trim() || submitting}
          >
            <Sparkles size={14} trigger="auto" />
            设定目标并开启
          </button>
        </div>
      )}
    </form>
  );
}

export function GoalEditorForm({
  editorMode,
  text,
  taskCount,
  submitting,
  onTextChange,
  onTaskCountChange,
  onCancel,
  onSubmit,
}: {
  editorMode: "edit" | "new_round";
  text: string;
  taskCount: number;
  submitting: boolean;
  onTextChange: (next: string) => void;
  onTaskCountChange: (next: number) => void;
  onCancel: () => void;
  onSubmit: (event?: React.FormEvent) => void;
}) {
  return (
    <form
      className="ds-goal-editor"
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          onSubmit();
        }
      }}
    >
      <textarea
        className="ds-goal-textarea"
        aria-label={editorMode === "new_round" ? "新一轮项目目标" : "编辑项目目标"}
        placeholder={editorMode === "new_round" ? "输入下一轮项目目标…" : "更新当前项目目标…"}
        rows={3}
        maxLength={4000}
        value={text}
        disabled={submitting}
        onChange={(e) => onTextChange(e.target.value)}
      />
      <div className="ds-goal-editor-footer">
        <TaskCountStepper
          value={taskCount}
          disabled={submitting}
          onChange={onTaskCountChange}
        />
        <div className="ds-goal-editor-actions">
          <button
            type="button"
            className="ds-goal-btn ds-goal-btn-ghost"
            disabled={submitting}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="submit"
            className="ds-goal-btn ds-goal-btn-primary"
            disabled={!text.trim() || submitting}
          >
            {editorMode === "new_round" ? "开启并推进" : "保存并推进"}
          </button>
        </div>
      </div>
    </form>
  );
}
