import { useState } from "react";
import { SearchableMultiSelect, SearchableSelect } from "../SearchableSelect";
import type { TrafficQueryFacets } from "../traffic-audit-api";

export type BurpHistoryTab = "all" | "http" | "websocket" | "dns" | "other";
export type BurpSearchLocation = "url" | "req_headers" | "req_body" | "resp_headers" | "resp_body";

export interface BurpFilterState {
  historyTab: BurpHistoryTab;
  inScopeOnly: boolean;
  hasParams: boolean;
  hideStatic: boolean;
  methods: string[];
  statusClasses: string[];
  mimeTypes: string[];
  showExtensions: string;
  hideExtensions: string;
  q: string;
  searchIn: BurpSearchLocation[];
  regex: boolean;
  caseSensitive: boolean;
  negativeSearch: boolean;
  protocols: string[];
  captureStatuses: string[];
  trafficClasses: string[];
  targetHosts: string[];
  targetIps: string[];
  egressIps: string[];
  agentInstanceIds: string[];
  jobFilter: string;
  attemptFilter: string;
  fromTime: string;
  toTime: string;
}

export const STATIC_EXTENSIONS_CSV = "css,js,mjs,map,png,jpg,jpeg,gif,svg,ico,webp,woff,woff2,ttf,eot";

export const INITIAL_BURP_FILTER: BurpFilterState = {
  historyTab: "all",
  inScopeOnly: false,
  hasParams: false,
  hideStatic: false,
  methods: [],
  statusClasses: [],
  mimeTypes: [],
  showExtensions: "",
  hideExtensions: "",
  q: "",
  searchIn: ["url", "req_headers", "req_body", "resp_headers", "resp_body"],
  regex: false,
  caseSensitive: false,
  negativeSearch: false,
  protocols: [],
  captureStatuses: [],
  trafficClasses: [],
  targetHosts: [],
  targetIps: [],
  egressIps: [],
  agentInstanceIds: [],
  jobFilter: "",
  attemptFilter: "",
  fromTime: "",
  toTime: "",
};

const HISTORY_TABS: Array<{ id: BurpHistoryTab; label: string }> = [
  { id: "all", label: "全部流量" },
  { id: "http", label: "HTTP 历史" },
  { id: "websocket", label: "WebSocket 历史" },
  { id: "dns", label: "DNS 记录" },
  { id: "other", label: "未知与传输层" },
];

const METHOD_LIST = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];
const STATUS_LIST = [
  { id: "2xx", label: "2xx 成功" },
  { id: "3xx", label: "3xx 重定向" },
  { id: "4xx", label: "4xx 客户端错" },
  { id: "5xx", label: "5xx 服务端错" },
  { id: "other", label: "无状态 / DNS" },
];
const MIME_LIST = [
  { id: "json", label: "JSON" },
  { id: "html", label: "HTML" },
  { id: "xml", label: "XML" },
  { id: "script", label: "Script" },
  { id: "css", label: "CSS" },
  { id: "image", label: "Image" },
  { id: "sse", label: "SSE" },
  { id: "binary", label: "Binary" },
  { id: "other", label: "Other" },
];
const SEARCH_IN_LIST: Array<{ id: BurpSearchLocation; label: string }> = [
  { id: "url", label: "URL" },
  { id: "req_headers", label: "请求头" },
  { id: "req_body", label: "请求体" },
  { id: "resp_headers", label: "响应头" },
  { id: "resp_body", label: "响应体" },
];

const PROTOCOL_OPTIONS = [
  { value: "http", label: "HTTP" },
  { value: "https", label: "HTTPS" },
  { value: "sse", label: "SSE" },
  { value: "ws", label: "WS" },
  { value: "wss", label: "WSS" },
  { value: "dns_udp", label: "DNS (UDP)" },
  { value: "dns_tcp", label: "DNS (TCP)" },
  { value: "doh_dot", label: "DoH / DoT" },
  { value: "unknown", label: "未知协议" },
];

const CAPTURE_STATUS_OPTIONS = [
  { value: "complete", label: "完整 (complete)" },
  { value: "truncated", label: "截断 (truncated)" },
  { value: "interrupted", label: "中断 (interrupted)" },
  { value: "plaintext_unavailable", label: "明文不可见" },
  { value: "capture_failed", label: "采集失败" },
  { value: "expired", label: "已过期" },
  { value: "deleted", label: "已删除" },
];

const TRAFFIC_CLASS_OPTIONS = [
  { value: "target", label: "目标流量" },
  { value: "platform_control", label: "平台控制面" },
  { value: "model_gateway", label: "模型网关" },
  { value: "dns", label: "DNS" },
  { value: "other", label: "其他" },
];

function toggleArrayItem<T>(list: readonly T[], item: T): T[] {
  return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
}

function ipOptionLabel(ip: string): string {
  return ip === "__unknown__" ? "未知（代理代连）" : ip;
}

function agentOptionLabel(agent: string): string {
  return agent === "__unknown__" ? "归属未知" : agent;
}

export function summarizeBurpFilter(f: BurpFilterState): string[] {
  const chips: string[] = [];
  if (f.inScopeOnly) chips.push("仅范围内目标");
  if (f.hasParams) chips.push("仅带参数");
  if (f.hideStatic) chips.push("隐藏静态资源");
  if (f.methods.length) chips.push(`方法: ${f.methods.join("/")}`);
  if (f.statusClasses.length) chips.push(`状态: ${f.statusClasses.join("/")}`);
  if (f.mimeTypes.length) chips.push(`MIME: ${f.mimeTypes.join("/")}`);
  if (f.showExtensions.trim()) chips.push(`仅后缀: ${f.showExtensions.trim()}`);
  if (f.hideExtensions.trim()) chips.push(`隐藏后缀: ${f.hideExtensions.trim()}`);
  if (f.q.trim()) {
    const flags = [f.regex ? "正则" : "", f.caseSensitive ? "大小写" : "", f.negativeSearch ? "反选" : ""].filter(Boolean).join(",");
    chips.push(`搜索: "${f.q.trim()}"${flags ? ` [${flags}]` : ""}`);
  }
  if (f.targetIps.length) chips.push(`目标 IP: ${f.targetIps.map(ipOptionLabel).join(", ")}`);
  if (f.egressIps.length) chips.push(`出口 IP: ${f.egressIps.map(ipOptionLabel).join(", ")}`);
  if (f.targetHosts.length) chips.push(`目标域名: ${f.targetHosts.join(", ")}`);
  if (f.protocols.length) chips.push(`协议: ${f.protocols.join("/")}`);
  if (f.captureStatuses.length) chips.push(`采集: ${f.captureStatuses.join("/")}`);
  if (f.trafficClasses.length) chips.push(`类型: ${f.trafficClasses.join("/")}`);
  if (f.agentInstanceIds.length) chips.push(`Agent: ${f.agentInstanceIds.map(agentOptionLabel).join(", ")}`);
  if (f.jobFilter) chips.push(`Job: ${f.jobFilter.slice(0, 8)}`);
  if (f.attemptFilter) chips.push(`Attempt: ${f.attemptFilter.slice(0, 8)}`);
  return chips;
}

export interface TrafficBurpFilterBarProps {
  value: BurpFilterState;
  facets?: TrafficQueryFacets;
  onChange: (next: BurpFilterState) => void;
  onReset: () => void;
  onRefresh: () => void;
  total: number | null;
}

export function TrafficBurpFilterBar({
  value,
  facets,
  onChange,
  onReset,
  onRefresh,
  total,
}: TrafficBurpFilterBarProps) {
  const [expanded, setExpanded] = useState(false);
  const patch = (partial: Partial<BurpFilterState>) => onChange({ ...value, ...partial });
  const activeChips = summarizeBurpFilter(value);

  const mergeSelected = (fromServer: readonly string[] | undefined, selected: readonly string[]) =>
    [...new Set([...(fromServer ?? []), ...selected])];

  const targetIpOptions = mergeSelected(facets?.target_ips, value.targetIps).map((ip) => ({
    value: ip,
    label: ipOptionLabel(ip),
    keywords: ip === "__unknown__" ? ["unknown", "未知", "代理"] : [ip],
  }));
  const egressIpOptions = mergeSelected(facets?.egress_ips, value.egressIps).map((ip) => ({
    value: ip,
    label: ipOptionLabel(ip),
    keywords: ip === "__unknown__" ? ["unknown", "未知"] : [ip],
  }));
  const targetHostOptions = mergeSelected(facets?.target_hosts, value.targetHosts).map((host) => ({
    value: host,
    label: host,
  }));
  const agentOptions = mergeSelected(facets?.agent_instance_ids, value.agentInstanceIds).map((agent) => ({
    value: agent,
    label: agentOptionLabel(agent),
    keywords: agent === "__unknown__" ? ["unknown", "未知"] : [agent],
  }));
  const jobOptions = [
    { value: "", label: "全部 Job" },
    ...mergeSelected(facets?.job_ids, value.jobFilter ? [value.jobFilter] : []).map((id) => ({
      value: id,
      label: id.slice(0, 8),
      hint: id,
    })),
  ];
  const attemptOptions = [
    { value: "", label: "全部 Attempt" },
    ...mergeSelected(facets?.attempt_ids, value.attemptFilter ? [value.attemptFilter] : []).map((id) => ({
      value: id,
      label: id.slice(0, 8),
      hint: id,
    })),
  ];

  return (
    <div className="theme-surface flex flex-col gap-2.5 rounded-xl p-3 ring-1 ring-white/[.08]">
      {/* Row 1: Burp History Tabs + Quick Toggle Checkboxes */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 rounded-full bg-white/[.03] p-0.5 ring-1 ring-white/[.06]">
          {HISTORY_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => patch({ historyTab: tab.id })}
              className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                value.historyTab === tab.id ? "theme-chip text-zinc-100" : "text-zinc-500 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-300">
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={value.inScopeOnly} onChange={(e) => patch({ inScopeOnly: e.target.checked })} />
            仅范围内目标
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={value.hasParams} onChange={(e) => patch({ hasParams: e.target.checked })} />
            仅带参数请求
          </label>
          <label className="flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={value.hideStatic} onChange={(e) => patch({ hideStatic: e.target.checked })} />
            隐藏静态资源
          </label>
        </div>
      </div>

      {/* Row 2: Search Bar + Target IP + Filter Drawer Toggle */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="theme-input-surface flex h-9 min-w-[260px] flex-[2_1_320px] items-center gap-1 rounded-lg px-2.5 ring-1 ring-[var(--line)]">
          <input
            value={value.q}
            onChange={(e) => patch({ q: e.target.value })}
            placeholder="搜索 URL、请求头、请求体或响应…"
            className="h-full min-w-0 flex-1 bg-transparent px-1 text-[13px] text-zinc-100 outline-none placeholder:text-zinc-500"
          />
          <button
            type="button"
            title="正则表达式"
            onClick={() => patch({ regex: !value.regex })}
            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] ${value.regex ? "bg-acc-400/25 text-acc-300 ring-1 ring-acc-400/40" : "text-zinc-500 hover:text-zinc-200"}`}
          >
            .*
          </button>
          <button
            type="button"
            title="区分大小写"
            onClick={() => patch({ caseSensitive: !value.caseSensitive })}
            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[11px] ${value.caseSensitive ? "bg-acc-400/25 text-acc-300 ring-1 ring-acc-400/40" : "text-zinc-500 hover:text-zinc-200"}`}
          >
            Aa
          </button>
          <button
            type="button"
            title="反选排除匹配项"
            onClick={() => patch({ negativeSearch: !value.negativeSearch })}
            className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${value.negativeSearch ? "bg-amber-500/25 text-amber-300 ring-1 ring-amber-400/40" : "text-zinc-500 hover:text-zinc-200"}`}
          >
            反选
          </button>
        </div>

        <SearchableMultiSelect
          placeholder="全部目标 IP"
          ariaLabel="筛选目标 IP"
          searchable
          clearable
          value={value.targetIps}
          onChange={(targetIps) => patch({ targetIps })}
          options={targetIpOptions}
          className="shrink-0"
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className={`h-9 shrink-0 rounded-lg px-3 text-[12px] ring-1 ${
              expanded || activeChips.length > 0
                ? "bg-acc-400/15 text-acc-300 ring-acc-400/35"
                : "bg-white/[.05] text-zinc-300 ring-[var(--line)] hover:bg-white/[.1]"
            }`}
          >
            {expanded ? "收起筛选" : `更多筛选${activeChips.length > 0 ? ` (${activeChips.length})` : ""}`}
          </button>
          <button type="button" onClick={onReset} className="h-9 shrink-0 rounded-lg bg-white/[.05] px-3 text-[12px] text-zinc-300 ring-1 ring-[var(--line)] hover:bg-white/[.1]">
            重置
          </button>
          <button type="button" onClick={onRefresh} className="h-9 shrink-0 rounded-lg bg-white/[.05] px-3 text-[12px] text-zinc-300 ring-1 ring-[var(--line)] hover:bg-white/[.1]">
            刷新
          </button>
        </div>
      </div>

      {/* Row 3: Search scope pills */}
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        <span className="text-zinc-500">检索位置</span>
        {SEARCH_IN_LIST.map((loc) => {
          const on = value.searchIn.includes(loc.id);
          return (
            <button
              key={loc.id}
              type="button"
              onClick={() => {
                const next = toggleArrayItem(value.searchIn, loc.id);
                if (next.length > 0) patch({ searchIn: next });
              }}
              className={`rounded-full px-2.5 py-0.5 text-[11px] transition-colors ${on ? "bg-acc-500/[.14] text-acc-400 ring-1 ring-acc-400/25" : "bg-white/[.03] text-zinc-500 hover:text-zinc-300"}`}
            >
              {loc.label}
            </button>
          );
        })}
      </div>

      {/* Active Filter Summary Strip */}
      {activeChips.length > 0 && (
        <div
          onClick={() => setExpanded((v) => !v)}
          className="flex cursor-pointer flex-wrap items-center gap-1.5 rounded-lg bg-white/[.025] px-2.5 py-1.5 text-[11px] ring-1 ring-white/[.05]"
        >
          <span className="font-mono text-[10px] text-zinc-500">FILTER ({total ?? "…"}):</span>
          {activeChips.map((chip) => (
            <span key={chip} className="rounded bg-white/[.07] px-2 py-0.5 font-mono text-[10px] text-zinc-200">
              {chip}
            </span>
          ))}
        </div>
      )}

      {/* Expanded Burp 4-Section Filter Panel with SearchableMultiSelect */}
      {expanded && (
        <div className="grid gap-3 border-t border-white/[.07] pt-3 lg:grid-cols-2">
          {/* 1. Request Method & Status Code */}
          <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
            <div className="mb-2 text-[11px] font-medium text-zinc-300">请求方法与状态码</div>
            <div className="flex flex-wrap gap-1.5">
              {METHOD_LIST.map((m) => {
                const on = value.methods.includes(m);
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => patch({ methods: toggleArrayItem(value.methods, m) })}
                    className={`rounded-md px-2 py-1 font-mono text-[11px] ${on ? "bg-sky-500/25 text-sky-200 ring-1 ring-sky-400/40" : "bg-white/[.04] text-zinc-400 hover:text-zinc-200"}`}
                  >
                    {m}
                  </button>
                );
              })}
            </div>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {STATUS_LIST.map((s) => {
                const on = value.statusClasses.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => patch({ statusClasses: toggleArrayItem(value.statusClasses, s.id) })}
                    className={`rounded-md px-2 py-1 font-mono text-[11px] ${on ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/40" : "bg-white/[.04] text-zinc-400 hover:text-zinc-200"}`}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. MIME Type & File Extension */}
          <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
            <div className="mb-2 text-[11px] font-medium text-zinc-300">MIME 类型与文件后缀</div>
            <div className="flex flex-wrap gap-1.5">
              {MIME_LIST.map((m) => {
                const on = value.mimeTypes.includes(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => patch({ mimeTypes: toggleArrayItem(value.mimeTypes, m.id) })}
                    className={`rounded-md px-2 py-1 font-mono text-[11px] ${on ? "bg-acc-400/20 text-acc-300 ring-1 ring-acc-400/40" : "bg-white/[.04] text-zinc-400 hover:text-zinc-200"}`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
            <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
              <input
                value={value.showExtensions}
                onChange={(e) => patch({ showExtensions: e.target.value })}
                placeholder="仅显示后缀（如 json,php,jsp）"
                className="theme-input-surface h-8 rounded-md px-2.5 font-mono text-[11px] text-zinc-200"
              />
              <input
                value={value.hideExtensions}
                onChange={(e) => patch({ hideExtensions: e.target.value })}
                placeholder="隐藏后缀（如 css,js,png,svg）"
                className="theme-input-surface h-8 rounded-md px-2.5 font-mono text-[11px] text-zinc-200"
              />
            </div>
          </div>

          {/* 3. Protocol, Traffic Class & Capture Status (Multi-Select) */}
          <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
            <div className="mb-2 text-[11px] font-medium text-zinc-300">协议、流量类型与采集完整度（多选）</div>
            <div className="flex flex-wrap items-center gap-2">
              <SearchableMultiSelect label="协议" placeholder="全部协议" searchable clearable value={value.protocols} onChange={(protocols) => patch({ protocols })} options={PROTOCOL_OPTIONS} />
              <SearchableMultiSelect label="采集状态" placeholder="全部状态" searchable clearable value={value.captureStatuses} onChange={(captureStatuses) => patch({ captureStatuses })} options={CAPTURE_STATUS_OPTIONS} />
              <SearchableMultiSelect label="流量类型" placeholder="全部类型" searchable clearable value={value.trafficClasses} onChange={(trafficClasses) => patch({ trafficClasses })} options={TRAFFIC_CLASS_OPTIONS} />
            </div>
          </div>

          {/* 4. Target IP / Egress IP / Host / Agent / Job / Attempt (Searchable Multi-Select) */}
          <div className="rounded-lg bg-white/[.02] p-3 ring-1 ring-white/[.06]">
            <div className="mb-2 text-[11px] font-medium text-zinc-300">目标 IP、域名、出口、归属与时间（多选搜索）</div>
            <div className="flex flex-wrap items-center gap-2">
              <SearchableMultiSelect label="目标域名" placeholder="全部域名" searchable clearable value={value.targetHosts} onChange={(targetHosts) => patch({ targetHosts })} options={targetHostOptions} />
              <SearchableMultiSelect label="出口 IP" placeholder="全部出口 IP" searchable clearable value={value.egressIps} onChange={(egressIps) => patch({ egressIps })} options={egressIpOptions} />
              <SearchableMultiSelect label="Agent" placeholder="全部 Agent" searchable clearable value={value.agentInstanceIds} onChange={(agentInstanceIds) => patch({ agentInstanceIds })} options={agentOptions} />
              <SearchableSelect label="Job" placeholder="全部 Job" searchable value={value.jobFilter} onChange={(jobFilter) => patch({ jobFilter })} options={jobOptions} />
              <SearchableSelect label="Attempt" placeholder="全部 Attempt" searchable value={value.attemptFilter} onChange={(attemptFilter) => patch({ attemptFilter })} options={attemptOptions} />
              <input value={value.fromTime} onChange={(e) => patch({ fromTime: e.target.value })} placeholder="起始 ISO 时间" className="theme-input-surface h-8 w-36 rounded-md px-2 text-[11px] text-zinc-200" />
              <input value={value.toTime} onChange={(e) => patch({ toTime: e.target.value })} placeholder="结束 ISO 时间" className="theme-input-surface h-8 w-36 rounded-md px-2 text-[11px] text-zinc-200" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
