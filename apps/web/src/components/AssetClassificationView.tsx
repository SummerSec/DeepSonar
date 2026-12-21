import { useState } from "react";
import {
  assetCategoryNames, assetFacets, type AssetClassificationChanges, type AssetClassificationDetail, type AssetFacet,
} from "@deepsonar/shared-types";
import { api, type SavedAsset } from "../api";
import { evidenceText, facetNames, facetText, facetValues, formatNames } from "../shared-asset-display";

type Picks = Partial<Record<AssetFacet, Record<string, boolean | "auto">>>;
type Undo = { version: string; revision: number; changes: AssetClassificationChanges };

// 只记录用户碰过的选项。并发刷新后以最新结果为准，其他人添加的选项继续保留。
function selections(detail: AssetClassificationDetail, picks: Picks) {
  const changes: AssetClassificationChanges = {};
  const selected = new Set<string>();
  const excluded = new Set<string>();
  for (const key of assetFacets) {
    const pick = picks[key];
    const before = detail.corrections[key];
    const add = new Set<string>(before?.add);
    const remove = new Set<string>(before?.remove);
    for (const [value, on] of Object.entries(pick ?? {})) {
      if (on === "auto") { add.delete(value); remove.delete(value); }
      else if (on) { remove.delete(value); add.add(value); }
      else { add.delete(value); remove.add(value); }
    }
    for (const value of add) selected.add(value);
    for (const value of remove) excluded.add(value);
    if (add.size !== (before?.add.length ?? 0) || remove.size !== (before?.remove.length ?? 0) ||
        before?.add.some((v) => !add.has(v)) || before?.remove.some((v) => !remove.has(v))) {
      Object.assign(changes, { [key]: add.size || remove.size ? { add: [...add], remove: [...remove] } : null });
    }
  }
  return { selected, excluded, changes };
}

export function AssetClassificationView({ asset, writable, editing, busy, blocked, onEdit, onSave }: {
  asset: SavedAsset; writable: boolean; editing: boolean; busy: boolean; blocked: boolean;
  onEdit: (editing: boolean) => void;
  onSave: (save: () => Promise<SavedAsset>, message: string) => Promise<SavedAsset | undefined>;
}) {
  const [picks, setPicks] = useState<Picks>({});
  const [undo, setUndo] = useState<Undo>();
  const detail = asset.classification;
  const { selected, excluded, changes } = selections(detail, picks);
  function choose(key: AssetFacet, value: string, change: boolean | "auto") {
    const initial = detail.corrections[key];
    const original = initial?.add.some((v) => v === value) ? true
      : initial?.remove.some((v) => v === value) ? false : "auto";
    setPicks((old) => {
      const next = { ...old[key] };
      if (change === original) delete next[value];
      else next[value] = change;
      return { ...old, [key]: next };
    });
  }
  function chooseSuggestion(button: HTMLButtonElement, key: AssetFacet, value: string, accept: boolean) {
    // 采纳和排除按钮会一起消失，焦点留在显示处理结果的同一条建议上。
    button.parentElement?.focus({ preventScroll: true });
    choose(key, value, accept);
  }
  const validUndo = undo && undo.version === asset.version_id && undo.revision === detail.revision;
  function edit(active: boolean) { setPicks({}); onEdit(active); }

  async function save(next: AssetClassificationChanges, reverting = false) {
    const result = await onSave(() => api.correctSharedAsset(asset.id, {
      version_id: asset.version_id,
      expected_classification_revision: detail.revision, classification_changes: next,
    }), reverting ? "已撤销本次更正。" : "分类已保存，文件版本不变。");
    if (!result) return;
    const previous: AssetClassificationChanges = {};
    for (const key of assetFacets) {
      if (key in next) Object.assign(previous, { [key]: detail.corrections[key] ?? null });
    }
    setPicks({});
    setUndo(reverting ? undefined : { version: result.version_id, revision: result.classification.revision, changes: previous });
  }

  return (
    <section aria-label="文件分类" className="space-y-3 border-b border-[var(--line)] pb-4 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold">文件分类</h4>
        {writable && !editing && <div className="flex flex-wrap gap-2">
          {validUndo && <button type="button" className="ds-chip-btn min-h-11" disabled={busy || blocked}
            onClick={() => void save(undo.changes, true)}>撤销更正</button>}
          <button type="button" className="ds-chip-btn min-h-11" disabled={busy} onClick={() => edit(true)}>更正分类</button>
        </div>}
      </div>
      {assetFacets.map((key) => {
        const auto = detail.pending ? [] : detail.observations[key];
        const manual = detail.corrections[key];
        return <div key={key} className="grid min-w-0 gap-1 sm:grid-cols-[6rem_1fr] sm:gap-3">
          <span className="text-[var(--muted)]">{facetNames[key]}</span>
          {editing ? <fieldset tabIndex={-1} disabled={busy} aria-label={facetNames[key]} className="min-w-0">
            <div className="flex flex-wrap gap-1.5">
              {facetValues[key].map((value) => {
                const active = selected.has(value);
                return <button type="button" key={value} aria-pressed={active}
                  className="ds-chip-btn min-h-11"
                  onClick={() => choose(key, value, active ? "auto" : true)}>
                  {active && <span aria-hidden="true">✓</span>}{assetCategoryNames[value]}
                </button>;
              })}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px] text-[var(--muted)]">
              {auto.map((item) => <span key={item} tabIndex={-1} className="flex flex-wrap items-center gap-2">
                <span>建议 · {assetCategoryNames[item]}</span>
                {!selected.has(item) && !excluded.has(item) && <>
                  <button type="button" className="min-h-11 underline underline-offset-4"
                    aria-label={`采纳${assetCategoryNames[item]}建议`} onClick={(e) => chooseSuggestion(e.currentTarget, key, item, true)}>采纳</button>
                  <button type="button" className="min-h-11 underline underline-offset-4"
                    aria-label={`排除${assetCategoryNames[item]}建议`} onClick={(e) => chooseSuggestion(e.currentTarget, key, item, false)}>排除</button>
                </>}
                {excluded.has(item) && <span>已排除</span>}
                {selected.has(item) && <span>已选</span>}
              </span>)}
              {(manual || Object.keys(picks[key] ?? {}).length > 0) && <button type="button" aria-label={`${facetNames[key]}恢复自动判断`}
                className="min-h-11 underline underline-offset-4" onClick={(event) => {
                  if (!manual) event.currentTarget.closest("fieldset")?.focus({ preventScroll: true });
                  setPicks((old) => ({
                    ...old, [key]: Object.fromEntries([...(manual?.add ?? []), ...(manual?.remove ?? [])].map((v) => [v, "auto" as const])),
                  }));
                }}>恢复自动判断</button>}
            </div>
          </fieldset> : <span>
            {facetText(detail[key]) || (detail.pending ? "待识别" : "未确定")}
            {manual && <small className="ml-2 text-[var(--muted)]">含人工更正</small>}
            {detail.suggestions[key].length > 0 && <span className="ml-3 text-[var(--muted)]">
              建议 · {facetText(detail.suggestions[key])}
            </span>}
          </span>}
        </div>;
      })}
      <details className="text-[12px] text-[var(--muted)]">
        <summary className="cursor-pointer">判断依据</summary>
        <p className="mt-2">{detail.pending ? "自动判断尚未完成，已保存的更正仍然生效。" :
          `${formatNames[detail.observations.format]} · ${evidenceText(detail.observations)}`}</p>
        {assetFacets.map((key) => {
          const manual = detail.corrections[key];
          return manual && <p key={key}>
            {!detail.pending && `${facetNames[key]}原建议为${facetText(detail.observations[key]) || "未确定"}。`}
            {manual.add.length > 0 && `已添加${facetText(manual.add)}。`}
            {manual.remove.length > 0 && `已排除${facetText(manual.remove)}。`}
          </p>;
        })}
      </details>
      {editing && <div className="flex gap-2">
        <button type="button" className="ds-primary-btn min-h-11" disabled={blocked || busy || !Object.keys(changes).length}
          onClick={() => void save(changes)}>{busy ? "保存中…" : "保存分类"}</button>
        <button type="button" className="ds-chip-btn min-h-11" disabled={busy} onClick={() => edit(false)}>取消</button>
      </div>}
    </section>
  );
}
