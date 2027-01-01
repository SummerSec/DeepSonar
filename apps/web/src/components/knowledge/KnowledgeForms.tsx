import { useState } from "react";
import { SkillBundleEditor } from "./SkillBundleEditor";
import { SearchableSelect } from "../../SearchableSelect";
import type { EditDraft } from "../../pages/useProjectKnowledgeMaintenance";

const CONTENT_BYTE_LIMIT = 12288;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export interface KnowledgeCreateFormProps {
  scope: "project" | "global";
  boundProjectName?: string | null;
  showProjectPicker: boolean;
  createProjectId: string;
  onSkillSaved: (itemId: string) => void;
  projectOptions: ReadonlyArray<{ value: string; label: string; hint?: string }>;
  onChangeCreateProject: (value: string) => void;
  draftTitle: string;
  onChangeTitle: (value: string) => void;
  draftKeywords: string;
  onChangeKeywords: (value: string) => void;
  draftContent: string;
  onChangeContent: (value: string) => void;
  draftKey: string;
  busy: boolean;
  formError?: string | null;
  submitError?: string | null;
  onSubmit: () => void;
  onCancel: () => void;
}

export function KnowledgeCreateForm({
  scope,
  boundProjectName,
  showProjectPicker,
  createProjectId,
  onSkillSaved,
  projectOptions,
  onChangeCreateProject,
  draftTitle,
  onChangeTitle,
  draftKeywords,
  onChangeKeywords,
  draftContent,
  onChangeContent,
  draftKey,
  busy,
  formError,
  submitError,
  onSubmit,
  onCancel,
}: KnowledgeCreateFormProps) {
  const [skill, setSkill] = useState(false);
  const bytes = utf8Bytes(draftContent);
  const overLimit = bytes > CONTENT_BYTE_LIMIT;

  return (
    <section aria-label="新建知识表单" className="ds-surface shrink-0">
      <div className="ds-surface-head">
        <h3 className="ds-surface-title">{skill ? "新建 Skill" : "新建记忆条目"}</h3>
        <button type="button" className="kb-btn" disabled={busy} onClick={() => setSkill(!skill)}>{skill ? "改为记忆" : "改为 Skill"}</button>
        <span className="ds-surface-meta">写入后立即生效，后续修订保留完整版本历史</span>
      </div>
      <div className="ds-surface-body kb-form-grid">
        {scope === "global" && (
          showProjectPicker ? (
            <div className="kb-form-field">
              <span className="kb-form-label">归属项目</span>
              <SearchableSelect
                ariaLabel="归属项目"
                value={createProjectId}
                onChange={onChangeCreateProject}
                placeholder="选择归属项目"
                options={projectOptions}
              />
            </div>
          ) : (
            <p className="ds-field-hint">
              归属项目：{boundProjectName ?? "当前项目"}（已按当前筛选自动绑定）
            </p>
          )
        )}

        {skill ? <>
          {createProjectId ? <SkillBundleEditor key={createProjectId} projectId={createProjectId}
            onSaved={result => onSkillSaved(result.item_ref)} /> : <p className="ds-field-hint">先选择归属项目</p>}
          <button type="button" className="kb-btn" onClick={onCancel}>收起</button>
        </> : <>
        <label className="kb-form-field">
          <span className="kb-form-label">
            <span>标题</span>
            <span className="kb-form-label-hint">必填，用于检索与目录扫描</span>
          </span>
          <input
            aria-label="知识标题"
            value={draftTitle}
            onChange={(event) => onChangeTitle(event.target.value)}
            placeholder="例如：Nginx 反向代理透传 X-Forwarded-For 边界"
            className="ds-input"
          />
        </label>

        <label className="kb-form-field">
          <span className="kb-form-label">
            <span>关键词标签</span>
            <span className="kb-form-label-hint">可选；逗号或空格分隔，支持 sw:软件:版本</span>
          </span>
          <input
            aria-label="知识标签"
            value={draftKeywords}
            onChange={(event) => onChangeKeywords(event.target.value)}
            placeholder="例如：auth, proxy, sw:nginx:1.25"
            className="ds-input"
          />
        </label>

        <label className="kb-form-field">
          <span className="kb-form-label">
            <span>正文</span>
            <span className={`kb-form-label-hint ${overLimit ? "text-[var(--badge-failed)]" : ""}`}>
              {bytes} / {CONTENT_BYTE_LIMIT} 字节
            </span>
          </span>
          <textarea
            aria-label="知识正文"
            value={draftContent}
            rows={5}
            onChange={(event) => onChangeContent(event.target.value)}
            placeholder="写清触发条件、结论、操作边界与适用范围（≤12288 字节）"
            className="ds-input ds-input-mono ds-textarea"
          />
        </label>

        {formError && <p role="alert" className="ds-field-error">{formError}</p>}
        {submitError && <p role="alert" className="ds-field-error">{submitError}</p>}

        <div className="kb-form-actions">
          <span className="ds-field-hint font-mono">逻辑键由系统生成：{draftKey}</span>
          <div className="kb-form-actions-right">
            <button type="button" className="kb-btn" onClick={onCancel}>
              收起
            </button>
            <button
              type="button"
              className="ds-primary-btn"
              disabled={busy || !draftTitle.trim() || overLimit}
              onClick={onSubmit}
            >
              {busy ? "提交中…" : "提交新建"}
            </button>
          </div>
        </div>
        </>}
      </div>
    </section>
  );
}

export interface KnowledgeEditFormProps {
  draft: EditDraft;
  busy: boolean;
  onChange: (next: EditDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function KnowledgeEditForm({
  draft,
  busy,
  onChange,
  onSubmit,
  onCancel,
}: KnowledgeEditFormProps) {
  const bytes = utf8Bytes(draft.content);
  const overLimit = bytes > CONTENT_BYTE_LIMIT;

  return (
    <div className="kb-form-grid rounded-2xl border border-[var(--line)] bg-[var(--surface-tint)] p-4">
      <p className="ds-field-hint">
        正在编辑 v{draft.expectedVersion} 的草稿；切换到其他条目或版本会作废这份草稿。
      </p>

      <label className="kb-form-field">
        <span className="kb-form-label">标题</span>
        <input
          aria-label="编辑标题"
          value={draft.title}
          onChange={(event) => onChange({ ...draft, title: event.target.value })}
          className="ds-input"
        />
      </label>

      <label className="kb-form-field">
        <span className="kb-form-label">
          <span>关键词标签</span>
          <span className="kb-form-label-hint">逗号或空格分隔；清空即移除全部标签</span>
        </span>
        <input
          aria-label="编辑标签"
          value={draft.keywords ?? ""}
          onChange={(event) => onChange({ ...draft, keywords: event.target.value })}
          placeholder="例如：auth, sw:nginx:1.25"
          className="ds-input"
        />
      </label>

      <label className="kb-form-field">
        <span className="kb-form-label">
          <span>正文</span>
          <span className={`kb-form-label-hint ${overLimit ? "text-[var(--badge-failed)]" : ""}`}>
            {bytes} / {CONTENT_BYTE_LIMIT} 字节
          </span>
        </span>
        <textarea
          aria-label="编辑正文"
          value={draft.content}
          rows={7}
          onChange={(event) => onChange({ ...draft, content: event.target.value })}
          className="ds-input ds-input-mono ds-textarea"
        />
      </label>

      <label className="kb-form-field">
        <span className="kb-form-label">修订原因</span>
        <input
          aria-label="修订原因"
          value={draft.reason ?? ""}
          placeholder="修订原因（可选）"
          onChange={(event) => onChange({ ...draft, reason: event.target.value })}
          className="ds-input"
        />
      </label>

      <div className="kb-form-actions">
        <span className="ds-field-hint">保存后生成新版本，历史版本正文保持不变。</span>
        <div className="kb-form-actions-right">
          <button type="button" className="kb-btn" onClick={onCancel}>
            取消编辑
          </button>
          <button
            type="button"
            className="ds-primary-btn"
            disabled={busy || !draft.title.trim() || overLimit}
            onClick={onSubmit}
          >
            {busy ? "保存中…" : `保存为新版本（v${draft.expectedVersion + 1}）`}
          </button>
        </div>
      </div>
    </div>
  );
}
