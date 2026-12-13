import { SearchableMultiSelect } from "../SearchableSelect";
import type { TrafficQueryFacets } from "../traffic-audit-api";
import {
  buildTrafficScopeOptions,
  pruneTrafficScopeSelection,
  type TrafficExplorerScope,
  type TrafficScopeSelection,
} from "../traffic-scope-filter";

export interface TrafficScopeFilterBarProps {
  scope: TrafficExplorerScope;
  value: TrafficScopeSelection;
  facets?: TrafficQueryFacets;
  onChange: (next: TrafficScopeSelection) => void;
}

export function TrafficScopeFilterBar({
  scope,
  value,
  facets,
  onChange,
}: TrafficScopeFilterBarProps) {
  const options = buildTrafficScopeOptions(scope, value, facets);
  const update = (patch: Partial<TrafficScopeSelection>) => {
    onChange(pruneTrafficScopeSelection(value, patch, facets));
  };
  const colClass = scope === "global"
    ? "is-cols-4"
    : scope === "project"
      ? "is-cols-3"
      : "is-cols-2";

  return (
    <div className="traffic-filter-row traffic-scope-bar" role="group" aria-label="流量审计查看范围">
      <div className={`traffic-scope-grid ${colClass}`}>
        {scope === "global" && (
          <div className="ds-field">
            <span className="ds-field-meta">项目</span>
            <SearchableMultiSelect
              placeholder="全部项目"
              ariaLabel="按项目筛选范围"
              emptyText="暂无可选项目"
              value={value.projectIds}
              onChange={(projectIds) => update({ projectIds })}
              options={options.projects}
              className="block [&>button]:w-full"
            />
          </div>
        )}
        {scope !== "task" && (
          <div className="ds-field">
            <span className="ds-field-meta">任务</span>
            <SearchableMultiSelect
              placeholder={scope === "global" && value.projectIds.length > 0 ? "已选项目全部任务" : "全部任务"}
              ariaLabel="按任务筛选范围"
              emptyText="当前范围暂无任务"
              value={value.canvasIds}
              onChange={(canvasIds) => update({ canvasIds })}
              options={options.canvases}
              className="block [&>button]:w-full"
            />
          </div>
        )}
        <div className="ds-field">
          <span className="ds-field-meta">运行 (Job)</span>
          <SearchableMultiSelect
            placeholder="全部运行"
            ariaLabel="按运行筛选范围"
            emptyText="当前范围暂无运行"
            value={value.jobIds}
            onChange={(jobIds) => update({ jobIds })}
            options={options.jobs}
            className="block [&>button]:w-full"
          />
        </div>
        <div className="ds-field">
          <span className="ds-field-meta">尝试 (Attempt)</span>
          <SearchableMultiSelect
            placeholder="全部尝试"
            ariaLabel="按尝试筛选范围"
            emptyText="当前范围暂无尝试"
            value={value.attemptIds}
            onChange={(attemptIds) => update({ attemptIds })}
            options={options.attempts}
            className="block [&>button]:w-full"
          />
        </div>
      </div>
    </div>
  );
}
