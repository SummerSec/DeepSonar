import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { CreateAutomationRuleBody, PatchAutomationRuleBody } from "@deepsonar/shared-types";
import type { AutomationRuleItem } from "../../delivery-automation-api";
import { PrimaryButton, SecondaryButton } from "../../ui";
import { Trigger, Conditions } from "./RuleTrigger";
import { RuleTask, Advanced, advancedSummary, variableLabel } from "./RuleTask";
import {
  activeFilter, eventScope, eventText, fileEvent, initEditor, readTime, ruleBody, scheduleText,
  taskLabel, windowLabel, type Editor,
} from "./rule-editor";


interface Props {
  projectId: string;
  initialRule?: AutomationRuleItem | null;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (body: CreateAutomationRuleBody | PatchAutomationRuleBody, id: string | null) => Promise<void>;
}

function scopeError(d: Editor) {
  if (d.kind !== "event") return;
  const { scope } = eventScope(d);
  const filter = activeFilter(d);
  if (scope === "exact" && !filter.object_key) return "请指定要监听的对象，或明确选择全部范围。";
  if (scope === "prefix" && !filter.logical_key_prefix) return "请填写标识开头。";
  if (scope === "combined" && !Object.keys(filter).length) return "请设置至少一个过滤条件，或明确选择全部范围。";
}

function requirements(d: Editor) {
  if (d.pre === "none") return "无额外材料要求";
  if (d.pre === "external_probe") return "通过外部检查「" + (d.probe || "待填写") + "」";
  const files = [...d.keys, ...d.ids];
  return files.length ? "需备齐 " + files.length + " 份材料，缺少时跳过本次创建" : "尚未指定材料";
}

function Preview({ draft: d, rule }: { draft: Editor; rule?: AutomationRuleItem | null }) {
  const scheduled = d.kind === "schedule";
  const when = scheduled ? scheduleText(d.cron, d.zone)
    : scopeError(d) ? "监听条件待补充" : eventText(d.event, activeFilter(d));
  const template = d.template;
  const variables = template.title_template + " " + template.content_template;
  const missing = !scheduled && variables.includes("{{schedule_slot}}");
  return <aside className="ar-preview" aria-label="规则预览">
    <h3 className="da-surface-title">规则预览</h3>
    <strong>{when}</strong>
    <p>满足条件后，尝试创建一个{taskLabel(template)}。</p>
    <div className="ar-title">{template.title_template.replace(/\{\{([a-z0-9_]+)\}\}/gi, (_, key) =>
      key === "rule_name" && d.name.trim() ? d.name.trim() : "〈" + variableLabel(key) + "〉") || "待填写任务标题"}</div>
    {variables.includes("{{") && <small>{missing ? "事件触发没有计划触发时间。" : ""}变量在触发时替换，未提供的值可能为空。</small>}
    <dl>
      <dt>前置条件</dt><dd>{requirements(d)}</dd>
      <dt>重复处理</dt><dd>{d.dedupe === "per_rule" ? "按规则独立去重" : "跨规则按交付单元去重"}</dd>
      <dt>数量限制</dt><dd>滚动 {windowLabel(d.window)}内最多 {d.cap || "—"} 个</dd>
      <dt>连续触发</dt><dd>{d.chain ? "最多 " + (d.depth || "—") + " 层" : "不允许"}</dd>
      {scheduled && <><dt>错过时间</dt><dd>{d.grace === "0" ? "过点跳过" : "允许延迟 " + (d.grace || "—") + " 秒"}</dd></>}
    </dl>
    <small>{!rule ? "创建后立即启用。" : rule.enabled ? "保存后保持启用。" : "保存后仍为停用状态。"}
      预览不会创建任务，实际创建仍需通过权限和资源检查。</small>
  </aside>;
}

function Section({ title, step, children, error }: { title: string; step: number; children: ReactNode; error?: string }) {
  return <section className="ar-section" aria-label={title}>
    <h3><span aria-hidden="true">{step}</span>{title}</h3>
    {children}
    {error && <p role="alert" tabIndex={-1} className="ar-warning" data-invalid>{error}</p>}
  </section>;
}

export function ProjectAutomationRuleForm({ projectId, initialRule, submitting, onCancel, onSubmit }: Props) {
  const [draft, setDraft] = useState(() => initEditor(initialRule));
  const [showDescription, setShowDescription] = useState(Boolean(initialRule?.description));
  const [advanced, setAdvanced] = useState(false);
  const update = (fields: Partial<Editor>) => setDraft(d => ({ ...d, ...fields }));
  const props = { draft, update };
  const form = useRef<HTMLFormElement>(null);
  const [failure, setFailure] = useState("");
  const busy = useRef(false);
  const { name, description, template, kind, event, pre, ids, keys } = draft;
  const filter = activeFilter(draft);
  const schedule = readTime(draft.cron);
  const suggested = kind === "schedule" ? (schedule?.frequency ?? "定时") + "材料核对"
    : event === fileEvent ? (filter.object_key || "共享文件") + "更新后核对"
      : event === "project_task.blocked" ? "任务受阻后核对" : "任务完成后核对";
  const missing = pre === "required_shared_assets" && !keys.length && !ids.length;
  const mismatch = kind === "event" && filter.logical_key_prefix && filter.object_key
    && !filter.object_key.startsWith(filter.logical_key_prefix);
  const contract = template.task_contract;
  const taskError = (!initialRule && !contract.targets.length) || contract.targets.some(v => !v.trim()) ? "请填写核对对象。"
    : (!initialRule && !contract.acceptance.length) || contract.acceptance.some(v => !v.trim()) ? "请填写验收标准。"
    : !template.title_template.trim() || !template.content_template.trim() ? "请填写任务标题和说明。"
    : template.title_template.length > 200 || template.content_template.length > 16000 ? "标题或说明超过长度限制。" : undefined;

  useEffect(() => {
    form.current?.querySelector("input")?.focus();
    form.current?.scrollIntoView?.({ block: "start" });
  }, []);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const node = e.currentTarget;
    if (busy.current || submitting) return;
    const invalid = node.querySelector<HTMLElement>("[data-invalid], :invalid:not(fieldset)");
    if (invalid) {
      if (invalid.closest("details")) setAdvanced(true);
      window.requestAnimationFrame(() => {
        invalid.focus();
        if (invalid instanceof HTMLInputElement || invalid instanceof HTMLTextAreaElement) invalid.reportValidity();
      });
      return;
    }
    busy.current = true;
    setFailure("");
    try {
      await onSubmit(ruleBody(draft, initialRule), initialRule?.id ?? null);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      busy.current = false;
    }
  }

  return <form ref={form} noValidate onSubmit={submit} className="ds-surface ar-editor" aria-label="触发规则配置表单">
    <div className="da-surface-header">
      <h2 className="da-surface-title">{initialRule ? "编辑自动触发规则" : "新建自动触发规则"}</h2>
      <button className="ar-link" type="button" disabled={submitting} onClick={onCancel}>取消编辑</button>
    </div>
    <div className="ar-layout">
      <div className="ar-fields">
        <div className="ar-section">
          <label className="da-field">规则名称
            <input className="da-input" placeholder="请输入一个方便识别的名称" maxLength={120}
              required pattern=".*\S.*" title="请填写规则名称" value={name} onChange={e => update({ name: e.target.value })} />
          </label>
          {!name && <button type="button" className="ar-link"
            onClick={() => update({ name: suggested.slice(0, 120) })}>使用建议名称「{suggested.slice(0, 120)}」</button>}
          <details open={showDescription} onToggle={e => setShowDescription(e.currentTarget.open)}>
            <summary>{description ? "规则说明" : "添加规则说明（可选）"}</summary>
            <textarea className="da-textarea" aria-label="规则说明" maxLength={2000} rows={2}
              value={description} onChange={e => update({ description: e.target.value })} />
          </details>
        </div>
        <Section step={1} title="什么时候触发？" error={scopeError(draft)}>
          <Trigger {...props} projectId={projectId} editing={Boolean(initialRule)} />
          {mismatch && <p role="alert" className="ar-warning">精确标识与前缀需要同时满足，当前组合无法匹配。</p>}
        </Section>
        <Section step={2} title="触发前需要满足什么条件？" error={missing ? "请至少添加一份必须准备好的文件。" : undefined}>
          <Conditions {...props} projectId={projectId} />
        </Section>
        <Section step={3} title="创建什么任务？" error={taskError}>
          <RuleTask {...props} />
        </Section>
        <details className="ar-advanced" open={advanced} onToggle={e => setAdvanced(e.currentTarget.open)}>
          <summary>高级设置 <small>{advancedSummary(draft)}</small></summary>
          <div className="ar-stack"><Advanced {...props} /></div>
        </details>
      </div>
      <Preview draft={draft} rule={initialRule} />
    </div>
    {failure && <div className="da-alert-banner" role="alert">保存失败：{failure}</div>}
    <div className="ar-footer">
      <SecondaryButton type="button" disabled={submitting} onClick={onCancel}>取消</SecondaryButton>
      <PrimaryButton type="submit" disabled={submitting}>{submitting ? "保存中…" : initialRule ? "保存修改" : "创建并启用规则"}</PrimaryButton>
    </div>
  </form>;
}
