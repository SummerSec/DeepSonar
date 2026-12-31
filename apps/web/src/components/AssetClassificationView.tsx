import { useState } from "react";
import {
  assetCategoryNames, assetFacets, type AssetClassificationDetail, type AssetClassificationOverride,
  type AssetFacet, type AssetSelections,
} from "@deepsonar/shared-types";
import { api, type SavedAsset } from "../api";
import { classificationSourceLabels, evidenceText, facetNames, facetText, facetValues, formatNames } from "../shared-asset-display";

type Undo = { version: string; revision: number; override: AssetClassificationOverride };

function sameValues(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const right = new Set(b);
  return a.every((item) => right.has(item));
}

function buildOverride(detail: AssetClassificationDetail, draft: AssetSelections): AssetClassificationOverride {
  const next: NonNullable<AssetClassificationOverride> = {};
  if (!sameValues(draft.kinds, detail.observations.kinds)) next.kinds = draft.kinds;
  if (!sameValues(draft.platforms, detail.observations.platforms)) next.platforms = draft.platforms;
  return Object.keys(next).length > 0 ? next : null;
}

function sameOverride(a: AssetClassificationOverride, b: AssetClassificationOverride): boolean {
  if (a === null || b === null) return a === b;
  const aKinds = a.kinds ?? null;
  const bKinds = b.kinds ?? null;
  const aPlatforms = a.platforms ?? null;
  const bPlatforms = b.platforms ?? null;
  const eq = (x: readonly string[] | null, y: readonly string[] | null) =>
    x === null || y === null ? x === y : sameValues(x, y);
  return eq(aKinds, bKinds) && eq(aPlatforms, bPlatforms);
}

export function AssetClassificationView({ asset, writable, editing, busy, blocked, onEdit, onSave }: {
  asset: SavedAsset; writable: boolean; editing: boolean; busy: boolean; blocked: boolean;
  onEdit: (editing: boolean) => void;
  onSave: (save: () => Promise<SavedAsset>, message: string) => Promise<SavedAsset | undefined>;
}) {
  const detail = asset.classification;
  const [draft, setDraft] = useState<AssetSelections>({ kinds: detail.kinds, platforms: detail.platforms });
  const [undo, setUndo] = useState<Undo>();

  const nextOverride = buildOverride(detail, draft);
  const changed = !sameOverride(nextOverride, detail.manual_override);
  const validUndo = undo && undo.version === asset.version_id && undo.revision === detail.revision;

  function startEdit(active: boolean) {
    setDraft({ kinds: [...detail.kinds], platforms: [...detail.platforms] });
    onEdit(active);
  }

  function toggleValue(key: AssetFacet, value: string) {
    setDraft((prev) => {
      const current = prev[key] as string[];
      const updated = current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value];
      return { ...prev, [key]: updated } as AssetSelections;
    });
  }

  async function save(override: AssetClassificationOverride, reverting = false) {
    const previousOverride = detail.manual_override;
    const message = reverting
      ? "已撤销本次调整。"
      : override === null
        ? "已恢复自动分类。"
        : "分类已保存，文件版本不变。";
    const result = await onSave(() => api.correctSharedAsset(asset.id, {
      version_id: asset.version_id,
      expected_classification_revision: detail.revision,
      classification_override: override,
    }), message);
    if (!result) return;
    setDraft({ kinds: [...result.classification.kinds], platforms: [...result.classification.platforms] });
    setUndo(reverting ? undefined : {
      version: result.version_id,
      revision: result.classification.revision,
      override: previousOverride,
    });
  }

  return (
    <section aria-label="文件分类" className="space-y-3 border-b border-[var(--line)] pb-4 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="font-semibold">文件分类</h4>
          <span className="ds-pill text-[11px]">{classificationSourceLabels[detail.source]}</span>
        </div>
        {writable && !editing && (
          <div className="flex flex-wrap gap-2">
            {validUndo && (
              <button type="button" className="ds-chip-btn min-h-11" disabled={busy || blocked}
                onClick={() => void save(undo.override, true)}>
                撤销修改
              </button>
            )}
            {detail.source === "manual" && (
              <button type="button" className="ds-chip-btn min-h-11" disabled={busy || blocked}
                onClick={() => void save(null)}>
                恢复自动
              </button>
            )}
            <button type="button" className="ds-chip-btn min-h-11" disabled={busy} onClick={() => startEdit(true)}>
              编辑分类
            </button>
          </div>
        )}
      </div>
      {assetFacets.map((key) => {
        const selected = editing ? (draft[key] as readonly string[]) : detail[key];
        const autoValues = detail.observations[key];
        return (
          <div key={key} className="grid min-w-0 gap-1 sm:grid-cols-[6rem_1fr] sm:gap-3">
            <span className="text-[var(--muted)]">{facetNames[key]}</span>
            {editing ? (
              <fieldset disabled={busy} aria-label={facetNames[key]} className="min-w-0">
                <div className="flex flex-wrap gap-1.5">
                  {facetValues[key].map((value) => {
                    const active = selected.includes(value);
                    return (
                      <button
                        type="button"
                        key={value}
                        aria-pressed={active}
                        className="ds-chip-btn min-h-11"
                        onClick={() => toggleValue(key, value)}
                      >
                        {active && <span aria-hidden="true">✓</span>}
                        {assetCategoryNames[value]}
                      </button>
                    );
                  })}
                </div>
                {!sameValues(selected, autoValues) && (
                  <button
                    type="button"
                    aria-label={`${facetNames[key]}恢复自动`}
                    className="mt-1 min-h-11 text-[12px] text-[var(--muted)] underline underline-offset-4"
                    onClick={() => setDraft((prev) => ({ ...prev, [key]: [...autoValues] } as AssetSelections))}
                  >
                    恢复自动（{facetText(autoValues) || "无"}）
                  </button>
                )}
              </fieldset>
            ) : (
              <span>{facetText(detail[key]) || "未归类"}</span>
            )}
          </div>
        );
      })}
      <details className="text-[12px] text-[var(--muted)]">
        <summary className="cursor-pointer">识别依据</summary>
        <p className="mt-2">{formatNames[detail.observations.format]} · {evidenceText(detail.observations)}</p>
        {detail.source === "manual" && assetFacets.map((key) => {
          const autoText = facetText(detail.observations[key]) || "未归类";
          const manualOverride = detail.manual_override?.[key];
          return manualOverride ? (
            <p key={key}>{facetNames[key]}自动识别为{autoText}，当前使用人工设定。</p>
          ) : null;
        })}
      </details>
      {editing && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="ds-primary-btn min-h-11"
            disabled={blocked || busy || !changed}
            onClick={() => void save(nextOverride)}
          >
            {busy ? "保存中…" : "保存分类"}
          </button>
          <button
            type="button"
            className="ds-chip-btn min-h-11"
            disabled={busy}
            onClick={() => void save(null)}
          >
            恢复自动
          </button>
          <button type="button" className="ds-chip-btn min-h-11" disabled={busy} onClick={() => startEdit(false)}>
            取消
          </button>
        </div>
      )}
    </section>
  );
}
