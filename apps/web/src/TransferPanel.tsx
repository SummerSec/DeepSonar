/**
 * 导入/导出面板
 * - project：项目数据包
 * - platform：平台配置（全局规则、角色、Skill 源、全局 RoleConfig、凭据元数据）
 */
import { DownloadSimple, UploadSimple, ArrowsClockwise } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type DataExportRow, type ImportPreview } from "./api";
import { HelpTip } from "./ui";
import { FeedbackNotice } from "./FeedbackNotice";
import { useOperationFeedback } from "./use-operation-feedback";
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

type Scope = "project" | "platform";

export function TransferPanel({
  projectId,
  scope = "project",
}: {
  /** 项目导出必填；平台导出传 null */
  projectId: string | null;
  scope?: Scope;
}) {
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
  const loadRequestId = useRef(0);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [importId, setImportId] = useState<string | null>(null);
  const [importName, setImportName] = useState("");

  const reload = useCallback(() => {
    const requestId = ++loadRequestId.current;
    const p = isPlatform ? api.listPlatformExports() : api.listExports(projectId!);
    p.then((rows) => {
      if (requestId !== loadRequestId.current) return;
      setExports(rows);
      clearLoadError();
    }).catch((error) => {
      if (requestId === loadRequestId.current) flashLoadError(`导出记录加载失败：${error instanceof Error ? error.message : String(error)}`, "error");
    });
  }, [isPlatform, projectId, clearLoadError, flashLoadError]);

  useEffect(() => {
    reload();
    const t = setInterval(reload, 3000);
    return () => { clearInterval(t); loadRequestId.current += 1; };
  }, [reload]);

  const toggleSet = <T,>(current: Set<T>, id: T): Set<T> => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const createExport = async () => {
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
        const body = buildProjectExportRequest(preset, projectModules);
        if (preset === "custom" && (body.modules?.length ?? 0) === 0) {
          flash("请至少选择一个导出模块", "error");
          return;
        }
        await api.createExport(projectId!, body);
      }
      flash("导出已开始");
      reload();
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e), "error");
    } finally {
      setBusy(false);
    }
  };

  const download = async (id: string) => {
    try {
      const blob = await api.downloadExport(id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = isPlatform
        ? `platform-${id.slice(0, 8)}.deepsonarpack`
        : `project-${projectId!.slice(0, 8)}.deepsonarpack`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      flash(e instanceof Error ? e.message : String(e), "error");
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
      flash(e instanceof Error ? e.message : String(e), "error");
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
      flash(e instanceof Error ? e.message : String(e), "error");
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
      flash(e instanceof Error ? e.message : String(e), "error");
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
      flash(e instanceof Error ? e.message : String(e), "error");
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

          <div className="ds-divider-top">
            {exports.length === 0 ? (
              <div className="ds-field-hint">暂无导出记录</div>
            ) : exports.map((ex) => (
              <div key={ex.id} className="ds-list-row">
                <span className="font-mono text-[12px] text-[var(--text)]">{ex.preset}</span>
                <span className="ds-pill">{ex.status}</span>
                {ex.error && <span className="ds-field-error">{ex.error}</span>}
                {ex.status === "succeeded" && (
                  <button
                    type="button"
                    onClick={() => download(ex.id)}
                    className="ds-field-link ml-auto"
                  >
                    下载
                  </button>
                )}
                {(ex.status === "pending" || ex.status === "collecting" || ex.status === "packaging") && (
                  <ArrowsClockwise size={13} className="ml-auto animate-spin text-[var(--muted)]" />
                )}
              </div>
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
              onChange={(e) => onUpload(e.target.files?.[0] ?? null)}
            />
          </label>
        </div>

        {preview && (
          <div className="ds-surface-body">
            <div className="flex flex-wrap items-center gap-2 text-[14px] font-medium text-[var(--text)]">
              <span>{isPlatformPreview ? "平台配置包" : `来源：${preview.source?.project_name ?? "—"}`}</span>
              {preview.source?.project_id && (
                <span className="ds-pill font-mono">{preview.source.project_id.slice(0, 12)}</span>
              )}
            </div>
            <div className="ds-field-hint font-mono">
              模块：{preview.selected_modules.join(", ")}
            </div>
            {Object.keys(preview.counts ?? {}).length > 0 && (
              <div className="ds-field-hint font-mono">
                计数：{JSON.stringify(preview.counts)}
              </div>
            )}
            {preview.warnings?.map((w) => (
              <div key={w} className="ds-field-warn">· {w}</div>
            ))}
            {preview.conflicts?.map((c) => (
              <div key={`${c.module}-${c.key}`} className="ds-field-hint">
                冲突 [{c.module}] {c.message}
              </div>
            ))}
            {preview.credential_mappings_required?.length > 0 && (
              <div className="ds-field-hint">
                Credential 待映射：{preview.credential_mappings_required.map((c) => c.name).join(", ")}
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
                  {projectId && (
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
