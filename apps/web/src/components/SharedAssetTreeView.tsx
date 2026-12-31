import { useMemo, useState } from "react";
import { File } from "@phosphor-icons/react";
import { ChevronRight, Folder } from "kubai-icons-react";
import type { SharedAsset } from "../api";
import { artifactRoleLabels, classificationSourceLabels, formatBytes } from "../shared-asset-display";

interface TreeFolderNode {
  path: string;
  name: string;
  children: Map<string, TreeFolderNode>;
  files: SharedAsset[];
  fileCount: number;
  heatSum: number;
}

function createFolder(path: string, name: string): TreeFolderNode {
  return { path, name, children: new Map(), files: [], fileCount: 0, heatSum: 0 };
}

function buildTree(assets: SharedAsset[]): TreeFolderNode {
  const root = createFolder("", "根目录");
  for (const asset of assets) {
    const parts = asset.logical_key.split("/").filter(Boolean);
    const dirs = parts.slice(0, -1);
    let node = root;
    const heat = asset.reuse_heat ?? 0;
    node.fileCount += 1;
    node.heatSum += heat;
    let currentPath = "";
    for (const dir of dirs) {
      currentPath = currentPath ? `${currentPath}/${dir}` : dir;
      let child = node.children.get(dir);
      if (!child) {
        child = createFolder(currentPath, dir);
        node.children.set(dir, child);
      }
      node = child;
      node.fileCount += 1;
      node.heatSum += heat;
    }
    node.files.push(asset);
  }
  return root;
}

function TreeBranch({
  node,
  depth,
  collapsed,
  onToggle,
  onInspect,
  writable,
  onPromote,
  busy,
}: {
  node: TreeFolderNode;
  depth: number;
  collapsed: Set<string>;
  onToggle: (path: string) => void;
  onInspect: (asset: SharedAsset) => void;
  writable: boolean;
  onPromote?: (asset: SharedAsset) => void;
  busy: boolean;
}) {
  const folders = Array.from(node.children.values()).sort((a, b) => b.heatSum - a.heatSum || a.name.localeCompare(b.name));
  const files = [...node.files].sort((a, b) => (b.reuse_heat ?? 0) - (a.reuse_heat ?? 0) || a.logical_key.localeCompare(b.logical_key));

  return (
    <ul className={depth === 0 ? "space-y-1" : "ml-4 space-y-1 border-l border-[var(--line)] pl-3"}>
      {folders.map((folder) => {
        const isOpen = !collapsed.has(folder.path);
        return (
          <li key={folder.path}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => onToggle(folder.path)}
              className="flex min-h-10 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] hover:bg-[var(--surface-hover)]"
            >
              <ChevronRight
                size={14}
                trigger="none"
                className={`shrink-0 text-[var(--muted)] transition-transform duration-150 motion-reduce:transition-none ${isOpen ? "rotate-90" : ""}`}
              />
              <Folder size={15} trigger="none" className="shrink-0 text-[var(--muted)]" />
              <span className="min-w-0 truncate font-medium text-[var(--text)]">{folder.name}</span>
              <span className="ml-auto shrink-0 text-[12px] tabular-nums text-[var(--muted)]">
                {folder.fileCount} 项{folder.heatSum > 0 ? ` · 复用 ${folder.heatSum}` : ""}
              </span>
            </button>
            {isOpen && (
              <TreeBranch
                node={folder}
                depth={depth + 1}
                collapsed={collapsed}
                onToggle={onToggle}
                onInspect={onInspect}
                writable={writable}
                onPromote={onPromote}
                busy={busy}
              />
            )}
          </li>
        );
      })}
      {files.map((asset) => {
        const fileName = asset.logical_key.split("/").pop() ?? asset.logical_key;
        const heat = asset.reuse_heat ?? 0;
        const canPromote = writable && onPromote && asset.scope_type === "project" && asset.lifecycle === "canvas_artifact";
        return (
          <li key={asset.id} className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-[var(--surface-hover)]">
            <button
              type="button"
              data-asset-id={asset.id}
              onClick={() => onInspect(asset)}
              className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left"
            >
              <File size={15} className="shrink-0 text-[var(--muted)]" />
              <span className="min-w-0 truncate font-mono text-[13px] text-[var(--text)]" title={asset.logical_key}>{fileName}</span>
              <span className="ds-pill shrink-0 font-mono text-[11px]">v{asset.version}</span>
              {asset.artifact_role && asset.artifact_role !== "other" && (
                <span className="ds-pill hidden shrink-0 text-[11px] sm:inline-flex">{artifactRoleLabels[asset.artifact_role]}</span>
              )}
              <span className="ds-pill hidden shrink-0 text-[11px] md:inline-flex">{classificationSourceLabels[asset.classification.source]}</span>
              <span className="ml-auto shrink-0 text-[12px] tabular-nums text-[var(--muted)]">
                {heat > 0 ? `复用 ${heat} · ` : ""}{formatBytes(Number(asset.bytes))}
              </span>
            </button>
            {canPromote && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onPromote(asset)}
                className="ds-chip-btn min-h-9 shrink-0 px-2.5 text-[11px]"
              >
                提升为复用
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function SharedAssetTreeView({
  assets,
  writable,
  busy,
  onInspect,
  onPromote,
}: {
  assets: SharedAsset[];
  writable: boolean;
  busy: boolean;
  onInspect: (asset: SharedAsset) => void;
  onPromote?: (asset: SharedAsset) => void;
}) {
  const tree = useMemo(() => buildTree(assets), [assets]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  if (!assets.length) return null;

  function toggleFolder(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  return (
    <div aria-label="目录树视图" className="py-2">
      <TreeBranch
        node={tree}
        depth={0}
        collapsed={collapsed}
        onToggle={toggleFolder}
        onInspect={onInspect}
        writable={writable}
        onPromote={onPromote}
        busy={busy}
      />
    </div>
  );
}
