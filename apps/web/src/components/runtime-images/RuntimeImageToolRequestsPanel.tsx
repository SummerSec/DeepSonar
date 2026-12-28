import { useEffect, useMemo, useRef, useState } from "react";
import {
  Ban,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  Clock,
  GitMerge,
  Info,
  MessageSquarePlus,
  RotateCw,
  Search,
  ShieldCheck,
  ThumbsUp,
} from "kubai-icons-react";
import type {
  ReviewToolRequestBody,
  RuntimeImageToolRequestItem,
  RuntimeImageToolRequestsResponse,
  RuntimeToolKind,
  RuntimeToolRequestStatus,
} from "@deepsonar/shared-types";
import { EmptyState, formatTime } from "../../ui";
import {
  createRuntimeImageToolRequest,
  fetchRuntimeImageToolRequests,
  reviewRuntimeImageToolRequest,
  RuntimeImageToolsHttpError,
  supportRuntimeImageToolRequest,
} from "./runtime-image-tools-api";

const STATUS_META: Record<RuntimeToolRequestStatus, { label: string; badgeClass: string }> = {
  open: {
    label: "待审议",
    badgeClass: "border-sky-400/25 bg-sky-400/[.09] text-sky-500",
  },
  under_review: {
    label: "审议中",
    badgeClass: "border-amber-400/25 bg-amber-400/[.09] text-amber-500",
  },
  planned: {
    label: "已规划",
    badgeClass: "border-indigo-400/25 bg-indigo-400/[.09] text-indigo-400",
  },
  implemented: {
    label: "已上线",
    badgeClass: "border-emerald-400/25 bg-emerald-400/[.09] text-emerald-500",
  },
  rejected: {
    label: "已拒绝",
    badgeClass: "border-red-400/25 bg-red-400/[.09] text-red-400",
  },
  merged: {
    label: "已合并",
    badgeClass: "border-[var(--line)] bg-[var(--panel-subtle)] text-[var(--muted)]",
  },
};

const KIND_LABELS: Record<RuntimeToolKind, string> = {
  cli: "CLI 命令",
  python_package: "Python 包",
  script: "脚本工具",
  security_tool: "安全工具",
  other: "其他",
};

const REVIEW_STATUS_OPTIONS: ReadonlyArray<{ value: ReviewToolRequestBody["status"]; label: string }> = [
  { value: "under_review", label: "审议中" },
  { value: "planned", label: "已规划" },
  { value: "implemented", label: "已上线" },
  { value: "rejected", label: "已拒绝" },
  { value: "merged", label: "合并至已有需求" },
  { value: "open", label: "退回待审议" },
];

function StatusBadge({ status }: { status: RuntimeToolRequestStatus }) {
  const meta = STATUS_META[status];
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}>
      {status === "implemented" ? (
        <CircleCheck size={12} trigger="none" />
      ) : status === "rejected" ? (
        <Ban size={12} trigger="none" />
      ) : status === "merged" ? (
        <GitMerge size={12} trigger="none" />
      ) : status === "planned" ? (
        <ShieldCheck size={12} trigger="none" />
      ) : (
        <Clock size={12} trigger="none" />
      )}
      {meta.label}
    </span>
  );
}

export interface RuntimeImageToolRequestsPanelProps {
  projectId?: string;
  canManage: boolean;
  canApprove: boolean;
  imageOptions?: ReadonlyArray<{ image_key: string; name: string }>;
  fetcher?: typeof fetchRuntimeImageToolRequests;
  creator?: typeof createRuntimeImageToolRequest;
  supporter?: typeof supportRuntimeImageToolRequest;
  reviewer?: typeof reviewRuntimeImageToolRequest;
}

export function RuntimeImageToolRequestsPanel({
  projectId,
  canManage,
  canApprove,
  imageOptions = [],
  fetcher = fetchRuntimeImageToolRequests,
  creator = createRuntimeImageToolRequest,
  supporter = supportRuntimeImageToolRequest,
  reviewer = reviewRuntimeImageToolRequest,
}: RuntimeImageToolRequestsPanelProps) {
  const [targetImageKey, setTargetImageKey] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | RuntimeToolRequestStatus>("");
  const [kindFilter, setKindFilter] = useState<"" | RuntimeToolKind>("");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<"jobs" | "projects" | "newest">("jobs");
  const [refreshTick, setRefreshTick] = useState(0);

  const [data, setData] = useState<RuntimeImageToolRequestsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ status: number | null; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [reviewForm, setReviewForm] = useState<{
    status: ReviewToolRequestBody["status"];
    decision_reason: string;
    resolved_in_version: string;
    merged_into_id: string;
  }>({
    status: "under_review",
    decision_reason: "",
    resolved_in_version: "",
    merged_into_id: "",
  });

  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState({
    target_image_key: imageOptions[0]?.image_key ?? "deepsonar-base",
    tool_name: "",
    tool_kind: "cli" as RuntimeToolKind,
    reason: "",
    suggested_source: "",
  });

  const generationRef = useRef(0);
  const canMutatePlatform = !projectId && canManage;
  const canReviewPlatform = !projectId && canApprove;

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;
    setLoading(true);
    setError(null);

    void fetcher({
      projectId,
      targetImageKey: targetImageKey || undefined,
      status: statusFilter || undefined,
      toolKind: kindFilter || undefined,
      search: search.trim() || undefined,
      sort,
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
  }, [fetcher, projectId, targetImageKey, statusFilter, kindFilter, search, sort, refreshTick]);

  const availableImages = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of imageOptions) {
      map.set(option.image_key, option.name);
    }
    for (const item of data?.items ?? []) {
      if (!map.has(item.target_image_key)) {
        map.set(item.target_image_key, item.target_image_name ?? item.target_image_key);
      }
    }
    return [...map.entries()].map(([key, name]) => ({ image_key: key, name }));
  }, [imageOptions, data?.items]);

  const items: RuntimeImageToolRequestItem[] = data?.items ?? [];
  const summary = data?.summary ?? null;

  const handleCreate = async () => {
    setBusyId("create");
    setActionError(null);
    setNotice(null);
    try {
      const result = await creator({
        target_image_key: createForm.target_image_key.trim(),
        tool_name: createForm.tool_name.trim(),
        tool_kind: createForm.tool_kind,
        reason: createForm.reason.trim(),
        ...(createForm.suggested_source.trim() ? { suggested_source: createForm.suggested_source.trim() } : {}),
      });
      setNotice(
        result.action === "created"
          ? `已创建工具需求：${createForm.tool_name.trim()}`
          : `已归并到现有需求并记录认同（${result.action}）`,
      );
      setCreateForm((current) => ({ ...current, tool_name: "", reason: "", suggested_source: "" }));
      setShowCreate(false);
      setRefreshTick((tick) => tick + 1);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleSupport = async (item: RuntimeImageToolRequestItem) => {
    setBusyId(`support:${item.id}`);
    setActionError(null);
    setNotice(null);
    try {
      const result = await supporter(item.id, {});
      setNotice(
        result.already_supported
          ? `你已认同过「${item.tool_name}」，未重复计数。`
          : `已认同「${item.tool_name}」（当前人工认同 ${result.human_support_count}）。`,
      );
      setRefreshTick((tick) => tick + 1);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  const openReview = (item: RuntimeImageToolRequestItem) => {
    setReviewingId(item.id);
    setActionError(null);
    setReviewForm({
      status: item.status === "open" ? "under_review" : item.status,
      decision_reason: item.decision_reason ?? "",
      resolved_in_version: item.resolved_in_version ?? "",
      merged_into_id: item.merged_into_id ?? "",
    });
  };

  const handleReviewSubmit = async (item: RuntimeImageToolRequestItem) => {
    setBusyId(`review:${item.id}`);
    setActionError(null);
    setNotice(null);
    try {
      await reviewer(item.id, {
        status: reviewForm.status,
        ...(reviewForm.decision_reason.trim() ? { decision_reason: reviewForm.decision_reason.trim() } : {}),
        ...(reviewForm.resolved_in_version.trim() ? { resolved_in_version: reviewForm.resolved_in_version.trim() } : {}),
        ...(reviewForm.status === "merged" && reviewForm.merged_into_id.trim()
          ? { merged_into_id: reviewForm.merged_into_id.trim() }
          : {}),
      });
      setNotice(`已更新「${item.tool_name}」审议状态为「${STATUS_META[reviewForm.status].label}」；此操作不会自动修改镜像。`);
      setReviewingId(null);
      setRefreshTick((tick) => tick + 1);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="surface-shell">
        <div className="surface-core flex flex-col gap-3 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-[15px] font-medium text-[var(--text)]">镜像工具需求与人工审议</h2>
              <p className="theme-muted mt-1 text-[12px] leading-5">
                汇总 Agent 与维护者提交的工具补充需求。认同数仅供决策参考，不会自动安装、删除或修改任何镜像、授权、角色或运行中任务。
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {canMutatePlatform && (
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => setShowCreate((value) => !value)}
                >
                  <MessageSquarePlus size={14} trigger="auto" />
                  <span>{showCreate ? "收起表单" : "提交工具需求"}</span>
                </button>
              )}
              <button
                type="button"
                className="secondary-button"
                disabled={loading}
                onClick={() => setRefreshTick((tick) => tick + 1)}
              >
                <RotateCw size={14} trigger="auto" />
                <span>刷新</span>
              </button>
            </div>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            <label className="selector-search min-w-0 lg:col-span-2">
              <Search size={14} trigger="none" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索工具名、目标镜像或来源建议"
                aria-label="搜索工具需求"
              />
            </label>
            <select
              className="field-input min-w-0"
              value={targetImageKey}
              aria-label="筛选目标镜像"
              onChange={(event) => setTargetImageKey(event.target.value)}
            >
              <option value="">全部目标镜像</option>
              {availableImages.map((option) => (
                <option key={option.image_key} value={option.image_key}>
                  {option.name}（{option.image_key}）
                </option>
              ))}
            </select>
            <select
              className="field-input min-w-0"
              value={statusFilter}
              aria-label="筛选需求状态"
              onChange={(event) => setStatusFilter(event.target.value as "" | RuntimeToolRequestStatus)}
            >
              <option value="">全部状态</option>
              <option value="open">待审议</option>
              <option value="under_review">审议中</option>
              <option value="planned">已规划</option>
              <option value="implemented">已上线</option>
              <option value="rejected">已拒绝</option>
              <option value="merged">已合并</option>
            </select>
            <select
              className="field-input min-w-0"
              value={kindFilter}
              aria-label="筛选工具类型"
              onChange={(event) => setKindFilter(event.target.value as "" | RuntimeToolKind)}
            >
              <option value="">全部类型</option>
              {Object.entries(KIND_LABELS).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="theme-muted">排序：</span>
              {([
                { value: "jobs", label: "认同任务数" },
                { value: "projects", label: "认同项目数" },
                { value: "newest", label: "最近更新" },
              ] as const).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={sort === option.value ? "primary-button !py-1 !text-[11px]" : "secondary-button !py-1 !text-[11px]"}
                  onClick={() => setSort(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {projectId && (
              <span className="text-[11px] text-amber-500">
                当前为项目只读视角；新增、认同与审议需在平台镜像页执行。
              </span>
            )}
          </div>
        </div>
      </div>

      {showCreate && canMutatePlatform && (
        <section className="surface-shell">
          <div className="surface-core grid gap-3 p-4 md:grid-cols-2">
            <div className="md:col-span-2">
              <h3 className="text-sm font-medium text-[var(--text)]">提交新的镜像工具需求</h3>
              <p className="theme-muted mt-0.5 text-[12px]">
                若同一镜像下已有同名需求，系统将自动归并并记录一次人工认同。
              </p>
            </div>
            <label>
              <span className="theme-muted mb-1 block text-[11px]">目标镜像 key</span>
              <input
                className="field-input w-full font-mono text-[12px]"
                list="runtime-tool-request-images"
                value={createForm.target_image_key}
                onChange={(event) => setCreateForm({ ...createForm, target_image_key: event.target.value })}
                placeholder="deepsonar-base"
              />
              <datalist id="runtime-tool-request-images">
                {availableImages.map((option) => (
                  <option key={option.image_key} value={option.image_key}>{option.name}</option>
                ))}
              </datalist>
            </label>
            <label>
              <span className="theme-muted mb-1 block text-[11px]">工具名称</span>
              <input
                className="field-input w-full font-mono text-[12px]"
                value={createForm.tool_name}
                onChange={(event) => setCreateForm({ ...createForm, tool_name: event.target.value })}
                placeholder="例如 jq、python-docx、nuclei"
              />
            </label>
            <label>
              <span className="theme-muted mb-1 block text-[11px]">工具类型</span>
              <select
                className="field-input w-full"
                value={createForm.tool_kind}
                onChange={(event) => setCreateForm({ ...createForm, tool_kind: event.target.value as RuntimeToolKind })}
              >
                {Object.entries(KIND_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="theme-muted mb-1 block text-[11px]">建议来源（可选）</span>
              <input
                className="field-input w-full"
                value={createForm.suggested_source}
                onChange={(event) => setCreateForm({ ...createForm, suggested_source: event.target.value })}
                placeholder="例如 apt / pip / 官方发行包说明"
              />
            </label>
            <label className="md:col-span-2">
              <span className="theme-muted mb-1 block text-[11px]">需求理由（至少 4 字）</span>
              <textarea
                className="field-input min-h-[72px] w-full resize-y py-2"
                value={createForm.reason}
                onChange={(event) => setCreateForm({ ...createForm, reason: event.target.value })}
                placeholder="说明缺少此工具导致的任务阻断或效率问题"
              />
            </label>
            <div className="md:col-span-2 flex justify-end gap-2">
              <button type="button" className="secondary-button" onClick={() => setShowCreate(false)}>
                取消
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={
                  busyId === "create"
                  || !createForm.target_image_key.trim()
                  || !createForm.tool_name.trim()
                  || createForm.reason.trim().length < 4
                }
                onClick={() => void handleCreate()}
              >
                {busyId === "create" ? "提交中…" : "提交需求"}
              </button>
            </div>
          </div>
        </section>
      )}

      {notice && (
        <div className="rounded-xl border border-emerald-400/25 bg-emerald-400/[.07] px-4 py-3 text-sm text-emerald-500">
          {notice}
        </div>
      )}
      {actionError && (
        <div role="alert" className="rounded-xl border border-red-400/25 bg-red-400/[.07] px-4 py-3 text-sm text-red-400">
          {actionError}
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl border border-red-400/25 bg-red-400/[.07] px-4 py-3 text-sm text-red-400">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {error.status === 403
                ? `无权查看镜像工具需求（需要 images:read 权限）：${error.message}`
                : `读取镜像工具需求失败${error.status ? `（HTTP ${error.status}）` : ""}：${error.message}`}
            </span>
            {error.status !== 403 && (
              <button type="button" className="secondary-button shrink-0" onClick={() => setRefreshTick((tick) => tick + 1)}>
                <RotateCw size={13} trigger="auto" />
                <span>重试</span>
              </button>
            )}
          </div>
        </div>
      )}

      {!error && summary && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">需求总数</div>
            <div className="mt-1 font-mono text-lg text-[var(--text)]">{summary.total_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">待审议</div>
            <div className="mt-1 font-mono text-lg text-sky-500">{summary.open_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">审议中</div>
            <div className="mt-1 font-mono text-lg text-amber-500">{summary.under_review_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">已规划</div>
            <div className="mt-1 font-mono text-lg text-indigo-400">{summary.planned_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">已上线</div>
            <div className="mt-1 font-mono text-lg text-emerald-500">{summary.implemented_count}</div>
          </div>
          <div className="theme-surface rounded-xl border p-3">
            <div className="theme-muted text-[11px]">已拒绝</div>
            <div className="mt-1 font-mono text-lg text-red-400">{summary.rejected_count}</div>
          </div>
        </div>
      )}

      {!error && loading && (
        <div className="theme-surface rounded-xl border p-6 text-center text-sm text-[var(--muted)]">
          正在加载镜像工具需求…
        </div>
      )}

      {!error && !loading && items.length === 0 && (
        <EmptyState
          title="暂无匹配的镜像工具需求"
          hint={canMutatePlatform ? "可点击右上角「提交工具需求」，或等待 Agent 在任务中非阻塞反馈" : "可调整筛选条件后重试"}
        />
      )}

      {!error && !loading && items.length > 0 && (
        <div className="space-y-3">
          {items.map((item) => {
            const expanded = Boolean(expandedIds[item.id]);
            const isReviewing = reviewingId === item.id;
            return (
              <article key={item.id} className="surface-shell">
                <div className="surface-core p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-mono text-[14px] font-semibold text-[var(--text)]">{item.tool_name}</h3>
                        <StatusBadge status={item.status} />
                        <span className="theme-chip rounded-full px-2 py-0.5 text-[11px] text-[var(--muted)]">
                          {KIND_LABELS[item.tool_kind]}
                        </span>
                        <span className="theme-chip rounded-full px-2 py-0.5 font-mono text-[11px] text-[var(--muted)]">
                          {item.target_image_key}
                        </span>
                        {item.merged_children_count > 0 && (
                          <span className="rounded-full border border-[var(--line)] px-2 py-0.5 text-[11px] text-[var(--muted)]">
                            含 {item.merged_children_count} 条已合并子需求
                          </span>
                        )}
                      </div>
                      <div className="theme-muted mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
                        <span>来源：{item.created_by_kind === "agent" ? "Agent 提报" : "维护者提报"}</span>
                        {item.suggested_source && <span>建议来源：{item.suggested_source}</span>}
                        {item.resolved_in_version && <span>落地版本：{item.resolved_in_version}</span>}
                        <span>更新于 {formatTime(item.updated_at)}</span>
                      </div>
                      {item.decision_reason && (
                        <p className="mt-2 rounded-lg border border-[var(--line)] bg-[var(--panel-subtle)] px-3 py-2 text-[12px] leading-5 text-[var(--text)]">
                          审议结论：{item.decision_reason}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <div className="theme-surface rounded-lg border px-2.5 py-1.5 text-center">
                        <div className="theme-muted text-[10px]">任务认同</div>
                        <div className="font-mono text-sm font-semibold text-[var(--text)]">{item.support_job_count}</div>
                      </div>
                      <div className="theme-surface rounded-lg border px-2.5 py-1.5 text-center">
                        <div className="theme-muted text-[10px]">项目认同</div>
                        <div className="font-mono text-sm font-semibold text-[var(--text)]">{item.support_project_count}</div>
                      </div>
                      <div className="theme-surface rounded-lg border px-2.5 py-1.5 text-center">
                        <div className="theme-muted text-[10px]">人工认同</div>
                        <div className="font-mono text-sm font-semibold text-[var(--text)]">{item.human_support_count}</div>
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => setExpandedIds((prev) => ({ ...prev, [item.id]: !expanded }))}
                    >
                      {expanded ? <ChevronDown size={13} trigger="auto" /> : <ChevronRight size={13} trigger="auto" />}
                      <span>{expanded ? "收起理由" : `查看理由（${item.recent_reasons.length}）`}</span>
                    </button>
                    {canMutatePlatform && item.status !== "merged" && (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={busyId === `support:${item.id}` || item.current_actor_supported}
                        onClick={() => void handleSupport(item)}
                      >
                        <ThumbsUp size={13} trigger="auto" />
                        <span>{item.current_actor_supported ? "已认同" : "+1 认同"}</span>
                      </button>
                    )}
                    {canReviewPlatform && item.status !== "merged" && (
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => (isReviewing ? setReviewingId(null) : openReview(item))}
                      >
                        <ShieldCheck size={13} trigger="auto" />
                        <span>{isReviewing ? "取消审议" : "人工审议"}</span>
                      </button>
                    )}
                  </div>

                  {expanded && (
                    <div className="theme-input-surface mt-3 rounded-xl border border-[var(--line)] p-3">
                      {item.recent_reasons.length === 0 ? (
                        <p className="theme-muted text-[12px]">当前权限范围内没有可展示的理由记录。</p>
                      ) : (
                        <ul className="space-y-2">
                          {item.recent_reasons.map((entry, idx) => (
                            <li key={`${idx}:${entry.created_at}`} className="text-[12px] leading-5">
                              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--muted)]">
                                <span>{entry.voter_kind === "agent" ? "Agent" : "维护者"}</span>
                                {entry.job_id && <span className="font-mono">Job {entry.job_id.slice(0, 8)}</span>}
                                {entry.actor_id && <span>{entry.actor_id}</span>}
                                <span>{formatTime(entry.created_at)}</span>
                              </div>
                              <p className="mt-0.5 break-words text-[var(--text)]">{entry.reason}</p>
                              {entry.suggested_source && (
                                <p className="theme-muted mt-0.5 text-[11px]">建议来源：{entry.suggested_source}</p>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {item.reasons_truncated && (
                        <p className="theme-muted mt-2 text-[11px]">仅展示最近 10 条可见理由。</p>
                      )}
                    </div>
                  )}

                  {isReviewing && canReviewPlatform && (
                    <div className="theme-surface mt-3 rounded-xl border p-3">
                      <p className="theme-muted mb-2 text-[11px] leading-5">
                        人工审议仅更新该需求的治理结论，不会自动安装、删除或修改任何镜像、授权、角色或运行中任务。
                      </p>
                      <div className="grid gap-2 md:grid-cols-2">
                        <label>
                          <span className="theme-muted mb-1 block text-[11px]">审议状态</span>
                          <select
                            className="field-input w-full"
                            value={reviewForm.status}
                            onChange={(event) =>
                              setReviewForm((current) => ({
                                ...current,
                                status: event.target.value as ReviewToolRequestBody["status"],
                              }))
                            }
                          >
                            {REVIEW_STATUS_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value}>{option.label}</option>
                            ))}
                          </select>
                        </label>
                        {reviewForm.status === "merged" ? (
                          <label>
                            <span className="theme-muted mb-1 block text-[11px]">合并至目标需求 ID</span>
                            <input
                              className="field-input w-full font-mono text-[12px]"
                              value={reviewForm.merged_into_id}
                              onChange={(event) =>
                                setReviewForm((current) => ({ ...current, merged_into_id: event.target.value }))
                              }
                              placeholder="规范需求 UUID"
                            />
                          </label>
                        ) : (
                          <label>
                            <span className="theme-muted mb-1 block text-[11px]">落地镜像版本（可选）</span>
                            <input
                              className="field-input w-full font-mono text-[12px]"
                              value={reviewForm.resolved_in_version}
                              onChange={(event) =>
                                setReviewForm((current) => ({ ...current, resolved_in_version: event.target.value }))
                              }
                              placeholder="例如 1.4.0"
                            />
                          </label>
                        )}
                        <label className="md:col-span-2">
                          <span className="theme-muted mb-1 block text-[11px]">审议说明</span>
                          <textarea
                            className="field-input min-h-[60px] w-full resize-y py-2"
                            value={reviewForm.decision_reason}
                            onChange={(event) =>
                              setReviewForm((current) => ({ ...current, decision_reason: event.target.value }))
                            }
                            placeholder="记录采纳、拒绝、规划或合并依据"
                          />
                        </label>
                      </div>
                      <div className="mt-3 flex justify-end gap-2">
                        <button type="button" className="secondary-button" onClick={() => setReviewingId(null)}>
                          取消
                        </button>
                        <button
                          type="button"
                          className="primary-button"
                          disabled={
                            busyId === `review:${item.id}`
                            || (reviewForm.status === "merged" && !reviewForm.merged_into_id.trim())
                          }
                          onClick={() => void handleReviewSubmit(item)}
                        >
                          {busyId === `review:${item.id}` ? "保存中…" : "保存审议结果"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {!error && data && data.data_notes.length > 0 && (
        <div className="theme-surface rounded-xl border p-3 text-[12px] text-[var(--muted)]">
          <div className="flex items-center gap-1.5 font-medium text-[var(--text)]">
            <Info size={14} trigger="none" />
            <span>治理规则说明</span>
          </div>
          <ul className="mt-1.5 space-y-1 leading-5">
            {data.data_notes.map((note, idx) => (
              <li key={idx}>· {note}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
