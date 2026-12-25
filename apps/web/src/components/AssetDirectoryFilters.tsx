import { useEffect, useRef, useState } from "react";
import { Funnel, X } from "@phosphor-icons/react";
import { assetCategoryNames, assetFacets, type AssetFacet } from "@deepsonar/shared-types";
import type { SharedAssetCounts, SharedAssetFilter } from "../api";
import { facetNames, facetText, facetValues } from "../shared-asset-display";
import { SearchableMultiSelect, SearchableSelect } from "../SearchableSelect";
import { FilterBar } from "./FilterBar";

const BUSINESS_LABEL_TITLES: Record<string, string> = {
  round: "轮次",
  evidence_kind: "用途",
  outcome: "结果",
  finding_id: "Finding",
};

export const BUSINESS_LABEL_KEYS = ["round", "evidence_kind", "outcome", "finding_id"] as const;

export function AssetDirectoryFilters({ value, onChange, counts, result, labelOptions }: {
  value: SharedAssetFilter;
  counts: SharedAssetCounts | null;
  onChange: (next: SharedAssetFilter) => void;
  result: string;
  labelOptions?: Partial<Record<typeof BUSINESS_LABEL_KEYS[number], string[]>>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [keyword, setKeyword] = useState(value.query ?? "");
  const [composing, setComposing] = useState(false);
  const [customLabelKey, setCustomLabelKey] = useState<typeof BUSINESS_LABEL_KEYS[number]>("round");
  const [customLabelVal, setCustomLabelVal] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const activeLabels = Object.entries(value.labels ?? {}).filter(([k, v]) => k && v);
  const applied = [
    ...assetFacets.map((key) => value.unclassified === key
      ? `${facetNames[key]}未确定` : facetText(value[key] ?? [], true)).filter(Boolean),
    ...activeLabels.map(([key, val]) => `${BUSINESS_LABEL_TITLES[key] ?? key}: ${val}`),
  ];
  const active = Boolean(applied.length || keyword || value.query);

  useEffect(() => {
    if (composing || keyword.trim() === (value.query ?? "")) return;
    const timer = setTimeout(() => onChange({ ...value, query: keyword.trim() }), 250);
    return () => clearTimeout(timer);
  }, [keyword, composing, value, onChange]);

  function apply(next: SharedAssetFilter) {
    if (!assetFacets.some((key) => next[key]?.length)) delete next.match;
    onChange(next);
  }
  function select(key: AssetFacet, selected: string[]) {
    const next = { ...value, [key]: selected };
    if (selected.length && key === value.unclassified) delete next.unclassified;
    apply(next);
  }
  function selectLabel(key: string, selected: string) {
    const nextLabels = { ...(value.labels ?? {}) };
    if (selected) nextLabels[key] = selected;
    else delete nextLabels[key];
    const next = { ...value, labels: Object.keys(nextLabels).length ? nextLabels : undefined };
    apply(next);
  }

  const visibleLabelKeys = BUSINESS_LABEL_KEYS.filter(
    (key) => (labelOptions?.[key]?.length ?? 0) > 0 || Boolean(value.labels?.[key]),
  );

  return (
    <FilterBar label="文件筛选" summary={result}
      onClear={active ? () => { setKeyword(""); onChange({}); } : undefined}>
      <div className="filter-control asset-search">
        <span>搜索文件</span>
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <input ref={search} aria-label="搜索文件" maxLength={120} placeholder="路径、摘要或标签"
              value={keyword} onChange={(event) => setKeyword(event.target.value)}
              onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) onChange({ ...value, query: keyword.trim() });
              }} style={{ paddingRight: 38 }} />
            {keyword && <button type="button" aria-label="清空搜索" className="absolute inset-y-0 right-0 grid w-10 place-items-center text-[var(--muted)]"
              onClick={() => { setKeyword(""); onChange({ ...value, query: "" }); search.current?.focus(); }}>
              <X size={15} />
            </button>}
          </div>
          <button type="button" aria-expanded={expanded}
            className="ds-chip-btn min-h-11 shrink-0" onClick={() => setExpanded((open) => !open)}>
            <Funnel size={16} />筛选{applied.length ? ` (${applied.length})` : ""}
          </button>
        </div>
        {assetFacets.some((key) => value[key]?.length) && <div className="flex flex-wrap gap-1.5" role="group" aria-label="匹配方式">
          <button type="button" className="ds-chip-btn min-h-11 tabular-nums" aria-pressed={!value.match}
            onClick={() => value.match && onChange({ ...value, match: undefined })}>精确匹配{counts && ` ${counts.exact}`}</button>
          <button type="button" className="ds-chip-btn min-h-11 tabular-nums" aria-pressed={value.match === "suggested"}
            onClick={() => !value.match && onChange({ ...value, match: "suggested" })}>建议匹配{counts && (!counts.pending || counts.suggested > 0) && ` ${counts.suggested}`}</button>
          {!!counts?.pending && <span role="status" className="self-center text-[13px] text-[var(--muted)]">
            还有 {counts.pending} 个文件待识别，建议匹配可能更新。
          </span>}
        </div>}
        {!expanded && applied.length > 0 && <small className="text-[var(--muted)]">{applied.join(" · ")}</small>}
      </div>
      {expanded && assetFacets.map((key) => (
        <SearchableMultiSelect key={key} value={value[key] ?? []} onChange={(selected) => select(key, selected)}
          label={facetNames[key]} placeholder="全部"
          options={facetValues[key].map((item) => ({
            value: item, label: assetCategoryNames[item],
            hint: counts ? `已确定 ${counts[key][item] ?? 0} 个文件` : undefined,
          }))} />
      ))}
      {expanded && <SearchableSelect label="未确定" placeholder="不限" searchable={false}
        options={assetFacets.map((key) => ({ value: key, label: `${facetNames[key]}未确定` }))}
        value={value.unclassified ?? ""} onChange={(selected) => {
          const key = assetFacets.find((item) => item === selected);
          const next = { ...value, unclassified: key };
          if (key) delete next[key];
          apply(next);
        }} />}
      {expanded && visibleLabelKeys.map((key) => {
        const values = Array.from(new Set([...(labelOptions?.[key] ?? []), ...(value.labels?.[key] ? [value.labels[key]] : [])])).sort();
        return (
          <SearchableSelect
            key={key}
            label={`标签 · ${BUSINESS_LABEL_TITLES[key] ?? key}`}
            placeholder="全部"
            options={values.map((item) => ({ value: item, label: item }))}
            value={value.labels?.[key] ?? ""}
            onChange={(selected) => selectLabel(key, selected)}
          />
        );
      })}
      {expanded && (
        <div className="filter-control">
          <span>精确标签筛选</span>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <SearchableSelect
              label="标签键"
              placeholder="选择标签键"
              searchable={false}
              options={BUSINESS_LABEL_KEYS.map((key) => ({ value: key, label: BUSINESS_LABEL_TITLES[key] ?? key }))}
              value={customLabelKey}
              onChange={(selected) => {
                const matched = BUSINESS_LABEL_KEYS.find((k) => k === selected);
                if (matched) setCustomLabelKey(matched);
              }}
            />
            <input
              aria-label="精确标签值"
              maxLength={200}
              placeholder="输入任意精确值（可跨页匹配）"
              value={customLabelVal}
              onChange={(event) => setCustomLabelVal(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && customLabelVal.trim()) {
                  selectLabel(customLabelKey, customLabelVal.trim());
                  setCustomLabelVal("");
                }
              }}
              className="min-h-10 min-w-[140px] flex-1"
            />
            <button
              type="button"
              className="ds-chip-btn min-h-10 shrink-0"
              disabled={!customLabelVal.trim()}
              onClick={() => {
                const trimmed = customLabelVal.trim();
                if (!trimmed) return;
                selectLabel(customLabelKey, trimmed);
                setCustomLabelVal("");
              }}
            >
              应用标签
            </button>
          </div>
        </div>
      )}
    </FilterBar>
  );
}
