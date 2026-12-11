export function CursorPageControls({ kind, hasMore, loading, error, onLoad }: {
  kind: "事件" | "运行";
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  onLoad: () => void;
}) {
  let label = `加载更多${kind}`;
  if (loading) label = `正在加载${kind}…`;
  else if (error) label = `重试加载${kind}`;
  return (
    <>
      {error && <p role="status" className="mt-3 text-[11px] text-red-300">{error}</p>}
      {hasMore && (
        <button type="button" disabled={loading} aria-busy={loading} onClick={onLoad}
          className="mt-3 rounded-full px-3 py-1.5 font-mono text-[10px] text-acc-300 ring-1 ring-acc-400/25 hover:bg-acc-400/[.08] disabled:opacity-50">
          {label}
        </button>
      )}
    </>
  );
}
