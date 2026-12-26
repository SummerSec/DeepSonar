import { X } from "@phosphor-icons/react";
import { ChevronDown, CircleCheck, Search } from "kubai-icons-react";
import { useMemo, useState } from "react";
import { type SkillSource, type SkillSourceDetail } from "../api";
import { SearchableMultiSelect } from "../SearchableSelect";
import {
  countIncludedModules,
  groupModuleOptions,
  isPluginGroupExpanded,
  moduleIsIncluded,
  moduleSelectorFor,
  pluginSelectorFor,
  selectorIsActive,
  sourceSelectorFor,
  toggleExplicitModule,
  togglePluginGroupExpanded,
  toggleSelector,
  type ModulePickerOption,
} from "../module-selector-state";

export function RoleModulePicker({
  sources,
  sourceDetails,
  selected,
  onChange,
}: {
  sources: SkillSource[];
  sourceDetails: Record<string, SkillSourceDetail>;
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [expandOverrides, setExpandOverrides] = useState<Map<string, boolean>>(() => new Map());

  const options = useMemo<ModulePickerOption[]>(
    () =>
      sources.flatMap((source) =>
        (sourceDetails[source.id]?.catalog_json ?? []).map((module) => ({
          ...module,
          key: moduleSelectorFor(source.id, module.id),
          sourceId: source.id,
          sourceName: source.name,
        })),
      ),
    [sources, sourceDetails],
  );
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return options.filter(
      (option) =>
        (!sourceIds.length || sourceIds.includes(option.sourceId)) &&
        `${option.name} ${option.description} ${option.plugin} ${option.kind} ${option.sourceName}`
          .toLowerCase()
          .includes(needle),
    );
  }, [options, query, sourceIds]);
  const groups = useMemo(() => groupModuleOptions(options), [options]);
  const visibleKeys = filtered.map((option) => option.key);
  const allVisibleDirectSelected = visibleKeys.length > 0 && visibleKeys.every((key) => selected.includes(key));
  const toggleOne = (option: ModulePickerOption) => onChange(toggleExplicitModule(selected, option.sourceId, option.id));
  const toggleVisible = () => {
    if (allVisibleDirectSelected) onChange(selected.filter((key) => !visibleKeys.includes(key)));
    else onChange([...new Set([...selected, ...visibleKeys])]);
  };
  const selectedGroupSelectors = selected.filter((value) => value.includes(":plugin:") || value.endsWith(":source:*"));
  const selectedDirectOptions = options.filter((option) => selected.includes(option.key));
  const sourceOptions = sources
    .map((source) => ({
      source,
      options: filtered.filter((option) => option.sourceId === source.id),
      total: options.filter((option) => option.sourceId === source.id).length,
    }))
    .filter(({ source }) => !sourceIds.length || sourceIds.includes(source.id));

  const visiblePluginKeys = useMemo(() => {
    const keys: string[] = [];
    for (const { source, options: sourceVisible } of sourceOptions) {
      for (const group of groups.filter((item) => item.sourceId === source.id)) {
        const visible = group.options.filter((option) => sourceVisible.some((item) => item.key === option.key));
        if (visible.length > 0 || !query.trim()) keys.push(group.selector);
      }
    }
    return keys;
  }, [groups, query, sourceOptions]);

  const expandAllVisible = () => {
    setExpandOverrides((current) => {
      const next = new Map(current);
      for (const key of visiblePluginKeys) next.set(key, true);
      return next;
    });
  };
  const collapseAll = () => setExpandOverrides(new Map(visiblePluginKeys.map((key) => [key, false])));

  return (
    <div className="module-picker rw-module-picker">
      <div className="module-toolbar">
        <div className="selector-search flex-1">
          <Search size={14} trigger="none" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索 Skill、Command、插件或说明"
          />
        </div>
        <SearchableMultiSelect
          value={sourceIds}
          onChange={setSourceIds}
          options={sources.map((source) => ({ value: source.id, label: source.name }))}
          placeholder="全部模块源"
          ariaLabel="模块来源"
          className="block [&>button]:w-full"
        />
      </div>
      <div className="module-summary">
        <span>
          <strong>{selected.length}</strong> 个选择器已选 · 当前显示 {filtered.length} 个模块
        </span>
        <div>
          <button type="button" onClick={expandAllVisible} disabled={visiblePluginKeys.length === 0}>
            展开插件
          </button>
          <button type="button" onClick={collapseAll} disabled={visiblePluginKeys.length === 0}>
            全部折叠
          </button>
          <button type="button" onClick={toggleVisible} disabled={visibleKeys.length === 0}>
            {allVisibleDirectSelected ? "取消当前结果" : "全选当前结果"}
          </button>
          {selected.length > 0 && (
            <button type="button" onClick={() => onChange([])}>
              全部清空
            </button>
          )}
        </div>
      </div>
      {selectedGroupSelectors.length > 0 && (
        <div className="selected-modules">
          {selectedGroupSelectors.map((selector) => (
            <button
              type="button"
              key={selector}
              onClick={() => onChange(toggleSelector(selected, selector))}
              title="取消整组选择"
            >
              <span>{selector.endsWith(":source:*") ? "整源" : `插件 · ${selector.split(":plugin:")[1] ?? selector}`}</span>
              <X size={11} />
            </button>
          ))}
        </div>
      )}
      {selectedDirectOptions.length > 0 && (
        <div className="selected-modules">
          {selectedDirectOptions.map((option) => (
            <button type="button" key={option.key} onClick={() => toggleOne(option)} title="移除单个模块">
              <span>{option.name}</span>
              <X size={11} />
            </button>
          ))}
        </div>
      )}
      <div className="module-results">
        {sourceOptions.map(({ source, options: sourceVisible, total }) => {
          const sourceSelector = sourceSelectorFor(source.id);
          const sourceActive = selectorIsActive(selected, sourceSelector);
          const sourceGroups = groups
            .filter((group) => group.sourceId === source.id)
            .map((group) => ({
              ...group,
              options: group.options.filter((option) => sourceVisible.some((item) => item.key === option.key)),
            }))
            .filter((group) => group.options.length > 0 || !query.trim());
          return (
            <div key={source.id} className="module-source-group">
              <div className="module-group-heading">
                <span>
                  <strong>{source.name}</strong>
                  <small>
                    {total > 0 ? `${total} 个目录项 · ${sourceGroups.length} 个插件` : "目录为空，请先同步"}
                    {source.trust_status !== "trusted"
                      ? ` · ${source.trust_status === "quarantined" ? "待审批" : "未启用"}`
                      : ""}
                  </small>
                </span>
                <button
                  type="button"
                  disabled={total === 0}
                  className={sourceActive ? "is-selected" : ""}
                  onClick={() => onChange(toggleSelector(selected, sourceSelector))}
                >
                  {sourceActive ? "取消整源" : "挂载整源"}
                </button>
              </div>
              {sourceGroups.map((group) => {
                const pluginExplicit = selectorIsActive(selected, pluginSelectorFor(group.sourceId, group.plugin));
                const pluginActive = pluginExplicit || sourceActive;
                const included = countIncludedModules(group.options, selected);
                const expanded = isPluginGroupExpanded({
                  groupKey: group.selector,
                  query,
                  overrides: expandOverrides,
                  hasVisibleModules: group.options.length > 0,
                });
                return (
                  <div
                    key={group.selector}
                    className={`module-plugin-group${expanded ? " is-expanded" : " is-collapsed"}`}
                  >
                    <div className="module-group-heading module-plugin-heading">
                      <button
                        type="button"
                        className="module-plugin-toggle"
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandOverrides((current) => togglePluginGroupExpanded(current, group.selector, expanded))
                        }
                      >
                        <ChevronDown
                          size={13}
                          trigger="none"
                          className={`module-plugin-caret ${expanded ? "is-open" : ""}`}
                        />
                        <span>
                          <strong>{group.plugin}</strong>
                          <small>
                            {group.options.length} 个模块
                            {included > 0 ? ` · ${included} 已选` : ""}
                            {sourceActive ? " · 随整源包含" : pluginExplicit ? " · 整插件挂载" : " · 点开可单选"}
                          </small>
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={sourceActive}
                        className={pluginActive ? "is-selected" : ""}
                        onClick={() => onChange(toggleSelector(selected, group.selector))}
                      >
                        {sourceActive ? "随整源" : pluginExplicit ? "取消插件" : "挂载插件"}
                      </button>
                    </div>
                    {expanded &&
                      group.options.map((option) => {
                        const checked = moduleIsIncluded(option, selected);
                        const inherited = checked && !selected.includes(option.key);
                        return (
                          <label key={option.key} className={checked ? "is-selected" : ""}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={inherited}
                              onChange={() => toggleOne(option)}
                            />
                            <span className="module-check">
                              {checked && <CircleCheck size={12} trigger="none" />}
                            </span>
                            <span className="min-w-0 flex-1">
                              <strong>{option.name}</strong>
                              <small>
                                {option.description || `${option.plugin} 中的 ${option.kind}`}
                                {inherited ? " · 随组包含" : ""}
                              </small>
                            </span>
                            <span className="module-meta">
                              <em>{option.kind}</em>
                              <small>
                                {option.sourceName} / {option.plugin}
                              </small>
                            </span>
                          </label>
                        );
                      })}
                  </div>
                );
              })}
            </div>
          );
        })}
        {sources.length === 0 && (
          <div className="selector-empty">尚未添加模块源，请先到「模块源」登记并同步仓库。</div>
        )}
        {sources.length > 0 && filtered.length === 0 && (
          <div className="selector-empty">没有匹配的模块；空目录请先同步，插件/整源选择会在下一 Job 按当前 catalog 展开。</div>
        )}
      </div>
    </div>
  );
}
