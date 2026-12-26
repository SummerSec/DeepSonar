import { X } from "@phosphor-icons/react";
import { ArrowDown, ArrowUp, Search } from "kubai-icons-react/line";
import {
  KNOWLEDGE_SORT_OPTIONS,
  KNOWLEDGE_STATUS_OPTIONS,
  isKnowledgeListSort,
  knowledgeOrderLabel,
} from "../../project-knowledge-card.js";
import {
  DEFAULT_KNOWLEDGE_LIST_ORDER,
  DEFAULT_KNOWLEDGE_LIST_SORT,
  type KnowledgeListOrder,
  type KnowledgeListSort,
} from "../../ProjectKnowledgeApi";
import { SearchableSelect } from "../../SearchableSelect";
import { FilterBar } from "../FilterBar";

const KIND_OPTIONS = [
  { value: "memory", label: "记忆" },
  { value: "skill", label: "Skill" },
] as const;

const PAGE_SIZE_OPTIONS = [
  { value: "10", label: "每页 10 条" },
  { value: "20", label: "每页 20 条" },
] as const;

export interface KnowledgeFilterBarProps {
  scope: "project" | "global";
  showProjectFilter: boolean;
  projectOptions: ReadonlyArray<{ value: string; label: string; hint?: string }>;
  projectFilter: string;
  onChangeProjectFilter: (value: string) => void;
  query: string;
  onChangeQuery: (value: string) => void;
  kind: string;
  onChangeKind: (value: string) => void;
  status: string;
  onChangeStatus: (value: string) => void;
  sort: KnowledgeListSort;
  onChangeSort: (value: KnowledgeListSort) => void;
  order: KnowledgeListOrder;
  onToggleOrder: () => void;
  pageSize: number;
  onChangePageSize: (value: number) => void;
  summary: string;
  onClear?: () => void;
}

export function KnowledgeFilterBar({
  scope,
  showProjectFilter,
  projectOptions,
  projectFilter,
  onChangeProjectFilter,
  query,
  onChangeQuery,
  kind,
  onChangeKind,
  status,
  onChangeStatus,
  sort,
  onChangeSort,
  order,
  onToggleOrder,
  pageSize,
  onChangePageSize,
  summary,
  onClear,
}: KnowledgeFilterBarProps) {
  return (
    <div className={`kb-filter-wrap ${showProjectFilter ? "is-global" : ""}`}>
      <FilterBar
        label={scope === "global" ? "跨项目知识筛选" : "项目知识筛选"}
        summary={summary}
        onClear={onClear}
      >
        <label className="filter-control project-search">
          <span>关键词</span>
          <span className="kb-search-icon" aria-hidden="true">
            <Search size={15} trigger="none" />
          </span>
          <input
            aria-label={scope === "global" ? "搜索全局知识" : "搜索知识"}
            value={query}
            onChange={(event) => onChangeQuery(event.target.value)}
            placeholder={scope === "global" ? "标题、标签或项目" : "标题、标签或标识"}
          />
          {query && (
            <button
              type="button"
              aria-label="清空搜索词"
              onClick={() => onChangeQuery("")}
            >
              <X size={14} />
            </button>
          )}
        </label>

        {showProjectFilter && (
          <SearchableSelect
            label="项目"
            ariaLabel="筛选项目"
            value={projectFilter}
            onChange={onChangeProjectFilter}
            placeholder="全部项目"
            options={projectOptions}
          />
        )}

        <SearchableSelect
          label="类型"
          ariaLabel="知识类型"
          searchable={false}
          value={kind}
          onChange={onChangeKind}
          placeholder="全部类型"
          options={KIND_OPTIONS}
        />

        <SearchableSelect
          label="状态"
          ariaLabel="知识状态"
          searchable={false}
          value={status}
          onChange={onChangeStatus}
          placeholder="全部状态"
          options={KNOWLEDGE_STATUS_OPTIONS}
        />

        <div className="filter-control kb-sort-control">
          <span>排序</span>
          <div className={`kb-sort-segmented ${sort !== DEFAULT_KNOWLEDGE_LIST_SORT || order !== DEFAULT_KNOWLEDGE_LIST_ORDER ? "is-active" : ""}`}>
            <SearchableSelect
              className={`kb-sort-select ${sort === DEFAULT_KNOWLEDGE_LIST_SORT ? "kb-neutral-select" : ""}`}
              ariaLabel="排序方式"
              searchable={false}
              clearable={false}
              value={sort}
              onChange={(value) => onChangeSort(isKnowledgeListSort(value) ? value : DEFAULT_KNOWLEDGE_LIST_SORT)}
              placeholder="Agent 有用"
              options={KNOWLEDGE_SORT_OPTIONS}
            />
            <button
              type="button"
              className={`kb-order-btn ${order === "asc" ? "is-asc" : ""}`}
              aria-label="切换排序方向"
              aria-pressed={order === "asc"}
              title={order === "desc" ? "当前降序，点击切换为升序" : "当前升序，点击切换为降序"}
              onClick={onToggleOrder}
            >
              {order === "desc" ? <ArrowDown size={14} trigger="none" /> : <ArrowUp size={14} trigger="none" />}
              <span>{knowledgeOrderLabel(order)}</span>
            </button>
          </div>
        </div>

        <SearchableSelect
          className="filter-control kb-neutral-select"
          label="每页"
          ariaLabel="每页条数"
          searchable={false}
          clearable={false}
          value={String(pageSize)}
          onChange={(value) => onChangePageSize(Number(value))}
          placeholder="每页 20 条"
          options={PAGE_SIZE_OPTIONS}
        />
      </FilterBar>
    </div>
  );
}
