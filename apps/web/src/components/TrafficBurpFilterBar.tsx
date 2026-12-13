import { ArrowClockwise, FunnelSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { SearchableMultiSelect } from "../SearchableSelect";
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
  fromTime: "",
  toTime: "",
};

const HISTORY_TABS: Array<{ id: BurpHistoryTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "http", label: "HTTP" },
  { id: "websocket", label: "WebSocket" },
  { id: "dns", label: "DNS" },
  { id: "other", label: "其他" },
];

const METHOD_LIST = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];
const STATUS_LIST = [
  { id: "2xx", label: "2xx" },
  { id: "3xx", label: "3xx" },
  { id: "4xx", label: "4xx" },
  { id: "5xx", label: "5xx" },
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
  { value: "complete", label: "完整" },
  { value: "truncated", label: "截断" },
  { value: "interrupted", label: "中断" },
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
  if (f.inScopeOnly) chips.push("仅范围内");
  if (f.hasParams) chips.push("仅带参数");
  if (f.hideStatic) chips.push("隐藏静态资源");
  if (f.methods.length) chips.push(`方法 ${f.methods.join("/")}`);
  if (f.statusClasses.length) chips.push(`状态 ${f.statusClasses.join("/")}`);
  if (f.mimeTypes.length) chips.push(`MIME ${f.mimeTypes.join("/")}`);
  if (f.showExtensions.trim()) chips.push(`仅后缀 ${f.showExtensions.trim()}`);
  if (f.hideExtensions.trim()) chips.push(`隐藏后缀 ${f.hideExtensions.trim()}`);
  if (f.q.trim()) {
    const flags = [f.regex ? "正则" : "", f.caseSensitive ? "大小写" : "", f.negativeSearch ? "反选" : ""].filter(Boolean).join(",");
    chips.push(`搜索 "${f.q.trim()}"${flags ? ` [${flags}]` : ""}`);
  }
  if (f.targetIps.length) chips.push(`目标 IP ${f.targetIps.map(ipOptionLabel).join(", ")}`);
  if (f.egressIps.length) chips.push(`出口 IP ${f.egressIps.map(ipOptionLabel).join(", ")}`);
  if (f.targetHosts.length) chips.push(`域名 ${f.targetHosts.join(", ")}`);
  if (f.protocols.length) chips.push(`协议 ${f.protocols.join("/")}`);
  if (f.captureStatuses.length) chips.push(`采集 ${f.captureStatuses.join("/")}`);
  if (f.trafficClasses.length) chips.push(`类型 ${f.trafficClasses.join("/")}`);
  if (f.agentInstanceIds.length) chips.push(`Agent ${f.agentInstanceIds.map(agentOptionLabel).join(", ")}`);
  if (f.fromTime.trim() || f.toTime.trim()) chips.push(`时间 ${f.fromTime.trim() || "…"} ~ ${f.toTime.trim() || "…"}`);
  return chips;
}

export interface TrafficBurpFilterBarProps {
  value: BurpFilterState;
  facets?: TrafficQueryFacets;
  scopeHeader?: ReactNode;
  scopeChips?: readonly string[];
  hasScopeFilter?: boolean;
  onChange: (next: BurpFilterState) => void;
  onReset: () => void;
  onRefresh: () => void;
  total: number | null;
}

export function TrafficBurpFilterBar({
  value,
  facets,
  scopeHeader,
  scopeChips = [],
  hasScopeFilter = false,
  onChange,
  onReset,
  onRefresh,
  total,
}: TrafficBurpFilterBarProps) {
  const [expanded, setExpanded] = useState(false);
  const patch = (partial: Partial<BurpFilterState>) => onChange({ ...value, ...partial });
  const burpChips = summarizeBurpFilter(value);
  const activeChips = [...scopeChips, ...burpChips];
  const hasAnyFilter = activeChips.length > 0 || hasScopeFilter || value.historyTab !== "all";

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

  return (
    <div className="traffic-filter-bar">
      {scopeHeader}
      {/* Row 1: 协议分段与快捷开关 */}
      <div className="traffic-filter-row">
        <div className="ds-segmented max-w-full flex-nowrap overflow-x-auto [scrollbar-width:none]" role="tablist" aria-label="流量协议分类">
          {HISTORY_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={value.historyTab === tab.id}
              onClick={() => patch({ historyTab: tab.id })}
              className={`ds-segmented-btn ${value.historyTab === tab.id ? "is-active" : ""}`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="traffic-quick-checks">
          <label className="ds-check-label text-[13px]">
            <input type="checkbox" checked={value.inScopeOnly} onChange={(e) => patch({ inScopeOnly: e.target.checked })} />
            仅范围内
          </label>
          <label className="ds-check-label text-[13px]">
            <input type="checkbox" checked={value.hasParams} onChange={(e) => patch({ hasParams: e.target.checked })} />
            仅带参数
          </label>
          <label className="ds-check-label text-[13px]">
            <input type="checkbox" checked={value.hideStatic} onChange={(e) => patch({ hideStatic: e.target.checked })} />
            隐藏静态资源
          </label>
        </div>
      </div>

      {/* Row 2: 统一搜索框与主工具按钮 */}
      <div className="traffic-filter-row">
        <div className="traffic-search-box">
          <MagnifyingGlass size={15} className="shrink-0 text-[var(--muted)]" aria-hidden="true" />
          <input
            value={value.q}
            onChange={(e) => patch({ q: e.target.value })}
            placeholder="搜索 URL、报文头或正文…"
            aria-label="搜索网络流量"
          />
          <button
            type="button"
            title="正则表达式"
            aria-pressed={value.regex}
            onClick={() => patch({ regex: !value.regex })}
            className={`traffic-search-flag ${value.regex ? "is-active" : ""}`}
          >
            .*
          </button>
          <button
            type="button"
            title="区分大小写"
            aria-pressed={value.caseSensitive}
            onClick={() => patch({ caseSensitive: !value.caseSensitive })}
            className={`traffic-search-flag ${value.caseSensitive ? "is-active" : ""}`}
          >
            Aa
          </button>
          <button
            type="button"
            title="反选排除匹配项"
            aria-pressed={value.negativeSearch}
            onClick={() => patch({ negativeSearch: !value.negativeSearch })}
            className={`traffic-search-flag ${value.negativeSearch ? "is-warn" : ""}`}
          >
            反选
          </button>
        </div>

        <div className="traffic-toolbar-actions">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className={`traffic-btn ${expanded || burpChips.length > 0 ? "is-active" : ""}`}
          >
            <FunnelSimple size={15} aria-hidden="true" />
            <span>{expanded ? "收起筛选" : `筛选${burpChips.length > 0 ? ` (${burpChips.length})` : ""}`}</span>
          </button>
          {hasAnyFilter && (
            <button type="button" onClick={onReset} className="traffic-btn">
              清空筛选
            </button>
          )}
          <button type="button" onClick={onRefresh} className="traffic-btn" aria-label="刷新流量列表">
            <ArrowClockwise size={15} aria-hidden="true" />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* 已启用条件摘要 */}
      {activeChips.length > 0 && (
        <div className="traffic-active-strip">
          <span className="ds-field-meta">
            匹配 {total ?? "…"} 条
          </span>
          {activeChips.map((chip) => (
            <span key={chip} className="ds-pill is-accent font-mono">
              {chip}
            </span>
          ))}
        </div>
      )}

      {/* 展开多维筛选区：2×2 细分隔线网格，无嵌套卡片 */}
      {expanded && (
        <div className="traffic-filter-drawer">
          <div className="traffic-filter-group">
            <div className="traffic-filter-group-title">搜索范围与请求方法</div>
            <div className="traffic-chip-row">
              {SEARCH_IN_LIST.map((loc) => {
                const on = value.searchIn.includes(loc.id);
                return (
                  <button
                    key={loc.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      const next = toggleArrayItem(value.searchIn, loc.id);
                      if (next.length > 0) patch({ searchIn: next });
                    }}
                    className={`traffic-toggle-chip ${on ? "is-active" : ""}`}
                  >
                    {loc.label}
                  </button>
                );
              })}
            </div>
            <div className="traffic-chip-row">
              {METHOD_LIST.map((m) => {
                const on = value.methods.includes(m);
                return (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={on}
                    onClick={() => patch({ methods: toggleArrayItem(value.methods, m) })}
                    className={`traffic-toggle-chip ${on ? "is-active" : ""}`}
                  >
                    {m}
                  </button>
                );
              })}
            </div>
            <div className="traffic-chip-row">
              {STATUS_LIST.map((s) => {
                const on = value.statusClasses.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => patch({ statusClasses: toggleArrayItem(value.statusClasses, s.id) })}
                    className={`traffic-toggle-chip ${on ? "is-active" : ""}`}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="traffic-filter-group">
            <div className="traffic-filter-group-title">MIME 与后缀</div>
            <div className="traffic-chip-row">
              {MIME_LIST.map((m) => {
                const on = value.mimeTypes.includes(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => patch({ mimeTypes: toggleArrayItem(value.mimeTypes, m.id) })}
                    className={`traffic-toggle-chip ${on ? "is-active" : ""}`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
            <div className="ds-grid-2">
              <label className="ds-field">
                <span className="ds-field-meta">仅显示后缀</span>
                <input
                  value={value.showExtensions}
                  onChange={(e) => patch({ showExtensions: e.target.value })}
                  placeholder="json,php,jsp"
                  className="theme-input-surface ds-input ds-input-mono"
                />
              </label>
              <label className="ds-field">
                <span className="ds-field-meta">隐藏后缀</span>
                <input
                  value={value.hideExtensions}
                  onChange={(e) => patch({ hideExtensions: e.target.value })}
                  placeholder="css,js,png,svg"
                  className="theme-input-surface ds-input ds-input-mono"
                />
              </label>
            </div>
          </div>

          <div className="traffic-filter-group">
            <div className="traffic-filter-group-title">协议与采集状态</div>
            <div className="ds-grid-3">
              <div className="ds-field">
                <span className="ds-field-meta">协议</span>
                <SearchableMultiSelect placeholder="全部协议" ariaLabel="按协议筛选" searchable clearable value={value.protocols} onChange={(protocols) => patch({ protocols })} options={PROTOCOL_OPTIONS} className="block [&>button]:w-full" />
              </div>
              <div className="ds-field">
                <span className="ds-field-meta">采集状态</span>
                <SearchableMultiSelect placeholder="全部状态" ariaLabel="按采集状态筛选" searchable clearable value={value.captureStatuses} onChange={(captureStatuses) => patch({ captureStatuses })} options={CAPTURE_STATUS_OPTIONS} className="block [&>button]:w-full" />
              </div>
              <div className="ds-field">
                <span className="ds-field-meta">流量类型</span>
                <SearchableMultiSelect placeholder="全部类型" ariaLabel="按流量类型筛选" searchable clearable value={value.trafficClasses} onChange={(trafficClasses) => patch({ trafficClasses })} options={TRAFFIC_CLASS_OPTIONS} className="block [&>button]:w-full" />
              </div>
            </div>
          </div>

          <div className="traffic-filter-group">
            <div className="traffic-filter-group-title">目标、归属与时间</div>
            <div className="ds-grid-2">
              <div className="ds-field">
                <span className="ds-field-meta">目标 IP</span>
                <SearchableMultiSelect placeholder="全部目标 IP" ariaLabel="按目标 IP 筛选" searchable clearable value={value.targetIps} onChange={(targetIps) => patch({ targetIps })} options={targetIpOptions} className="block [&>button]:w-full" />
              </div>
              <div className="ds-field">
                <span className="ds-field-meta">目标域名</span>
                <SearchableMultiSelect placeholder="全部域名" ariaLabel="按目标域名筛选" searchable clearable value={value.targetHosts} onChange={(targetHosts) => patch({ targetHosts })} options={targetHostOptions} className="block [&>button]:w-full" />
              </div>
              <div className="ds-field">
                <span className="ds-field-meta">出口 IP</span>
                <SearchableMultiSelect placeholder="全部出口 IP" ariaLabel="按出口 IP 筛选" searchable clearable value={value.egressIps} onChange={(egressIps) => patch({ egressIps })} options={egressIpOptions} className="block [&>button]:w-full" />
              </div>
              <div className="ds-field">
                <span className="ds-field-meta">Agent</span>
                <SearchableMultiSelect placeholder="全部 Agent" ariaLabel="按 Agent 筛选" searchable clearable value={value.agentInstanceIds} onChange={(agentInstanceIds) => patch({ agentInstanceIds })} options={agentOptions} className="block [&>button]:w-full" />
              </div>
            </div>
            <div className="ds-grid-2">
              <label className="ds-field">
                <span className="ds-field-meta">起始时间</span>
                <input value={value.fromTime} onChange={(e) => patch({ fromTime: e.target.value })} placeholder="ISO 时间，如 2026-12-13T00:00:00Z" className="theme-input-surface ds-input ds-input-mono" />
              </label>
              <label className="ds-field">
                <span className="ds-field-meta">结束时间</span>
                <input value={value.toTime} onChange={(e) => patch({ toTime: e.target.value })} placeholder="ISO 时间" className="theme-input-surface ds-input ds-input-mono" />
              </label>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
