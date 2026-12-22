import type { AutomationEventType } from "@deepsonar/shared-types";
import { SearchableSelect } from "../../SearchableSelect";
import { CRON_PRESET_OPTIONS, TIMEZONE_OPTIONS } from "./delivery-automation-model";
import { eventScope, fileEvent, readTime, twoDigits, visualCron, weekdays, type EditorProps } from "./rule-editor";
import { RuleFiles } from "./RuleFiles";

export function Choices({ label, value, options, onChange }: {
  label: string; value: string; options: string[][]; onChange: (value: string) => void;
}) {
  return <fieldset className="ar-choices">
    <legend>{label}</legend>
    <div>{options.map(([id, title, hint]) => (
      <label key={id}>
        <input type="radio" name={label} value={id} checked={value === id} onChange={() => onChange(id)} />
        <span>{title}{hint && <small>{hint}</small>}</span>
      </label>
    ))}</div>
  </fieldset>;
}

const minutes = Array.from({ length: 60 }, (_, minute) => ({
  value: twoDigits(minute), label: twoDigits(minute) + " 分",
}));
const morningHours = Array.from({ length: 12 }, (_, hour) => ({
  value: twoDigits(hour), label: twoDigits(hour) + " 时 / " + (hour + 12) + " 时",
}));

function Schedule({ draft: d, update }: EditorProps) {
  const parsed = readTime(d.cron);
  const frequency = d.custom ? "custom" : parsed?.mode ?? "custom";
  const day = parsed?.mode === "weekly" ? parsed.day : "1";
  const time = parsed?.time ?? "09:" + (parsed?.minute ?? "00");
  const [hour, minute] = time.split(":");
  const change = (mode: string, when = time, weekday = day) => {
    if (mode === "custom") update({ custom: true });
    else update({ custom: false, cron: visualCron(mode, when, weekday) });
  };
  const zones = TIMEZONE_OPTIONS.map(o => ({
    value: String(o.value), label: o.label.split("（")[0], keywords: [String(o.value)],
  }));
  if (!zones.some(o => o.value === d.zone)) zones.push({ value: d.zone, label: d.zone, keywords: [] });
  return <>
    <div className="ar-grid">
      <SearchableSelect className="da-field" label="执行频率" placeholder="选择频率" value={frequency}
        clearable={false} searchable={false} options={[
          { value: "hourly", label: "每小时" }, { value: "halfday", label: "每半天" },
          { value: "*", label: "每天" }, { value: "weekly", label: "每周" },
          { value: "1-5", label: "周一至周五" }, { value: "custom", label: "自定义 Cron" },
        ]} onChange={value => change(value)} />
      {frequency === "weekly" && <SearchableSelect className="da-field" label="星期" placeholder="选择星期"
        clearable={false} searchable={false} value={day === "7" ? "0" : day} onChange={v => change(frequency, time, v)}
        options={[1, 2, 3, 4, 5, 6, 0].map(i => ({ label: "星期" + weekdays[i], value: String(i) }))} />}
      {frequency === "halfday" && <SearchableSelect className="da-field" label="每天两次（间隔 12 小时）" placeholder="选择时段"
        clearable={false} options={morningHours} value={hour} onChange={v => change(frequency, v + ":" + minute)} />}
      {frequency === "hourly" || frequency === "halfday"
        ? <SearchableSelect className="da-field" label="执行分钟" placeholder="选择分钟" clearable={false}
            options={minutes} value={minute} onChange={v => change(frequency, hour + ":" + v)} />
        : !d.custom && <label className="da-field">执行时间
            <input type="time" className="da-input" required value={time}
              onChange={e => { if (e.target.value) change(frequency, e.target.value); }} />
          </label>}
      <SearchableSelect className="da-field" label="时区" clearable={false} placeholder="选择时区" value={d.zone} options={zones} onChange={zone => update({ zone })} />
    </div>
    {d.custom ? <label className="da-field">自定义 Cron（分 时 日 月 周）
      <input className="da-input da-mono" required maxLength={100} pattern="\s*\S+(\s+\S+){4}\s*"
        title="请填写五段 Cron 表达式" value={d.cron} onChange={e => update({ cron: e.target.value })} />
      <small>五段表达式，不含秒。例如 <code>0 */2 * * *</code> 表示每隔两小时的整点执行。</small>
    </label> : <div className="da-actions-row">
      <button type="button" className="ar-link" onClick={() => change("custom")}>自定义 Cron</button>
      <code className="da-mono">{d.cron}</code>
    </div>}
    <div className="da-actions-row ar-presets"><small>常用</small>
      {CRON_PRESET_OPTIONS.map(o => <button type="button" className="ar-link" key={o.value}
        onClick={() => update({ cron: o.value, custom: false })}>{o.label.replace("工作日", "周一至周五")}</button>)}
    </div>
  </>;
}

type Props = EditorProps & { projectId: string };

export function Trigger({ projectId, draft: d, update, editing }: Props & { editing: boolean }) {
  const { filter, scope } = eventScope(d);
  const file = d.event === fileEvent;
  const retained = [filter.asset_id, filter.delivery_batch, filter.check_item_key].filter(Boolean);
  const setScope = (next: typeof scope, values: typeof filter = {}) => update({
    eventDrafts: { ...d.eventDrafts, [d.event]: { scope: next, filter: { ...filter, ...values } } },
  });
  return <>
    {editing ? <strong>{d.kind === "event" ? "事件触发" : "定时执行"} · 触发方式不可更改</strong>
      : <Choices label="触发方式" value={d.kind} onChange={v => update({ kind: v as typeof d.kind })}
        options={[["schedule", "定时执行", "按指定时间创建任务"], ["event", "事件触发", "文件更新或任务状态变化时"]]} />}
    {d.kind === "schedule" ? <Schedule draft={d} update={update} /> : <>
      <Choices label="选择触发事件" value={d.event} onChange={v => update({ event: v as AutomationEventType })}
        options={[[fileEvent, "共享文件更新", "发布新版本时"], ["project_task.converged", "任务完成", "任务收敛完成时"],
          ["project_task.blocked", "任务受阻", "任务进入阻塞时"]]} />
      <SearchableSelect className="da-field" label="监听范围" placeholder="选择范围" value={scope} searchable={false}
        onChange={v => setScope(v as typeof scope)}
        options={[
          { value: "all", label: retained.length ? "仅按已有附加条件过滤" : file ? "全部共享文件" : "项目内符合条件的任务" },
          { value: "exact", label: file ? "指定一个文件" : "指定核对对象" },
          { value: "prefix", label: "按标识开头匹配" },
          { value: "combined", label: "自定义过滤（所有条件同时满足）" },
        ]} />
      {(scope === "exact" || scope === "combined") && (file
        ? <RuleFiles key={d.event} projectId={projectId} keys={filter.object_key ? [filter.object_key] : []}
          onChange={keys => setScope(scope, { object_key: keys[0] })} />
        : <label className="da-field">核对对象标识
          <input className="da-input" maxLength={240} value={filter.object_key ?? ""}
            onChange={e => setScope(scope, { object_key: e.target.value })} />
        </label>)}
      {(scope === "prefix" || scope === "combined") && <label className="da-field">标识开头
        <input className="da-input" placeholder="例如 release/" maxLength={240} value={filter.logical_key_prefix ?? ""}
          onChange={e => setScope(scope, { logical_key_prefix: e.target.value })} />
        <small>匹配完整标识的开头，可能与显示的文件名不同。</small>
      </label>}
      {retained.length > 0 && <small>保留原有附加条件，见规则预览。所有条件须同时满足。</small>}
      {file && scope === "all" && !retained.length && <p className="ar-warning">项目中任何共享文件发布新版本都可能触发此规则。</p>}
    </>}
  </>;
}

export function Conditions({ projectId, draft: d, update }: Props) {
  return <>
    <SearchableSelect ariaLabel="前置条件" value={d.pre} placeholder="选择前置条件" searchable={false}
      options={[{ value: "none", label: "无额外条件" }, { value: "required_shared_assets", label: "必须准备好指定共享文件" },
        { value: "external_probe", label: "通过外部系统检查（高级）" }]} onChange={v => update({ pre: v as typeof d.pre })} />
    {d.pre === "required_shared_assets" && <>
      <RuleFiles projectId={projectId} multiple keys={d.keys} onChange={keys => update({ keys })} />
      {d.ids.length > 0 && <small>保留已绑定的材料编号：{d.ids.join("、")}</small>}
      <small>缺少材料时跳过本次创建。添加到这里不会将文件加入监听范围。</small>
    </>}
    {d.pre === "external_probe" && <label className="da-field">外部检查标识
      <input className="da-input" required pattern="[a-z0-9][a-z0-9._:\-]*" maxLength={120}
        placeholder="例如 release.ready" value={d.probe} onChange={e => update({ probe: e.target.value })} />
      <small>检查失败、未就绪或超过 {d.timeout / 1000} 秒时不创建任务。</small>
    </label>}
  </>;
}
