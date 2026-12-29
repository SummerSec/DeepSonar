/**
 * 导入/导出面板
 * - project：项目数据包
 * - platform：平台配置（全局规则、角色、Skill 源、全局 RoleConfig、凭据元数据）
 */
import { DownloadSimple, UploadSimple, ArrowsClockwise } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type AssetHistorySummary, type DataExportRow, type ImportPreview, type ProjectExportBody } from "./api";
import { ApiRequestError } from "./login-error";
import { formatBytes } from "./shared-asset-display";
import { formatTime, HelpTip } from "./ui";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";
import { isAbortError, startSequentialPolling } from "./polling";
import {
  PROJECT_EXPORT_MODULES,
  PROJECT_PRESETS,
  buildProjectExportRequest,
  defaultProjectExportModules,
  type ProjectExportModuleId,
  type ProjectExportPreset,
} from "./transfer-export";

const PLATFORM_MODULES = [
  { id: "global_rules", label: "全局规则", hint: "调度并发、网络边界、关注策略、Finding 协议等" },
  { id: "agent_roles", label: "角色注册表", hint: "角色名称、标题与是否内置" },
  { id: "global_role_configs", label: "全局 RoleConfig", hint: "全局缺省运行配置（指令 / 工具 / 模块）" },
  { id: "skill_sources", label: "模块源", hint: "Skill / 插件 Git 源登记与同步元数据" },
  { id: "credentials", label: "凭据元数据", hint: "仅名称 / provider / 指纹等，不含 Secret 明文" },
] as const;

type PlatformModuleId = (typeof PLATFORM_MODULES)[number]["id"];

function ModulePicker<T extends string>({
  modules,
  selected,
  onToggle,
  onSelectAll,
  onClear,
}: {
  modules: readonly { id: T; label: string; hint: string }[];
  selected: ReadonlySet<T>;
  onToggle: (id: T) => void;
  onSelectAll: () => void;
  onClear: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="ds-field-label">导出模块</span>
        <button type="button" onClick={onSelectAll} className="ds-field-link">全选</button>
        <button type="button" onClick={onClear} className="ds-field-link">清空</button>
        <span className="ds-field-meta ml-auto">已选 {selected.size}/{modules.length}</span>
      </div>
      <div className="ds-grid-2">
        {modules.map((mod) => {
          const checked = selected.has(mod.id);
          return (
            <label key={mod.id} className={`ds-option-tile ${checked ? "is-selected" : ""}`}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => onToggle(mod.id)}
                className="mt-1"
              />
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-[var(--text)]">{mod.label}</span>
                <span className="mt-0.5 block text-[12px] leading-5 text-[var(--muted)]">{mod.hint}</span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function transferError(error: unknown) {
  if (error instanceof ApiRequestError && error.serverMessage) return error.serverMessage;
  return error instanceof Error ? error.message : "操作失败，请稍后重试。";
}

const moduleLabels: Record<string, string> = {
  ...Object.fromEntries([...PROJECT_EXPORT_MODULES, ...PLATFORM_MODULES].map(m => [m.id, m.label])),
  platform: "平台", project: "项目", role_configs: "角色配置", audit_logs: "审计记录", canvases: "任务",
  jobs: "作业", nodes: "节点", edges: "连线", events_truncated: "事件已截断",
};

const exportStatus: Record<string, string> = {
  pending: "等待中", collecting: "收集中", packaging: "打包中", succeeded: "已生成", failed: "失败",
  cancelled: "已取消", expired: "已过期",
};

function ExportRecord({ ex }: { ex: DataExportRow }) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function download() {
    if (downloading) return;
    setDownloading(true);
    setError(null);
    try {
      await api.downloadExport(ex.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "下载失败，请稍后重试。");
    } finally {
      setDownloading(false);
    }
  }
  return (
    <div className="ds-list-row flex-wrap">
      <div className="min-w-0">
        <div>{PROJECT_PRESETS.find(p => p.id === ex.preset)?.label ?? (ex.preset === "platform_full" ? "平台配置" : ex.preset)}</div>
        <div className="ds-field-hint">{formatTime(ex.finished_at ?? ex.created_at)} · {ex.id.slice(0, 8)}</div>
      </div>
      {ex.asset_history && <span className="ds-pill">
        {ex.asset_history.originals ? `含 ${ex.asset_history.originals} 份原件` : ex.asset_history.references ? "仅保留引用" : "不含原件"}
      </span>}
      <span className="ds-pill">{exportStatus[ex.status] ?? ex.status}</span>
      {ex.error && <span className="ds-field-error">{ex.error}</span>}
      {ex.status === "succeeded" && ex.download_allowed === false && <span className="ds-field-hint">无权下载</span>}
      {ex.status === "succeeded" && ex.download_allowed !== false && (
        <button
          type="button"
          aria-label={`下载数据包 ${ex.id.slice(0, 8)}，${ex.asset_history?.originals ? "含原件" : "不含原件"}`}
          aria-disabled={downloading}
          onClick={() => void download()}
          className="ds-field-link ml-auto"
        >
          {downloading ? "正在下载…" : "下载"}
        </button>
      )}
      {error && <span role="alert" className="ds-field-error basis-full break-words">{error}</span>}
      {(ex.status === "pending" || ex.status === "collecting" || ex.status === "packaging") && (
        <ArrowsClockwise size={13} className="ml-auto animate-spin text-[var(--muted)]" />
      )}
    </div>
  );
}

function HistorySummary({ value }: { value: AssetHistorySummary }) {
  return (
    <div className="ds-field-hint" role="status">
      <div>含 {value.messages} 条人工消息、{value.reports} 份定稿报告正文和 {value.references} 处文件引用。</div>
      {value.references > 0 && (
        value.mode === "with_originals"
          ? <div>携带 {value.originals} 份原件，共 {formatBytes(value.original_bytes)}。导入后可从原记录复查。</div>
          : <div>仅保留引用。导入后可查看版本信息，无法打开原件。</div>
      )}
      {value.unrecorded_reports > 0 && <div>其中 {value.unrecorded_reports} 份报告未记录引用版本。</div>}
    </div>
  );
}

type Scope = "project" | "platform";

export function TransferPanel({
  projectId,
  scope = "project",
}: {
  /** 项目导出必填；平台导出传 null */
  projectId: string | null;
  scope?: Scope;
}) {
  return <TransferForm key={scope + projectId} projectId={projectId} scope={scope} />;
}

function TransferForm({ projectId, scope }: { projectId: string | null; scope: Scope }) {
  const isPlatform = scope === "platform" || !projectId;
  const [preset, setPreset] = useState<ProjectExportPreset>("configuration");
  const [projectModules, setProjectModules] = useState<Set<ProjectExportModuleId>>(defaultProjectExportModules);
  const [platformModules, setPlatformModules] = useState<Set<PlatformModuleId>>(
    () => new Set(PLATFORM_MODULES.map((m) => m.id)),
  );
  const [exports, setExports] = useState<DataExportRow[]>([]);
  const [busy, setBusy] = useState(false);
  const scopeKey = `${isPlatform ? "platform" : "project"}:${projectId ?? ""}`;
  const { message, kind, flash, clear } = useOperationFeedback(scopeKey);
  const { message: loadError, kind: loadKind, flash: flashLoadError, clear: clearLoadError } = useOperationFeedback(scopeKey);
  const [exportPollEpoch, setExportPollEpoch] = useState(0);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [importId, setImportId] = useState<string | null>(null);
  const [importName, setImportName] = useState("");

  const selection = useMemo(() => buildProjectExportRequest(preset, projectModules), [preset, projectModules]);
  const [choice, setChoice] = useState<{ selection: ProjectExportBody; include: boolean } | null>(null);
  const includeOriginals = choice?.selection === selection && choice.include;
  const options = useMemo(() => ({ ...selection, include_blobs: includeOriginals }), [selection, includeOriginals]);
  const hasHistory = !isPlatform && (preset === "project_full" || preset === "evidence_archive" ||
    (preset === "custom" && (projectModules.has("tasks") || projectModules.has("events") || projectModules.has("findings"))));
  const [range, setRange] = useState<{ options: ProjectExportBody; value?: AssetHistorySummary; error?: string } | null>(null);
  const [refreshRange, setRefreshRange] = useState(0);
  const currentRange = range?.options === options ? range : null;
  useEffect(() => {
    if (!hasHistory || !projectId) return;
    const controller = new AbortController();
    setRange(null);
    api.previewExport(projectId, options, controller.signal).then(({ asset_history }) => {
      if (!asset_history) throw new Error("缺少导出范围");
      if (!controller.signal.aborted) setRange({ options, value: asset_history });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      const detail = error instanceof ApiRequestError && (error.status === 403 || error.errorCode === "ASSET_HISTORY_INVALID")
        ? error.serverMessage : null;
      setRange({ options, error: detail || "导出范围暂时无法读取，请重试。" });
    });
    return () => controller.abort();
  }, [hasHistory, projectId, options, refreshRange]);

  const reload = useCallback(() => {
    setExportPollEpoch((n) => n + 1);
  }, []);

  useEffect(() => {
    let alive = true;
    const isActiveExportStatus = (status: string) =>
      status === "pending" || status === "collecting" || status === "packaging" || status === "running";
    const stopPolling = startSequentialPolling(async (signal) => {
      try {
        const rows = isPlatform
          ? await api.listPlatformExports(signal)
          : await api.listExports(projectId!, signal);
        if (!alive || signal.aborted) return;
        setExports(rows);
        clearLoadError();
        if (!rows.some((row) => isActiveExportStatus(row.status))) return false;
      } catch (error) {
        if (!alive || isAbortError(error, signal)) return;
        flashLoadError(`导出记录加载失败：${error instanceof Error ? error.message : String(error)}`, "error");
      }
    }, 3_000, { pauseWhenHidden: true });
    return () => {
      alive = false;
      stopPolling();
    };
  }, [isPlatform, projectId, clearLoadError, flashLoadError, exportPollEpoch]);

  const toggleSet = <T,>(current: Set<T>, id: T): Set<T> => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const createExport = async () => {
    if (busy || (hasHistory && !currentRange?.value)) return;
    setBusy(true);
    try {
      if (isPlatform) {
        const modules = PLATFORM_MODULES.map((m) => m.id).filter((id) => platformModules.has(id));
        if (modules.length === 0) {
          flash("请至少选择一个导出模块", "error");
          return;
        }
        const allSelected = modules.length === PLATFORM_MODULES.length;
        await api.createPlatformExport({
          preset: allSelected ? "platform_full" : "custom",
          modules,
          credentials: { mode: modules.includes("credentials") ? "metadata" : "excluded" },
        });
      } else {
        if (preset === "custom" && (selection.modules?.length ?? 0) === 0) {
          flash("请至少选择一个导出模块", "error");
          return;
        }
        await api.createExport(projectId!, options);
        setChoice(null);
      }
      flash("导出已开始");
      reload();
    } catch (e) {
      flash(transferError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const onUpload = async (file: File | null) => {
    if (!file) return;
    setBusy(true);
    setPreview(null);
    setImportId(null);
    try {
      const row = await api.uploadImport(file);
      const p = await api.previewImport(row.id);
      const packIsPlatform = p.kind === "platform";

      // 入口与包类型必须一致：项目数据包只在项目「导入导出」页，平台配置只在配置中心「导入导出」页
      if (isPlatform && !packIsPlatform) {
        await api.deleteImport(row.id).catch(() => {});
        flash("这是项目数据包。请到对应项目 → 导入导出 页面导入。", "warn");
        return;
      }
      if (!isPlatform && packIsPlatform) {
        await api.deleteImport(row.id).catch(() => {});
        flash("这是平台配置包。请到配置中心 → 导入导出 页面导入。", "warn");
        return;
      }

      setImportId(row.id);
      setPreview(p);
      if (packIsPlatform) {
        setImportName("");
      } else {
        setImportName(p.source?.project_name ? `${p.source.project_name}-imported` : "Imported Project");
      }
      flash("预览就绪");
    } catch (e) {
      flash(transferError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const applyCreate = async () => {
    if (!importId) return;
    setBusy(true);
    try {
      const r = await api.applyImport(importId, {
        mode: "create_new",
        project_name: importName || undefined,
      });
      flash(`已创建项目 ${r.project_id?.slice(0, 8) ?? ""}…`);
      setPreview(null);
      setImportId(null);
    } catch (e) {
      flash(transferError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const applyMergeProject = async () => {
    if (!importId || !projectId) return;
    setBusy(true);
    try {
      await api.applyImport(importId, {
        mode: "merge_configuration",
        target_project_id: projectId,
        conflict_policy: "use_source",
      });
      flash("配置已合并到当前项目");
      setPreview(null);
      setImportId(null);
    } catch (e) {
      flash(transferError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const applyPlatform = async () => {
    if (!importId) return;
    setBusy(true);
    try {
      await api.applyImport(importId, {
        mode: "merge_platform",
        conflict_policy: "use_source",
      });
      flash("平台配置已合并到本实例");
      setPreview(null);
      setImportId(null);
    } catch (e) {
      flash(transferError(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const isPlatformPreview = preview?.kind === "platform";

  return (
    <div className="ds-settings-column">
      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />
      <FeedbackNotice message={loadError} kind={loadKind} onDismiss={clearLoadError} action={{ label: "重试", onClick: reload }} />

      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">
            {isPlatform ? "导出平台配置" : "导出项目"}
            <HelpTip>
              {isPlatform ? (
                <>
                  导出全局规则、角色注册表、全局配置、模块源与凭据<strong>元数据</strong>，不含项目任务、Token 与密钥明文。
                </>
              ) : (
                <>
                  生成 <code>.deepsonarpack</code>，默认不含密钥明文与 Token；完整快照需等待活动任务结束。
                </>
              )}
            </HelpTip>
          </h3>
          <button
            type="button"
            disabled={
              busy
              || (hasHistory && !currentRange?.value)
              || (isPlatform && platformModules.size === 0)
              || (!isPlatform && preset === "custom" && projectModules.size === 0)
            }
            onClick={createExport}
            className="ds-primary-btn"
          >
            <DownloadSimple size={14} /> {isPlatform ? "导出平台配置" : "开始导出"}
          </button>
        </div>

        <div className="ds-surface-body">
          {!isPlatform && (
            <div className="flex flex-col gap-2">
              {PROJECT_PRESETS.map((p) => (
                <label
                  key={p.id}
                  className={`ds-option-tile ${preset === p.id ? "is-selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="preset"
                    checked={preset === p.id}
                    onChange={() => setPreset(p.id)}
                    className="mt-1"
                  />
                  <span>
                    <span className="block text-[13px] font-medium text-[var(--text)]">{p.label}</span>
                    <span className="block text-[12px] text-[var(--muted)]">{p.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          )}

          {!isPlatform && preset === "custom" && (
            <ModulePicker
              modules={PROJECT_EXPORT_MODULES}
              selected={projectModules}
              onToggle={(id) => setProjectModules((current) => toggleSet(current, id))}
              onSelectAll={() => setProjectModules(new Set(PROJECT_EXPORT_MODULES.map((m) => m.id)))}
              onClear={() => setProjectModules(new Set())}
            />
          )}

          {isPlatform && (
            <ModulePicker
              modules={PLATFORM_MODULES}
              selected={platformModules}
              onToggle={(id) => setPlatformModules((current) => toggleSet(current, id))}
              onSelectAll={() => setPlatformModules(new Set(PLATFORM_MODULES.map((m) => m.id)))}
              onClear={() => setPlatformModules(new Set())}
            />
          )}

          {hasHistory && (
            <div className="ds-divider-top">
              {currentRange?.value && <HistorySummary value={currentRange.value} />}
              {!currentRange && <div className="ds-field-hint" role="status">正在核对导出范围…</div>}
              {currentRange?.error && (
                <div className="ds-field-error" role="alert">
                  {currentRange.error} <button type="button" className="ds-chip-btn" onClick={() => setRefreshRange(n => n + 1)}>重试</button>
                </div>
              )}
              {(choice?.selection === selection || !!currentRange?.value?.references) && (
                <label className="mt-2 flex items-start gap-2 text-[13px] text-[var(--text)]">
                  <input className="mt-1" type="checkbox" disabled={busy} checked={includeOriginals}
                    onChange={e => setChoice({ selection, include: e.target.checked })} />
                  <span>同时携带引用的原件
                    <span className="block text-[12px] text-[var(--muted)]">获得数据包的人可读取其中的文件，请只交给获准接收的人。</span>
                  </span>
                </label>
              )}
            </div>
          )}

          <div className="ds-divider-top">
            {exports.length === 0 ? (
              <div className="ds-field-hint">暂无导出记录</div>
            ) : exports.map((ex) => (
              <ExportRecord key={ex.id} ex={ex} />
            ))}
          </div>
        </div>
      </section>

      <section className="ds-surface">
        <div className="ds-surface-head">
          <h3 className="ds-surface-title">
            导入
            <HelpTip>
              {isPlatform
                ? "仅接受平台配置文件；项目数据包请到「项目 → 导入导出」。"
                : "仅接受本项目数据包；平台配置请到「配置中心 → 导入导出」。"}
            </HelpTip>
          </h3>
          <label className="ds-chip-btn cursor-pointer">
            <UploadSimple size={14} />
            选择 .deepsonarpack
            <input
              type="file"
              accept=".deepsonarpack,application/zip,application/octet-stream"
              className="hidden"
              disabled={busy}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0] ?? null;
                e.currentTarget.value = "";
                void onUpload(file);
              }}
            />
          </label>
        </div>

        {preview && (
          <div className="ds-surface-body">
            <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-[var(--text)]">
              <span className="[overflow-wrap:anywhere]">{isPlatformPreview ? "平台配置包" : `来源项目 ${preview.source?.project_name ?? "—"}`}</span>
              {preview.source?.project_id && (
                <span className="ds-pill font-mono">{preview.source.project_id.slice(0, 12)}</span>
              )}
            </div>
            {preview.asset_history && <HistorySummary value={preview.asset_history} />}
            <details className="ds-field-hint [overflow-wrap:anywhere]">
              <summary className="cursor-pointer">模块与数量</summary>
              <p className="my-2">{preview.selected_modules.map(key => moduleLabels[key] ?? key).join("、")}</p>
              <dl className="flex flex-wrap gap-x-5 gap-y-1">
                {Object.entries(preview.counts ?? {}).map(([key, value]) => (
                  <div key={key} className="flex min-w-0 gap-1">
                    <dt>{moduleLabels[key] ?? key}</dt>
                    <dd className="tabular-nums">{typeof value === "boolean" ? value ? "是" : "否" : value}</dd>
                  </div>
                ))}
              </dl>
            </details>
            {preview.warnings?.map((w) => (
              <div key={w} className="ds-field-warn">· {w}</div>
            ))}
            {preview.conflicts?.map((c) => (
              <div key={`${c.module}-${c.key}`} className="ds-field-hint">
                {c.message}
              </div>
            ))}
            {preview.credential_mappings_required?.length > 0 && (
              <div className="ds-field-hint">
                待绑定的凭据有 {preview.credential_mappings_required.map((c) => c.name).join("、")}
              </div>
            )}

            {isPlatformPreview ? (
              <div>
                <button type="button" disabled={busy} onClick={applyPlatform} className="ds-primary-btn">
                  合并到本实例平台配置
                </button>
              </div>
            ) : (
              <>
                <label className="ds-field">
                  <span className="ds-field-label">新项目名称</span>
                  <input
                    value={importName}
                    onChange={(e) => setImportName(e.target.value)}
                    className="theme-input-surface ds-input ds-input-mono"
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={busy} onClick={applyCreate} className="ds-primary-btn">
                    创建为新项目
                  </button>
                  {projectId && !preview.asset_history && (
                    <button type="button" disabled={busy} onClick={applyMergeProject} className="ds-chip-btn">
                      合并配置到当前项目
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
