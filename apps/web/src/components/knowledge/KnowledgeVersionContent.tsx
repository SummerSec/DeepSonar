import { Copy, CopyCheck } from "kubai-icons-react";
import { useEffect, useState } from "react";
import type { KnowledgeVersionDetail } from "../../ProjectKnowledgeApi";
import { CitationChip } from "../interactions/CitationChip";

function shortRef(value: string | null | undefined): string {
  return value ? `${value.slice(0, 8)}…` : "—";
}

export function KnowledgeVersionContent({ value }: { value: KnowledgeVersionDetail }) {
  const fileEntries = Object.entries(value.candidate.files ?? {}).sort(([a], [b]) => Number(b === "SKILL.md") - Number(a === "SKILL.md"));
  const [activeFile, setActiveFile] = useState<string>(fileEntries[0]?.[0] ?? "");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const first = fileEntries[0]?.[0] ?? "";
    setActiveFile(first);
    setCopied(false);
  }, [value.id]);

  const selectedFileContent = value.candidate.kind === "memory"
    ? (value.candidate.content ?? "")
    : (value.candidate.files?.[activeFile] ?? fileEntries[0]?.[1] ?? "");

  const copyContent = () => {
    if (!selectedFileContent || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(selectedFileContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <section className="ds-surface">
      <div className="kb-content-head">
        <h3 className="ds-surface-title">版本内容（v{value.version}）</h3>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-xs text-[var(--muted)]">
            SHA-256 {shortRef(value.content_sha256)}
          </span>
          {selectedFileContent && (
            <button type="button" className="kb-btn is-compact" onClick={copyContent}>
              {copied ? <CopyCheck size={14} trigger="none" /> : <Copy size={14} trigger="auto" />}
              <span>{copied ? "已复制" : "复制正文"}</span>
            </button>
          )}
        </div>
      </div>

      <div className="kb-content-body">
        {value.candidate.kind === "memory" ? (
          <pre className="kb-prose-pre">{value.candidate.content ?? ""}</pre>
        ) : fileEntries.length > 0 ? (
          <div>
            {fileEntries.length > 1 && (
              <div className="kb-skill-tabs" role="tablist" aria-label="Skill 文件列表">
                {fileEntries.map(([path]) => (
                  <button
                    key={path}
                    type="button"
                    role="tab"
                    aria-selected={(activeFile || fileEntries[0]?.[0]) === path}
                    className={`kb-version-btn font-mono ${(activeFile || fileEntries[0]?.[0]) === path ? "is-current" : ""}`}
                    onClick={() => setActiveFile(path)}
                  >
                    {path}
                  </button>
                ))}
              </div>
            )}
            <pre className="kb-skill-code">{selectedFileContent}</pre>
          </div>
        ) : (
          <p className="text-xs text-[var(--muted)]">此版本暂无可展示的正文内容。</p>
        )}
      </div>

      {value.human_access !== undefined && (
        <p className="ds-field-hint">
          {value.human_access === null ? "人工访问统计暂不可用" :
            `本版本已记录的人工访问 · 搜索命中 ${value.human_access.search_hits} 次 · 正文返回 ${value.human_access.reads} 次（含刷新）`}
        </p>
      )}
      <div className="kb-sources-block">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-[var(--text)]">来源引用</h4>
          <span className="text-xs text-[var(--muted)]">仅用于追溯，查看证据受原项目权限控制</span>
        </div>
        {value.sources_json?.length ? (
          <div className="flex flex-wrap gap-2">
            {value.sources_json.map((source, index) => (
              <CitationChip
                key={`${source.ref}-${index}`}
                indexLabel={`[${index + 1}]`}
                kindLabel={source.kind}
                title={source.ref}
                meta={source.content_hash ? `sha ${shortRef(source.content_hash)}` : undefined}
                permissionNote="引用仅用于追溯；查看来源证据仍受原项目权限控制。"
              />
            ))}
          </div>
        ) : (
          <p className="text-xs text-[var(--muted)]">没有来源引用</p>
        )}
      </div>
    </section>
  );
}
