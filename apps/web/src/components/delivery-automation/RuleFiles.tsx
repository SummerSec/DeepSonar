import { useEffect, useState } from "react";
import { api, type SharedAssetPage } from "../../api";

interface RuleFilesProps {
  projectId: string;
  multiple?: boolean;
  keys: string[];
  onChange: (keys: string[]) => void;
}

export function RuleFiles({ projectId, multiple = false, keys, onChange }: RuleFilesProps) {
  const [open, setOpen] = useState(!keys.length);
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<SharedAssetPage>();
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const label = multiple ? "必须准备好的文件" : "要监听的共享文件";
  const limit = 12;
  const full = multiple && keys.length >= 20;

  useEffect(() => {
    if (!open || query.trim().length > 120) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const result = await api.projectSharedAssets(projectId, { query: query.trim(), offset, limit }, signal);
        if (!signal.aborted) setPage(result);
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : "文件列表加载失败");
      }
    }, query ? 250 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [projectId, open, query, offset, reload]);

  function reset(start: number) {
    setError("");
    setPage(undefined);
    setOffset(start);
  }

  function select(key: string) {
    if (!key || keys.includes(key) || full) return;
    onChange(multiple ? [...keys, key] : [key]);
    if (!multiple) setOpen(false);
  }

  const hasMore = page && (page.counts ? offset + page.items.length < page.counts.exact : page.items.length >= limit);

  return <div className="ar-stack">
    <div className="da-actions-row">
      <strong>{label}</strong>
      <button type="button" className="ar-link" aria-expanded={open} onClick={() => {
        reset(0);
        setQuery("");
        setOpen(!open);
      }}>{open ? "收起搜索" : multiple ? "＋ 添加文件" : "重新选择"}</button>
    </div>
    {keys.length > 0 && <div className="da-actions-row">
      {keys.map((key, i) => <button className="ar-token" type="button" key={i} aria-label={"移除 " + key}
        onClick={() => { onChange(keys.filter((_, index) => index !== i)); if (!open) setOpen(true); }}>
        {key} ×
      </button>)}
    </div>}
    {keys.length > 0 && <small>按文件标识匹配，不固定当前版本。文件暂时不可见时仍会保留所选标识。</small>}
    {open && <div className="ar-picker">
      <input className="da-input" type="search" aria-label={"搜索" + label} value={query}
        placeholder="搜索文件，或输入文件标识" maxLength={240}
        onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }}
        onChange={e => { reset(0); setQuery(e.target.value); }} />
      {query.trim() && !keys.includes(query.trim()) && <button type="button" className="ar-link"
        disabled={full} onClick={() => select(query.trim())}>使用手动标识「{query.trim()}」</button>}
      {query.trim().length > 120 ? <small>搜索最多支持 120 个字符，可直接使用完整文件标识。</small> : error ? <div className="ar-warning" role="alert">
        {error} {keys.length > 0 && "已有文件暂时无法读取，已保留原配置。"}
        <button type="button" className="ar-link" onClick={() => { reset(offset); setReload(v => v + 1); }}>重试</button>
      </div> : !page ? <span role="status">正在加载文件…</span>
        : !page.items.length ? <span role="status">{offset ? "已到最后一页" : query ? "没有匹配的文件" : "暂无共享文件"}</span>
        : <div className="ar-files">
          {page.items.map(asset => {
            const key = asset.logical_key;
            const selected = keys.includes(key);
            return <button key={asset.id} type="button" aria-pressed={selected}
              disabled={selected || full} onClick={() => select(key)}>
              <span><strong>{key.split("/").pop()}</strong><small>{key}</small></span>
              <span>v{asset.current_version} · {selected ? "已选" : "选择"}</span>
            </button>;
          })}
        </div>}
      {(offset > 0 || hasMore) && <div className="da-actions-row">
        <button type="button" className="ar-link" disabled={!offset} onClick={() => reset(Math.max(0, offset - limit))}>上一页</button>
        <span>第 {1 + offset / limit} 页</span>
        <button type="button" className="ar-link" disabled={!hasMore}
          onClick={() => reset(offset + limit)}>下一页</button>
      </div>}
      {full && <small>已选择 20 份材料</small>}
    </div>}
  </div>;
}
