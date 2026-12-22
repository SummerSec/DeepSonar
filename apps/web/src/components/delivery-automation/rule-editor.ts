import type { AutomationEventType, AutomationRuleTemplate, AutomationTriggerKind, AutomationWorkDedupeMode,
  CreateAutomationRuleBody, PatchAutomationRuleBody } from "@deepsonar/shared-types";
import type { AutomationRuleItem } from "../../delivery-automation-api";
import { CONTRACT_TEMPLATE_OPTIONS, EVENT_TYPE_LABELS, TIMEZONE_OPTIONS } from "./delivery-automation-model";

type Filter = AutomationRuleItem["event_filter"];
export const fileEvent = "shared_asset.version_published";
export const weekdays = ["日", "一", "二", "三", "四", "五", "六", "日"];

export const twoDigits = (value: number) => String(value).padStart(2, "0");

// Recognize only schedules that can be represented without losing day or hour constraints.
// Keep the stored expression untouched until a visual field actually changes.
export function readTime(expression: string) {
  const match = /^(\d|[1-5]\d) (\S+) \* \* (\*|1-5|[0-7])$/.exec(expression.trim().replace(/\s+/g, " "));
  if (!match) return null;
  const [, minute, hours, day] = match;
  const mm = twoDigits(Number(minute));
  if (day === "*" && hours === "*") {
    return { mode: "hourly", day, minute: mm, frequency: "每小时", label: mm === "00" ? "整点" : "第 " + mm + " 分钟" };
  }
  const pair = /^(\d|1[01]),(1[2-9]|2[0-3])$/.exec(hours);
  const step = /^(\*|\d|1[01])\/12$/.exec(hours);
  const start = step ? Number(step[1] === "*" ? 0 : step[1])
    : pair && Number(pair[2]) === Number(pair[1]) + 12 ? Number(pair[1]) : null;
  if (day === "*" && start !== null) {
    const time = twoDigits(start) + ":" + mm;
    return { mode: "halfday", day, time, frequency: "每半天", label: time + "、" + (start + 12) + ":" + mm };
  }
  if (!/^(\d|1\d|2[0-3])$/.test(hours)) return null;
  const time = twoDigits(Number(hours)) + ":" + mm;
  const frequency = day === "*" ? "每天" : day === "1-5" ? "周一至周五" : "每周" + weekdays[Number(day)];
  const mode = day === "*" || day === "1-5" ? day : "weekly";
  return { mode, day, time, frequency, label: time };
}

export function visualCron(mode: string, time: string, weekday: string) {
  const [hour, minute] = time.split(":").map(Number);
  if (mode === "hourly") return minute + " * * * *";
  if (mode === "halfday") return minute + " " + (hour % 12) + "," + (hour % 12 + 12) + " * * *";
  return minute + " " + hour + " * * " + (mode === "weekly" ? weekday : mode);
}

export function scheduleText(expression: string, zone: string) {
  const parsed = readTime(expression);
  const label = TIMEZONE_OPTIONS.find(o => o.value === zone)?.label.split("（")[0] ?? zone;
  return (parsed ? parsed.frequency + " " + parsed.label : "自定义时间 " + expression) + "（" + label + "）";
}

export function eventText(event: AutomationEventType, filter: Filter) {
  const parts = [
    filter.object_key && "「" + filter.object_key + "」",
    filter.logical_key_prefix && "标识以「" + filter.logical_key_prefix + "」开头",
    filter.asset_id && "材料编号 " + filter.asset_id,
    filter.delivery_batch && "批次 " + filter.delivery_batch,
    filter.check_item_key && "核对项 " + filter.check_item_key,
  ].filter(Boolean);
  const subject = parts.join(" 且 ") || (event === fileEvent ? "项目内任意共享文件" : "项目内符合条件的任务");
  return event === fileEvent ? subject + "发布新版本时" : EVENT_TYPE_LABELS[event] + "时 · " + subject;
}

export function taskLabel(template: AutomationRuleTemplate) {
  const id = template.task_contract.template_id;
  return CONTRACT_TEMPLATE_OPTIONS.find(o => o.value === id)?.label ?? id;
}

export function windowLabel(seconds: number) {
  if (seconds % 3600 === 0) return seconds / 3600 + " 小时";
  return seconds % 60 === 0 ? seconds / 60 + " 分钟" : seconds + " 秒";
}

export function nextTime(rule: AutomationRuleItem) {
  if (!rule.enabled || !rule.next_fire_at || !rule.timezone) return null;
  const date = new Date(rule.next_fire_at);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: rule.timezone, month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(date);
  } catch { return null; }
}

const defaultTemplate: AutomationRuleTemplate = {
  title_template: "周期核对：{{delivery_batch}} {{object_key}} {{target_version}}",
  content_template: "按预授权模板执行只读基线核对并输出可追溯证据。",
  allow_egress: false,
  task_contract: {
    schema_version: 1, template_id: "whitebox", template_version: 1,
    objective: "核对指定基线版本的材料完整性与风险状态",
    targets: ["project-baseline"], scope: ["只读交付核对"], exclusions: [],
    acceptance: ["输出带引用版本的只读核对证据与独立复核结论"],
    evidence: ["引用共享资产版本与核对记录"], stop_conditions: ["遇到权限或前置缺失立即停止"],
    cleanup: [], materials: [], hypotheses: [], allowed_actions: ["read"],
    required_actions: ["read"], forbidden_actions: ["write"], credential_refs: [], prerequisites: [],
  },
  delivery_defaults: { delivery_batch_mode: "iso_week" },
};

type Scope = "all" | "exact" | "prefix" | "combined";
export function scopeOf(filter: Filter): Scope {
  if ((filter.object_key && filter.logical_key_prefix) || filter.asset_id || filter.delivery_batch || filter.check_item_key) return "combined";
  if (filter.object_key) return "exact";
  return filter.logical_key_prefix ? "prefix" : "all";
}

export function initEditor(rule?: AutomationRuleItem | null) {
  const event = rule?.event_type ?? fileEvent;
  const filter = rule?.event_filter ?? {};
  const pre = rule?.precondition;
  const cron = rule?.cron_expr ?? "0 9 * * 1";
  const eventDrafts: Partial<Record<AutomationEventType, { scope: Scope; filter: Filter }>> = {
    [event]: { scope: scopeOf(filter), filter },
  };
  return {
    name: rule?.name ?? "", description: rule?.description ?? "",
    kind: (rule?.trigger_kind ?? "schedule") as AutomationTriggerKind,
    cron, custom: !readTime(cron), zone: rule?.timezone ?? "Asia/Shanghai",
    grace: String(rule?.misfire_grace_seconds ?? 300),
    event: event as AutomationEventType, eventDrafts,
    pre: (pre?.kind ?? "none") as "none" | "required_shared_assets" | "external_probe",
    keys: pre?.kind === "required_shared_assets" ? pre.logical_keys : [],
    ids: pre?.kind === "required_shared_assets" ? pre.asset_ids : [],
    probe: pre?.kind === "external_probe" ? pre.probe_key : "",
    timeout: pre?.kind === "external_probe" ? pre.timeout_ms : 3000,
    dedupe: (rule?.work_dedupe_mode ?? "per_rule") as AutomationWorkDedupeMode,
    chain: rule?.allow_automation_chain ?? false, depth: String(rule?.max_chain_depth ?? 3),
    cap: String(rule?.max_dispatches_per_window ?? 20), window: rule?.dispatch_window_seconds ?? 86400,
    template: rule?.template ?? defaultTemplate,
  };
}

export type Editor = ReturnType<typeof initEditor>;
export type EditorProps = { draft: Editor; update: (changes: Partial<Editor>) => void };

export function eventScope(d: Editor) {
  return d.eventDrafts[d.event] ?? { scope: "all", filter: {} };
}

// Only the active scope is submitted. Conditions which have no basic editor stay visible and intact.
export function activeFilter(d: Editor): Filter {
  const { scope, filter } = eventScope(d);
  const { object_key, logical_key_prefix, ...extra } = filter;
  return {
    ...extra,
    ...(scope !== "all" && scope !== "prefix" && object_key?.trim() ? { object_key: object_key.trim() } : {}),
    ...(scope !== "all" && scope !== "exact" && logical_key_prefix?.trim() ? { logical_key_prefix: logical_key_prefix.trim() } : {}),
  };
}

// JSONB can return the same filter or precondition with a different property order.
function unchanged(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(k => Object.hasOwn(b, k) && unchanged(Reflect.get(a, k), Reflect.get(b, k)));
}

export function ruleBody(d: Editor, original?: AutomationRuleItem | null): CreateAutomationRuleBody | PatchAutomationRuleBody {
  const template = d.template;
  const common = {
    name: d.name.trim(), description: d.description.trim(),
    work_dedupe_mode: d.dedupe, allow_automation_chain: d.chain,
    max_chain_depth: d.chain ? Number(d.depth) : original?.max_chain_depth ?? 3,
    max_dispatches_per_window: Number(d.cap),
    precondition: d.pre === "none" ? null : d.pre === "external_probe"
      ? { kind: d.pre, probe_key: d.probe.trim(), timeout_ms: d.timeout }
      : { kind: d.pre, logical_keys: d.keys, asset_ids: d.ids },
    template: {
      ...template, title_template: template.title_template.trim(), content_template: template.content_template.trim(),
    },
  };
  const trigger = d.kind === "schedule"
    ? { cron_expr: d.cron.trim(), timezone: d.zone, misfire_grace_seconds: Number(d.grace) }
    : { event_type: d.event, event_filter: activeFilter(d) };
  if (original) {
    // Sending an unchanged Cron or timezone would reset the scheduler's next fire time.
    const patch: PatchAutomationRuleBody = { ...common, ...trigger };
    for (const key of Object.keys(patch) as (keyof PatchAutomationRuleBody)[]) {
      if (unchanged(patch[key], original[key])) delete patch[key];
    }
    return Object.keys(patch).length ? patch : { name: original.name };
  }
  return { ...common, enabled: true, trigger_kind: d.kind, event_filter: {}, misfire_grace_seconds: 300,
    dispatch_window_seconds: d.window, ...trigger };
}
