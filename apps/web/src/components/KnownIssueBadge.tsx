/** 仅显示明确的已知标签和上游标识，不把普通标签或任意文本渲染为链接。 */
export function KnownIssueBadge({ tags }: { tags?: readonly string[] }) {
  if (!Array.isArray(tags) || !tags.includes("known_issue")) return null;
  const refs = [...new Set(tags.filter(tag => typeof tag === "string" &&
    /^(?:(?:TODO|FIXME)\s*\([^)]+\)|crbug\.com\/\d+|bugs\.chromium\.org\/p\/chromium\/issues\/detail\?id=\d+|CVE-\d{4}-\d{4,7})$/i.test(tag)))];
  return (
    <span className="inline-flex max-w-full items-center rounded-md border border-[var(--line)] px-1.5 py-0.5 text-[11px] text-[var(--muted)]"
      title={refs.join(" · ") || undefined}>
      <span className="truncate">已知问题{refs.length ? ` · ${refs[0]}` : ""}</span>
    </span>
  );
}
