import { useEffect, useRef, useState } from "react";
import { Funnel, X } from "@phosphor-icons/react";
import {
  assetCategoryNames, assetFacets, sharedAssetArtifactRoles, sharedAssetDirectorySorts, sharedAssetLifecycles,
  type AssetFacet, type SharedAssetArtifactRole, type SharedAssetDirectorySort, type SharedAssetLifecycle,
} from "@deepsonar/shared-types";
import type { SharedAssetCounts, SharedAssetFilter } from "../api";
import { artifactRoleLabels, facetNames, facetText, facetValues, originLabels } from "../shared-asset-display";
import { SearchableMultiSelect, SearchableSelect } from "../SearchableSelect";
import { FilterBar } from "./FilterBar";

const BUSINESS_LABEL_TITLES: Record<string, string> = {
  round: "轮次",
  evidence_kind: "用途",
  outcome: "结果",
  finding_id: "Finding",
};

const SORT_LABELS: Record<SharedAssetDirectorySort, string> = {
  heat: "复用热度",
  recent: "最近更新",
  key: "文件路径",
};

const LIFECYCLE_LABELS: Record<SharedAssetLifecycle, string> = {
  project_reusable: "复用资产",
  canvas_artifact: "画布工件",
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
    value.origin ? originLabels[value.origin] : "",
    value.lifecycle ? LIFECYCLE_LABELS[value.lifecycle] : "",
    value.artifact_role ? artifactRoleLabels[value.artifact_role] : "",
    value.domain_tag ? `#${value.domain_tag}` : "",
    ...assetFacets.map((key) => facetText(value[key] ?? [], true)).filter(Boolean),
    ...activeLabels.map(([key, val]) => `${BUSINESS_LABEL_TITLES[key] ?? key}: ${val}`),
  ].filter(Boolean);
  const active = Boolean(applied.length || keyword || value.query || (value.sort && value.sort !== "heat"));

  useEffect(() => {
    setKeyword(value.query ?? "");
  }, [value.query]);

  useEffect(() => {
    if (composing || keyword.trim() === (value.query ?? "")) return;
    const timer = setTimeout(() => onChange({ ...value, query: keyword.trim() }), 250);
    return () => clearTimeout(timer);
  }, [keyword, composing, value, onChange]);

  function selectFacet(key: AssetFacet, selected: string[]) {
    onChange({ ...value, [key]: selected });
  }

  function selectLabel(key: string, selected: string) {
    const nextLabels = { ...(value.labels ?? {}) };
    if (selected) nextLabels[key] = selected;
    else delete nextLabels[key];
    onChange({ ...value, labels: Object.keys(nextLabels).length ? nextLabels : undefined });
  }

  const visibleLabelKeys = BUSINESS_LABEL_KEYS.filter(
    (key) => (labelOptions?.[key]?.length ?? 0) > 0 || Boolean(value.labels?.[key]),
  );
  const domainTagOptions = Object.entries(counts?.domain_tags ?? {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ value: tag, label: tag, hint: `${count} 个文件` }));
  if (value.domain_tag && !domainTagOptions.some((item) => item.value === value.domain_tag)) {
    domainTagOptions.unshift({ value: value.domain_tag, label: value.domain_tag, hint: "" });
  }

  return (
    <FilterBar
      label="文件筛选"
      summary={result}
      onClear={active ? () => { setKeyword(""); onChange({ status: value.status }); } : undefined}
    >
      <div className="filter-control asset-search">
        <span>搜索文件</span>
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <input
              ref={search}
              aria-label="搜索文件"
              maxLength={120}
              placeholder="路径、摘要或标签"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) onChange({ ...value, query: keyword.trim() });
              }}
              style={{ paddingRight: 38 }}
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空搜索"
                className="absolute inset-y-0 right-0 grid w-10 place-items-center text-[var(--muted)]"
                onClick={() => { setKeyword(""); onChange({ ...value, query: "" }); search.current?.focus(); }}
              >
                <X size={15} />
              </button>
            )}
          </div>
          <button
            type="button"
            aria-expanded={expanded}
            className="ds-chip-btn min-h-11 shrink-0"
            onClick={() => setExpanded((open) => !open)}
          >
            <Funnel size={16} />筛选{applied.length ? ` (${applied.length})` : ""}
          </button>
        </div>
        {!expanded && applied.length > 0 && <small className="text-[var(--muted)]">{applied.join(" · ")}</small>}
      </div>
      <SearchableSelect
        label="排序"
        placeholder="复用热度"
        searchable={false}
        options={sharedAssetDirectorySorts.map((key) => ({ value: key, label: SORT_LABELS[key] }))}
        value={value.sort ?? "heat"}
        onChange={(selected) => {
          const sort = sharedAssetDirectorySorts.find((item) => item === selected) ?? "heat";
          onChange({ ...value, sort: sort === "heat" ? undefined : sort });
        }}
      />
      {expanded && (
        <SearchableSelect
          label="来源"
          placeholder="全部"
          searchable={false}
          options={(["human", "agent", "system"] as const).map((origin) => ({ value: origin, label: originLabels[origin] }))}
          value={value.origin ?? ""}
          onChange={(selected) => {
            const origin = (["human", "agent", "system"] as const).find((item) => item === selected);
            onChange({ ...value, origin });
          }}
        />
      )}
      {expanded && (
        <SearchableSelect
          label="生命周期"
          placeholder="全部"
          searchable={false}
          options={sharedAssetLifecycles.map((item) => ({ value: item, label: LIFECYCLE_LABELS[item] }))}
          value={value.lifecycle ?? ""}
          onChange={(selected) => {
            const lifecycle = sharedAssetLifecycles.find((item) => item === selected);
            onChange({ ...value, lifecycle: lifecycle as SharedAssetLifecycle | undefined });
          }}
        />
      )}
      {expanded && (
        <SearchableSelect
          label="工件角色"
          placeholder="全部"
          searchable={false}
          options={sharedAssetArtifactRoles.map((role) => ({
            value: role,
            label: artifactRoleLabels[role],
            hint: counts ? `${counts.roles[role] ?? 0} 个文件` : undefined,
          }))}
          value={value.artifact_role ?? ""}
          onChange={(selected) => {
            const role = sharedAssetArtifactRoles.find((item) => item === selected);
            onChange({ ...value, artifact_role: role as SharedAssetArtifactRole | undefined });
          }}
        />
      )}
      {expanded && (
        <SearchableSelect
          label="领域标签"
          placeholder="全部"
          options={domainTagOptions}
          value={value.domain_tag ?? ""}
          onChange={(selected) => onChange({ ...value, domain_tag: selected || undefined })}
        />
      )}
      {expanded && assetFacets.map((key) => (
        <SearchableMultiSelect
          key={key}
          value={value[key] ?? []}
          onChange={(selected) => selectFacet(key, selected)}
          label={facetNames[key]}
          placeholder="全部"
          options={facetValues[key].map((item) => ({
            value: item,
            label: assetCategoryNames[item],
            hint: counts ? `${counts[key][item] ?? 0} 个文件` : undefined,
          }))}
        />
      ))}
      {expanded && visibleLabelKeys.map((key) => {
        const values = Array.from(new Set([
          ...(labelOptions?.[key] ?? []),
          ...(value.labels?.[key] ? [value.labels[key]] : []),
        ])).sort();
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
              placeholder="输入任意精确值"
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
