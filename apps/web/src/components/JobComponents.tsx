import { FrozenMaterializationPack } from "@deepsonar/shared-types";

export function JobComponents({ pack, evidence }: { pack: unknown; evidence: unknown }) {
  const parsed = FrozenMaterializationPack.safeParse(pack);
  if (!parsed.success || !parsed.data.components.length) {
    const status = parsed.success ? "没有配置扩展"
      : pack == null ? "缺少快照，无法核实" : "快照格式异常，无法核实";
    return <p className="mt-3 text-xs text-[var(--muted)]">运行扩展 · {status}</p>;
  }
  const prepared = Boolean(evidence && typeof evidence === "object"
    && "prepared_component_pack" in evidence && evidence.prepared_component_pack === parsed.data.pack_fingerprint);
  return (
    <details className="mt-3 text-xs">
      <summary className="cursor-pointer">运行扩展 · {parsed.data.components.length} 项</summary>
      {parsed.data.components.map(c => (
        <div key={c.component_id} className="mt-2 space-y-1 break-all">
          <strong>{c.source} · {c.version}</strong>
          <div>{prepared ? "已准备加载文件" : "已冻结，尚无准备记录"}</div>
          <div>镜像预装 · {c.image_key} · {c.agent_cli}{c.allow_network ? " · 需要出网" : ""}</div>
          <div>摘要 · {c.digest}</div>
          {c.manuals_path && <div>运行手册 · {c.manuals_path}</div>}
        </div>
      ))}
    </details>
  );
}
