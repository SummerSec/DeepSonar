import { useEffect, useMemo, useRef, useState } from "react";
import {
  CircleCheck,
  Clock,
  Info,
  RotateCw,
  Search,
  TriangleAlert,
  Wrench,
} from "kubai-icons-react";
import type {
  RuntimeImageToolObservationEntry,
  RuntimeImageToolsObservabilityResponse,
  RuntimeToolObservationStatus,
} from "@deepsonar/shared-types";
import { SearchableSelect } from "../../SearchableSelect";
import { EmptyState, formatTime } from "../../ui";
import {
  fetchRuntimeImageToolsObservability,
  RuntimeImageToolsHttpError,
} from "./runtime-image-tools-api";

const STATUS_META: Record<RuntimeToolObservationStatus, { label: string; badgeClass: string; hint: string }> = {
  observed_used: {
    label: "已观测使用",
    badgeClass: "border-emerald-400/25 bg-emerald-400/[.09] text-emerald-500",
    hint: "已采集运行中出现白名单工具直接调用",
  },
  no_direct_usage_observed: {
    label: "未见直接调用",
    badgeClass: "border-[var(--line)] bg-[var(--panel-subtle)] text-[var(--muted)]",
    hint: "该版本全部运行均已采集，未见直接命令调用",
  },
  partial_no_usage_observed: {
    label: "部分未采集",
    badgeClass: "border-amber-400/25 bg-amber-400/[.09] text-amber-500",
    hint: "已采集运行中未见调用，另有未采集的历史运行",
  },
  uncollected: {
    label: "未采集",
    badgeClass: "border-sky-400/25 bg-sky-400/[.09] text-sky-500",
    hint: "已有运行，尚无观测数据",
  },
  no_runs: {
    label: "无运行",
    badgeClass: "border-[var(--line)] bg-[var(--panel-subtle)] text-[var(--muted)]",
    hint: "该镜像版本暂无任务运行",
  },
};

const STATUS_OPTIONS: ReadonlyArray<{ value: "" | RuntimeToolObservationStatus; label: string }> = [
  { value: "", label: "全部观测状态" },
  { value: "observed_used", label: "已观测使用" },
  { value: "no_direct_usage_observed", label: "未见直接调用" },
  { value: "partial_no_usage_observed", label: "部分未采集" },
  { value: "uncollected", label: "未采集" },
  { value: "no_runs", label: "无运行" },
];

function formatNullableMetric(value: number | null): string {
  return value === null ? "—" : String(value);
}

function formatCoverageRatio(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${Math.round(ratio * 100)}%`;
}

function ObservationStatusBadge({ status }: { status: RuntimeToolObservationStatus }) {
  const meta = STATUS_META[status];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
      title={meta.hint}
    >
      {status === "observed_used" ? (
        <CircleCheck size={12} trigger="none" />
      ) : status === "partial_no_usage_observed" ? (
        <TriangleAlert size={12} trigger="none" />
      ) : status === "uncollected" || status === "no_runs" ? (
        <Clock size={12} trigger="none" />
      ) : (
        <Wrench size={12} trigger="none" />
      )}
      {meta.label}
    </span>
  );
}

export interface RuntimeImageToolsObservabilityPanelProps {
  projectId?: string;
  imageOptions?: ReadonlyArray<{ image_key: string; name: string }>;
  /** 仅用于测试或 Storybook 注入加载函数 */
  fetcher?: typeof fetchRuntimeImageToolsObservability;
}

export function RuntimeImageToolsObservabilityPanel({
  projectId,
  imageOptions = [],
  fetcher = fetchRuntimeImageToolsObservability,
}: RuntimeImageToolsObservabilityPanelProps) {
  const [imageKey, setImageKey] = useState("");
  const [versionId, setVersionId] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | RuntimeToolObservationStatus>("");
  const [search, setSearch] = useState("");
  const [includeHistorical, setIncludeHistorical] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const [data, setData] = useState<RuntimeImageToolsObservabilityResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ status: number | null; message: string } | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;
    setLoading(true);
    setError(null);

    void fetcher({
      projectId,
      imageKey: imageKey || undefined,
      versionId: versionId || undefined,
      includeHistorical,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        setData(res);
      })
      .catch((cause) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        if (cause instanceof RuntimeImageToolsHttpError) {
          setError({ status: cause.status, message: cause.message });
        } else {
          setError({
            status: null,
            message: cause instanceof Error ? cause.message : String(cause),
          });
        }
        setData(null);
      })
      .finally(() => {
        if (!controller.signal.aborted && generation === generationRef.current) {
          setLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [fetcher, imageKey, versionId, includeHistorical, projectId, refreshTick]);

  const availableVersions = useMemo(() => {
    const list = data?.versions ?? [];
    if (!imageKey) return list;
    return list.filter((item) => item.image_key === imageKey);
  }, [data?.versions, imageKey]);

  const availableImages = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of imageOptions) {
      map.set(option.image_key, option.name);
    }
    for (const version of data?.versions ?? []) {
      if (!map.has(version.image_key)) {
        map.set(version.image_key, version.image_name);
      }
    }
    return [...map.entries()].map(([key, name]) => ({ image_key: key, name }));
  }, [imageOptions, data?.versions]);

  const summary = data?.summary ?? null;
  const items = useMemo<RuntimeImageToolObservationEntry[]>(() => {
    const raw = data?.items ?? [];
    const q = search.trim().toLowerCase();
    return raw.filter((item) => {
      if (statusFilter && item.observation_status !== statusFilter) return false;
      if (q) {
        const hay = `${item.image_key} ${item.image_name} ${item.version} ${item.tool_name} ${item.source ?? ""} ${(item.capabilities ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data?.items, statusFilter, search]);

  return (
    <div className="space-y-4">
      <div className="surface-shell">
        <div className="surface-core flex flex-col gap-3 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-[15px] font-medium text-[var(--text)]">镜像工具直接调用观测</h2>
            </div>
            <button
              type="button"
              className="secondary-button shrink-0"
              disabled={loading}
              onClick={() => setRefreshTick((tick) => tick + 1)}
            >
              <RotateCw size={14} trigger="auto" />
              <span>刷新</span>
            </button>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <label className="selector-search min-w-0 lg:col-span-2">
              <Search size={14} trigger="none" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索工具名、镜像 key 或能力标签"
                aria-label="搜索镜像工具"
              />
            </label>
            <SearchableSelect
              value={imageKey}
              onChange={(next) => {
                setImageKey(next);
                setVersionId("");
              }}
              placeholder="全部镜像"
              ariaLabel="筛选镜像"
              className="w-full [&>button]:w-full"
              options={[
                { value: "", label: "全部镜像" },
                ...availableImages.map((option) => ({
                  value: option.image_key,
                  label: option.name,
                  hint: option.image_key,
                })),
              ]}
            />
            <SearchableSelect
              value={versionId}
              onChange={setVersionId}
              placeholder="全部版本"
              ariaLabel="筛选镜像版本"
              className="w-full [&>button]:w-full"
              options={[
                { value: "", label: "全部版本" },
                ...availableVersions.map((version) => ({
                  value: version.runtime_image_version_id,
                  label: `${version.image_key} · ${version.version}`,
                  hint: version.is_current_latest_trusted ? "当前" : "历史",
                })),
              ]}
            />
            <SearchableSelect
              value={statusFilter}
              onChange={(next) => setStatusFilter(next as "" | RuntimeToolObservationStatus)}
              placeholder="全部观测状态"
              ariaLabel="筛选观测状态"
              searchable={false}
              clearable={false}
              className="w-full [&>button]:w-full"
              options={STATUS_OPTIONS.map((option) => ({
                value: option.value,
                label: option.label,
              }))}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[var(--muted)]">
              <input
                type="checkbox"
                checked={includeHistorical}
                onChange={(event) => {
                  const next = event.target.checked;
                  setIncludeHistorical(next);
                  if (!next && versionId) {
                    const selected = (data?.versions ?? []).find(
                      (version) => version.runtime_image_version_id === versionId,
                    );
                    if (!selected || !selected.is_current_latest_trusted) {
                      setVersionId("");
                    }
                  }
                }}
              />
              <span>包含历史非当前可信版本</span>
            </label>
            {data?.generated_at && (
              <span className="font-mono text-[11px] text-[var(--muted)]">
                更新于 {formatTime(data.generated_at)}
              </span>
            )}
          </div>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-400/25 bg-red-400/[.07] px-4 py-3 text-sm text-red-400"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {error.status === 403
                ? `无权查看镜像工具观测（需要 images:read 权限）：${error.message}`
                : `读取镜像工具观测失败${error.status ? `（HTTP ${error.status}）` : ""}：${error.message}`}
            </span>
            {error.status !== 403 && (
              <button
                type="button"
                className="secondary-button shrink-0"
                onClick={() => setRefreshTick((tick) => tick + 1)}
              >
                <RotateCw size={13} trigger="auto" />
                <span>重试</span>
              </button>
            )}
          </div>
        </div>
      )}

      {!error && summary && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">工具清单条目</div>
            <div className="mt-1 font-mono text-xl text-[var(--text)]">{summary.tool_entry_count}</div>
            <div className="theme-muted mt-0.5 text-[11px]">{summary.version_count} 个镜像版本</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">已观测使用</div>
            <div className="mt-1 font-mono text-xl text-emerald-500">{summary.observed_used_count}</div>
            <div className="theme-muted mt-0.5 text-[11px]">未见调用 {summary.no_direct_usage_observed_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">未采集 / 部分未采集</div>
            <div className="mt-1 font-mono text-xl text-sky-500">
              {summary.uncollected_count} / {summary.partial_no_usage_observed_count}
            </div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">无运行条目</div>
            <div className="mt-1 font-mono text-xl text-[var(--text)]">{summary.no_runs_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3 col-span-2 lg:col-span-1">
            <div className="theme-muted text-[11px]">运行采集覆盖率</div>
            <div className="mt-1 font-mono text-xl text-[var(--text)]">
              {formatCoverageRatio(summary.coverage_ratio)}
            </div>
            <div className="theme-muted mt-0.5 text-[11px]">
              {summary.observed_jobs} / {summary.total_jobs} 个运行
            </div>
          </div>
        </div>
      )}

      {!error && loading && (
        <div className="theme-surface rounded-xl border p-6 text-center text-sm text-[var(--muted)]">
          正在加载镜像工具观测数据…
        </div>
      )}

      {!error && !loading && items.length === 0 && (
        <EmptyState
          title="没有匹配的镜像工具观测记录"
          hint={includeHistorical ? "可调整搜索词或筛选条件后重试" : "当前仅显示最新可信版本；可勾选「包含历史非当前可信版本」查看更多"}
        />
      )}

      {!error && !loading && items.length > 0 && (
        <div className="surface-shell overflow-hidden">
          <div className="surface-core overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-[12px]">
              <thead>
                <tr className="theme-divider border-b text-[11px] text-[var(--muted)]">
                  <th className="px-4 py-2.5 font-medium">工具</th>
                  <th className="px-4 py-2.5 font-medium">镜像与版本</th>
                  <th className="px-4 py-2.5 font-medium">观测状态</th>
                  <th className="px-4 py-2.5 font-medium text-right">直接调用次数</th>
                  <th className="px-4 py-2.5 font-medium text-right">涉及任务</th>
                  <th className="px-4 py-2.5 font-medium text-right">涉及项目</th>
                  <th className="px-4 py-2.5 font-medium text-right">采集覆盖</th>
                  <th className="px-4 py-2.5 font-medium">最近观测</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={`${item.runtime_image_version_id}:${item.tool_name}`}
                    className="theme-divider border-b last:border-b-0"
                  >
                    <td className="px-4 py-2.5 align-top">
                      <div className="font-mono font-medium text-[var(--text)]">{item.tool_name}</div>
                      <div className="theme-muted mt-0.5 text-[11px]">
                        {item.tool_version || "未知版本"}
                        {item.source ? ` · ${item.source}` : ""}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 align-top">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[var(--text)]">{item.image_key}</span>
                        <span
                          className={`rounded-full border px-1.5 py-0.5 text-[10px] ${
                            item.is_current_latest_trusted
                              ? "border-emerald-400/25 bg-emerald-400/[.08] text-emerald-500"
                              : "border-[var(--line)] bg-[var(--panel-subtle)] text-[var(--muted)]"
                          }`}
                        >
                          {item.is_current_latest_trusted ? "当前最新可信" : "历史版本"}
                        </span>
                      </div>
                      <div className="theme-muted mt-0.5 font-mono text-[11px]">{item.version}</div>
                    </td>
                    <td className="px-4 py-2.5 align-top">
                      <ObservationStatusBadge status={item.observation_status} />
                    </td>
                    <td className="px-4 py-2.5 align-top text-right font-mono text-[var(--text)]">
                      {formatNullableMetric(item.invocation_count)}
                    </td>
                    <td className="px-4 py-2.5 align-top text-right font-mono text-[var(--text)]">
                      {formatNullableMetric(item.used_jobs)}
                    </td>
                    <td className="px-4 py-2.5 align-top text-right font-mono text-[var(--text)]">
                      {formatNullableMetric(item.used_projects)}
                    </td>
                    <td className="px-4 py-2.5 align-top text-right font-mono text-[var(--muted)]">
                      {item.observed_jobs_on_version}/{item.total_jobs_on_version}
                    </td>
                    <td className="px-4 py-2.5 align-top font-mono text-[11px] text-[var(--muted)]">
                      {item.last_observed_at ? formatTime(item.last_observed_at) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!error && data && data.data_notes.length > 0 && (
        <details className="theme-surface rounded-xl border p-3 text-[12px] text-[var(--muted)]">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-[var(--text)]">
            <Info size={14} trigger="none" />
            <span>统计口径</span>
          </summary>
          <ul className="mt-1.5 space-y-1 leading-5">
            {data.data_notes.map((note, idx) => (
              <li key={idx}>· {note}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
