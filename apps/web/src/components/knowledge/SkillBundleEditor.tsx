import { KNOWLEDGE_LIMITS, KnowledgeSkillBundle, isKnowledgeTextPath } from "@deepsonar/shared-types";
import { useEffect, useRef, useState } from "react";
import { projectKnowledgeApi } from "../../ProjectKnowledgeApi";
import { generatedLogicalKey } from "../../pages/useProjectKnowledgeMaintenance";
import { formatKnowledgeError } from "../../project-knowledge-card";

type Files = Record<string, string>;
type Props = {
  projectId: string;
  current?: { id: string; version: number; title: string; files: Files };
  onSaved: (result: { item_ref: string; version_ref: string; version: number }) => void;
};

const limits = "需包含非空 SKILL.md，附件仅支持 references 下的 md、txt、json、yaml、yml、csv。最多 20 个文件，含路径共 128 KiB。";

export async function readSkillFiles(input: File[], previous: Files): Promise<Files> {
  if (input.length > KNOWLEDGE_LIMITS.files || input.reduce((n, f) => n + f.size, 0) > KNOWLEDGE_LIMITS.bundleBytes) {
    throw new Error(limits);
  }
  const files = { ...previous };
  const seen = new Set<string>();
  for (const file of input) {
    const path = file.webkitRelativePath
      ? file.webkitRelativePath.slice(file.webkitRelativePath.indexOf("/") + 1)
      : file.name === "SKILL.md" ? file.name : "references/" + file.name;
    if (!isKnowledgeTextPath(path) || seen.has(path)) throw new Error("文件路径无效或重复。" + limits);
    seen.add(path);
    try {
      files[path] = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      throw new Error("文件读取失败，请选择 UTF-8 文本。");
    }
    if (files[path].includes("\0")) throw new Error("文件包含二进制内容。");
  }
  if (!KnowledgeSkillBundle.safeParse(files).success) throw new Error(limits);
  return files;
}

export function SkillBundleEditor({ projectId, current, onSaved }: Props) {
  const [title, setTitle] = useState(current?.title ?? "");
  const [suffix] = useState(() => Math.random().toString(36).slice(2, 10));
  const [files, setFiles] = useState<Files>(current?.files ?? { "SKILL.md": "" });
  const [path, setPath] = useState("SKILL.md");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function upload(input: HTMLInputElement) {
    const selected = Array.from(input.files ?? []);
    input.value = "";
    if (!selected.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const next = await readSkillFiles(selected, files);
      setFiles(next);
      setPath("SKILL.md");
    } catch (err) {
      setError(formatKnowledgeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (busy || !projectId || !title.trim()) return;
    if (!KnowledgeSkillBundle.safeParse(files).success) return setError(limits);
    setError("");
    setBusy(true);
    const data = { title: title.trim(), files };
    try {
      const result = current
        ? await projectKnowledgeApi.revise(projectId, current.id, { ...data, expected_version: current.version })
        : await projectKnowledgeApi.create(projectId, { ...data, kind: "skill", logical_key: generatedLogicalKey(title, suffix) });
      if (mounted.current) onSaved(result);
    } catch (err) {
      const message = formatKnowledgeError(err);
      const conflict = (err as { status?: number })?.status === 409 || /conflict|409|版本冲突|版本已/i.test(message);
      setError(current && conflict ? "当前版本已变更。草稿已保留，请先复制修改，再刷新并对照最新版本修订。" : message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3" aria-label="Skill 文件包">
      <input aria-label="Skill 标题" className="ds-input w-full" placeholder="Skill 标题" maxLength={200}
        value={title} onChange={e => setTitle(e.target.value)} />
      <p className="ds-field-hint">{limits} 单选附件放入 references，同路径文件将覆盖草稿中的文件。</p>
      <div className="flex flex-wrap gap-3">
        <label className="kb-btn cursor-pointer">选择文件<input type="file" className="sr-only" multiple
          aria-label="上传 Skill 文件" onChange={e => void upload(e.currentTarget)} /></label>
        <label className="kb-btn cursor-pointer">选择文件夹<input type="file" className="sr-only" multiple
          ref={el => { el?.setAttribute("webkitdirectory", ""); }} aria-label="上传 Skill 文件夹"
          onChange={e => void upload(e.currentTarget)} /></label>
      </div>
      <div className="flex flex-wrap gap-1">
        {Object.keys(files).map(name => (
          <button key={name} type="button" aria-pressed={path === name} className={"kb-version-btn break-all " + (path === name ? "is-current" : "")}
            onClick={() => setPath(name)}>{name}</button>
        ))}
      </div>
      <textarea aria-label={"编辑 " + path} className="ds-input ds-input-mono ds-textarea w-full" rows={7}
        value={files[path] ?? ""} onChange={e => setFiles({ ...files, [path]: e.target.value })} />
      {path !== "SKILL.md" && (
        <button type="button" className="kb-btn" onClick={() => {
          const copy = { ...files };
          delete copy[path];
          setFiles(copy);
          setPath("SKILL.md");
        }}>移除此附件</button>
      )}
      {error && <p role="alert" className="ds-field-error">{error}</p>}
      <button type="button" className="ds-primary-btn" disabled={!projectId || !title.trim()} onClick={() => void save()}>
        {busy ? "处理中…" : current ? "保存 Skill 新版本" : "创建 Skill"}
      </button>
    </fieldset>
  );
}
