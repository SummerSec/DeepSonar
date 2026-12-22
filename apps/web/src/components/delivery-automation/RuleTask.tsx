import { useRef, useState } from "react";
import { SearchableSelect } from "../../SearchableSelect";
import { CONTRACT_TEMPLATE_OPTIONS } from "./delivery-automation-model";
import { windowLabel, type EditorProps } from "./rule-editor";

const variables = [
  ["delivery_batch", "交付批次", "2026-W51"], ["object_key", "核对对象", "release/spec.md"],
  ["target_asset_id", "目标材料编号", "材料 ID"], ["target_version", "目标版本", "v3"],
  ["check_item_key", "核对项标识", "materials"], ["schedule_slot", "计划触发时间", "定时规则"],
  ["rule_name", "规则名称", "当前规则"],
];

export function variableLabel(key: string) {
  return variables.find(([name]) => key === name)?.[1] ?? key;
}

function TemplateInput({ value, title, onChange }: { value: string; title?: boolean; onChange: (text: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const limit = title ? 200 : 16000;
  function insert(key: string) {
    const field = ref.current!;
    const token = "{{" + key + "}}";
    const start = field.selectionStart;
    field.setRangeText(token, start, field.selectionEnd, "end");
    onChange(field.value);
    setOpen(false);
    field.focus();
  }
  return <div className="ar-stack">
    <label className="da-field">{title ? "任务标题" : "任务说明"}
      <textarea className="da-textarea" required ref={ref} rows={title ? 1 : 3} value={value} maxLength={limit}
        onChange={e => onChange(e.target.value)} />
    </label>
    <button className="ar-link" type="button" aria-expanded={open}
      aria-label={(title ? "任务标题" : "任务说明") + "插入变量"} onClick={() => setOpen(!open)}>
      {open ? "收起变量" : "＋ 插入变量"}
    </button>
    {open && <div className="ar-vars">
      {variables.map(([key, label, example]) => <button key={key} type="button" onClick={() => insert(key)}>
        {label}<small>{example}</small>
      </button>)}
    </div>}
    {value.length > limit && <span className="ar-warning">最多 {limit} 个字符</span>}
  </div>;
}

function Targets({ values, change }: { values: string[]; change: (targets: string[]) => void }) {
  return <div className="ar-stack">
    <span>核对对象</span>
    <div className="da-actions-row">
      {values.map((target, i) => <div key={i} className="ar-target">
        <input aria-label={"核对对象 " + (i + 1)} value={target} required
          maxLength={2000} placeholder="输入一个对象" size={Math.min(32, Math.max(14, target.length + 2))}
          onChange={e => change(values.map((t, index) => index === i ? e.target.value : t))} />
        <button type="button" aria-label={"移除对象 " + (i + 1)} onClick={() => change(values.filter((_, index) => index !== i))}>×</button>
      </div>)}
      <button className="ar-link" type="button" disabled={values.length >= 100} onClick={() => change([...values, ""])}>＋ 添加对象</button>
    </div>
  </div>;
}

export function RuleTask({ draft: { template }, update }: EditorProps) {
  const contract = template.task_contract;
  const patch = (fields: Partial<typeof contract>) => update({ template: { ...template, task_contract: { ...contract, ...fields } } });
  return <>
    <SearchableSelect className="da-field" label="任务类型" placeholder="选择任务类型" options={CONTRACT_TEMPLATE_OPTIONS}
      value={contract.template_id} onChange={v => patch({ template_id: v as typeof contract.template_id })} />
    <TemplateInput title value={template.title_template} onChange={title_template => update({ template: { ...template, title_template } })} />
    <label className="da-field">任务目标
      <textarea className="da-textarea" rows={2} value={contract.objective ?? ""}
        maxLength={2000} onChange={e => patch({ objective: e.target.value || undefined })} />
    </label>
    <Targets values={contract.targets} change={targets => patch({ targets })} />
    <TemplateInput value={template.content_template} onChange={content_template => update({ template: { ...template, content_template } })} />
    <div className="ar-stack">
      <span>验收标准</span>
      {contract.acceptance.map((value, i) => <div key={i} className="ar-criterion">
        <textarea className="da-textarea" maxLength={2000} required rows={2} aria-label={"验收标准 " + (i + 1)} value={value}
          onChange={e => patch({ acceptance: contract.acceptance.map((t, index) => index === i ? e.target.value : t) })} />
        <button className="ar-link" type="button" aria-label={"移除标准 " + (i + 1)}
          onClick={() => patch({ acceptance: contract.acceptance.filter((_, index) => index !== i) })}>移除</button>
      </div>)}
      <button type="button" className="ar-link" disabled={contract.acceptance.length >= 100} onClick={() => patch({ acceptance: [...contract.acceptance, ""] })}>＋ 添加验收标准</button>
    </div>
  </>;
}

export function advancedSummary(d: EditorProps["draft"]) {
  const defaults = d.template.delivery_defaults;
  const items = [
    d.dedupe !== "per_rule" && "跨规则去重",
    defaults?.delivery_batch_mode !== "iso_week" && "批次",
    (defaults?.object_key || defaults?.target_version || defaults?.check_item_key || defaults?.target_asset_id) && "核对信息",
    d.chain && "连续触发",
    (d.window !== 86400 || d.cap !== "20") && "数量限制",
    d.kind === "schedule" && d.grace !== "300" && "延迟执行",
  ].filter(Boolean);
  return items.length ? "已自定义 " + items.length + " 项 · " + items.join("、") : "重复处理、批次、版本、连续触发和数量限制";
}

export function Advanced({ draft: d, update }: EditorProps) {
  const { template } = d;
  const defaults = template.delivery_defaults ?? { delivery_batch_mode: "static" };
  function patch(fields: Partial<typeof defaults>) {
    update({ template: { ...template, delivery_defaults: { ...defaults, ...fields } } });
  }
  function textField(key: "object_key" | "target_version" | "check_item_key" | "delivery_batch", label: string) {
    return <label className="da-field">{label}
      <input className="da-input" value={defaults[key] ?? ""} maxLength={key === "object_key" ? 240 : key === "target_version" ? 80 : 120}
        onChange={e => patch({ [key]: e.target.value || undefined })} />
    </label>;
  }
  return <>
    <SearchableSelect className="da-field" label="重复任务处理" placeholder="选择去重方式" value={d.dedupe} searchable={false}
      options={[{ value: "per_rule", label: "按规则独立去重" },
        { value: "shared_delivery_unit", label: "跨规则去重（同一批次、对象、版本和核对项）" }]}
      onChange={v => update({ dedupe: v as typeof d.dedupe })} />
    <div className="ar-grid">
      <SearchableSelect className="da-field" label="任务批次" placeholder="选择任务批次" value={defaults.delivery_batch_mode} searchable={false}
        options={[{ value: "iso_week", label: "按周生成（ISO 周）" }, { value: "iso_date", label: "按日期生成" },
          { value: "static", label: "固定批次号" }]}
        onChange={v => patch({ delivery_batch_mode: v as typeof defaults.delivery_batch_mode })} />
      {defaults.delivery_batch_mode === "static" && textField("delivery_batch", "固定批次号")}
      {textField("object_key", "默认核对对象")}
      {textField("target_version", "默认核对版本")}
      {textField("check_item_key", "核对项标识")}
    </div>
    <small>默认核对对象用于交付批次，不会修改任务的核对对象列表。{defaults.target_asset_id && "材料编号 " + defaults.target_asset_id}</small>
    <label className="da-checkbox-row">
      <input type="checkbox" className="da-checkbox-input" checked={d.chain} onChange={e => update({ chain: e.target.checked })} />
      <span className="da-checkbox-text">允许自动创建的任务再次触发本规则</span>
    </label>
    <div className="ar-grid">
      {d.chain && <label className="da-field">最多连续触发层数
        <input className="da-input" type="number" min={1} max={10} required value={d.depth} onChange={e => update({ depth: e.target.value })} />
      </label>}
      <label className="da-field">滚动 {windowLabel(d.window)}内最多创建的任务数
        <input className="da-input" type="number" min={1} max={500} required value={d.cap} onChange={e => update({ cap: e.target.value })} />
      </label>
      {d.kind === "schedule" && <label className="da-field">错过执行时间后允许延迟（秒）
        <input className="da-input" type="number" min={0} max={86400} required value={d.grace} onChange={e => update({ grace: e.target.value })} />
        <small>0 表示过点跳过。超过宽限时间后跳过本次执行。</small>
      </label>}
    </div>
  </>;
}
