import { MAX_SHARED_ASSET_INPUTS, type SharedAssetInputErrorDetail, type SharedAssetSupersededDetail } from "@deepsonar/shared-types";
import { X } from "@phosphor-icons/react";
import { Database, Search, Target, TriangleAlert } from "kubai-icons-react";
import { useCallback, useEffect, useState } from "react";
import { api, type SharedAsset } from "../api";
import { formatBytes } from "../shared-asset-display";
import {
  deduplicateTaskSharedAssetInputs,
  draftFromSharedAsset,
  removeTaskSharedAssetInput,
  type TaskSharedAssetInputDraft,
} from "../task-shared-asset-inputs";

export function TaskSharedAssetInputsEditor({
  projectId,
  value,
  onChange,
  errors,
  onAcceptSuperseded,
  onRemoveVersion,
  disabled = false,
}: {
  projectId: string;
  value: readonly TaskSharedAssetInputDraft[];
  onChange: (next: TaskSharedAssetInputDraft[]) => void;
  errors: readonly SharedAssetInputErrorDetail[];
  onAcceptSuperseded: (detail: SharedAssetSupersededDetail) => void;
  onRemoveVersion: (versionId: string) => void;
  disabled?: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [candidates, setCandidates] = useState<SharedAsset[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const loadCandidates = useCallback(async (query: string, signal: { active: boolean }) => {
    setLoading(true);
    setLoadError(null);
    try {
      const page = await api.projectSharedAssets(projectId, {
        limit: 50,
        offset: 0,
        ...(query ? { query } : {}),
      });
      if (!signal.active) return;
      setCandidates(page.items);
    } catch (error) {
      if (!signal.active) return;
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (signal.active) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    if (!pickerOpen) return;
    const signal = { active: true };
    void loadCandidates(appliedQuery, signal);
    return () => { signal.active = false; };
  }, [pickerOpen, appliedQuery, reloadNonce, loadCandidates]);

  const selectedIds = new Set(value.map((item) => item.version_id.toLowerCase()));
  const atLimit = value.length >= MAX_SHARED_ASSET_INPUTS;

  const toggleAsset = (asset: SharedAsset) => {
    const versionKey = asset.version_id.toLowerCase();
    if (selectedIds.has(versionKey)) {
      onChange(removeTaskSharedAssetInput(value, asset.version_id));
    } else if (!atLimit) {
      onChange(deduplicateTaskSharedAssetInputs([...value, draftFromSharedAsset(asset)]));
    }
  };

  return (
    <section className="flex flex-col gap-2.5" aria-label="用于任务的共享资料">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={disabled}
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen((open) => !open)}
            className="ds-chip-btn"
          >
            <Target size={14} trigger="auto" />
            <span>{pickerOpen ? "收起项目资料" : "用于任务 · 指定资料（非必填）"}</span>
          </button>
          {value.length > 0 && (
            <span className="ds-pill is-accent font-mono">
              已指定 {value.length} / {MAX_SHARED_ASSET_INPUTS}
            </span>
          )}
        </div>
        {value.length > 0 && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange([])}
            className="ds-field-link"
          >
            清空指定
          </button>
        )}
      </div>

      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5" role="list" aria-label="本次指定资料">
          {value.map((item) => (
            <div key={item.version_id} role="listitem" className="ds-pi-file-chip max-w-full">
              <Database size={13} trigger="none" className="shrink-0 text-[var(--muted)]" />
              <span className="truncate font-mono text-[12px] text-[var(--text)]" title={item.key}>
                {item.key}
              </span>
              <span className="ds-pill shrink-0 font-mono">v{item.version}</span>
              <span className="shrink-0 text-[11px] text-[var(--muted)]">本次指定</span>
              <button
                type="button"
                disabled={disabled}
                aria-label={`移除 ${item.key}`}
                onClick={() => onRemoveVersion(item.version_id)}
                className="ml-0.5 rounded p-0.5 text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {errors.length > 0 && (
        <div role="alert" className="ds-inline-alert flex flex-col gap-2">
          {errors.map((err, idx) => (
            <div key={`${err.code}-${err.index}-${idx}`} className="flex flex-col gap-1.5">
              <div className="flex items-start gap-1.5">
                <TriangleAlert size={14} trigger="none" className="mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="text-[12px] font-medium text-[var(--text)]">{err.message}</p>
                  <p className="text-[11px] text-[var(--muted)]">{err.guidance}</p>
                </div>
              </div>
              {err.superseded_detail && (
                <div className="flex flex-wrap items-center gap-2 pl-5">
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onAcceptSuperseded(err.superseded_detail!)}
                    className="ds-chip-btn h-7 px-2.5 text-[11px]"
                  >
                    采用第 {err.superseded_detail.current_version} 版
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onRemoveVersion(err.superseded_detail!.selected_version_id)}
                    className="ds-field-link text-[11px]"
                  >
                    移除该文件
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {pickerOpen && (
        <div className="rounded-xl border border-[var(--line)] bg-[var(--surface-tint)] p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[180px]">
              <Search size={14} trigger="none" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
              <input
                type="search"
                value={searchInput}
                disabled={disabled}
                onChange={(event) => setSearchInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    setAppliedQuery(searchInput.trim());
                  }
                }}
                placeholder="按路径或摘要查找本项目资料…"
                aria-label="搜索本项目共享资料"
                className="theme-input-surface ds-input !pl-8"
              />
            </div>
            <button
              type="button"
              disabled={disabled || loading}
              onClick={() => setAppliedQuery(searchInput.trim())}
              className="ds-chip-btn h-9"
            >
              查找
            </button>
            {appliedQuery && (
              <button
                type="button"
                disabled={disabled || loading}
                onClick={() => { setSearchInput(""); setAppliedQuery(""); }}
                className="ds-field-link"
              >
                清空搜索
              </button>
            )}
          </div>
          <p className="ds-field-hint">
            未指定时任务会自动从授权目录按需查找；仅在需要锁定确切版本作为初始必读资料时勾选。
          </p>
          {loadError ? (
            <div role="alert" className="ds-inline-alert flex flex-wrap items-center justify-between gap-2">
              <span>加载项目资料失败：{loadError}</span>
              <button
                type="button"
                className="ds-chip-btn h-7 px-2.5 text-[11px]"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                重试
              </button>
            </div>
          ) : loading ? (
            <div role="status" className="py-4 text-center text-[12px] text-[var(--muted)]">
              正在加载项目资料…
            </div>
          ) : candidates.length === 0 ? (
            <div className="py-4 text-center text-[12px] text-[var(--muted)]">
              {appliedQuery ? "没有匹配当前搜索的项目资料" : "当前项目暂无共享资料"}
            </div>
          ) : (
            <div className="ds-seed-list max-h-56 overflow-y-auto">
              {candidates.map((asset) => {
                const checked = selectedIds.has(asset.version_id.toLowerCase());
                const rowDisabled = disabled || (!checked && atLimit);
                const summary = asset.labels_json?.summary;
                return (
                  <label key={asset.version_id} className={`ds-seed-row ${rowDisabled ? "opacity-45" : ""}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={rowDisabled}
                      onChange={() => toggleAsset(asset)}
                      className="mt-1"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono text-[12px] font-medium text-[var(--text)]">
                          {asset.logical_key}
                        </span>
                        <span className="ds-pill font-mono">v{asset.version}</span>
                        <span className="font-mono text-[11px] text-[var(--muted)]">
                          {formatBytes(Number(asset.bytes))}
                        </span>
                      </span>
                      {summary && (
                        <span className="mt-0.5 block truncate text-[11px] text-[var(--muted)]">
                          {summary}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
