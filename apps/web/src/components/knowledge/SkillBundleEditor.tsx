import { KNOWLEDGE_LIMITS, KnowledgeSkillBundle, isKnowledgeTextPath } from "@deepsonar/shared-types";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { getAuthGeneration } from "../../auth-session";
import { useOptionalAuth } from "../../auth";
import { projectKnowledgeApi } from "../../ProjectKnowledgeApi";
import { generatedLogicalKey } from "../../pages/useProjectKnowledgeMaintenance";
import { formatKnowledgeError } from "../../project-knowledge-card";

type Files = Record<string, string>;
type Props = {
  projectId: string;
  onReadLost?: () => void;
  current?: { id: string; versionId: string; version: number; title: string; files: Files };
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

type Draft = { suspended?: boolean; title: string; suffix: string; files: Files; path: string; busy: boolean; error: string };
type Drafts = Record<string, Draft>;
const DraftContext = createContext<{
  drafts: Drafts;
  update: (id: string, value?: Draft) => void;
  notify: (message: string) => void;
  forget: (project: string, error: unknown) => void;
} | null>(null);

export function SkillDrafts({ children }: { children: ReactNode }) {
  const actor = useOptionalAuth()?.me?.actor;
  const scope = JSON.stringify([getAuthGeneration(), actor?.name, actor?.type, actor?.project_id, actor?.role, actor?.scopes]);
  return <DraftSession key={scope}>{children}</DraftSession>;
}

function DraftSession({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<Drafts>({});
  const [notice, notify] = useState("");
  const update = useCallback((key: string, value?: Draft) => {
    setDrafts(before => {
      // A late upload or save must not restore the content of a revoked draft.
      if (before[key] && !("SKILL.md" in before[key].files)) return before;
      const next = { ...before };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
  }, []);
  const forget = useCallback((project: string, err: unknown) => {
    if (![401, 403, 404].includes((err as { status?: number })?.status ?? 0)) return;
    setDrafts(before => Object.fromEntries(Object.entries(before).map(([id, draft]) =>
      !project || id.startsWith(project + ":")
        ? [id, { ...draft, busy: false, files: {}, title: "", path: "", error: "内容不可用，已清除草稿。请刷新权限。" }]
        : [id, draft])));

  }, []);
  const busy = Object.values(drafts).some(draft => draft.busy);
  return (
    <DraftContext.Provider value={{ drafts, update, notify, forget }}>
      {busy ? <p role="status">正在处理 Skill，请勿离开此页面。</p> : notice && <p role="status">{notice}</p>}
      {children}
    </DraftContext.Provider>
  );
}

export function useForgetSkillDrafts() {
  return useContext(DraftContext)?.forget;
}

export function SkillBundleEditor({ projectId, current, onSaved, onReadLost }: Props) {
  const owner = useContext(DraftContext);
  const key = projectId + ":" + (current ? current.id + ":" + current.versionId : "new");
  const [initial] = useState<Draft>(() => ({
    title: current?.title ?? "", suffix: Math.random().toString(36).slice(2, 10),
    files: current?.files ?? { "SKILL.md": "" }, path: "SKILL.md", busy: false, error: "",
  }));
  if (!owner) throw new Error("缺少 Skill 草稿上下文");
  const { drafts, update, notify } = owner;
  const draft = drafts[key] ?? initial;
  const { title, suffix, files, path, busy, error } = draft;
  const change = (patch: Partial<Draft>) => update(key, { ...draft, ...patch });
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function upload(input: HTMLInputElement) {
    const selected = Array.from(input.files ?? []);
    input.value = "";
    if (!selected.length || busy) return;
    change({ busy: true, error: "" });
    try {
      const next = await readSkillFiles(selected, files);
      change({ busy: false, error: "", files: next, path: "SKILL.md" });
    } catch (err) {
      change({ busy: false, error: formatKnowledgeError(err) });
    }
  }

  async function checkReadAccess() {
    change({ busy: true, suspended: true });
    try {
      if (current) await projectKnowledgeApi.version(projectId, current.id, current.versionId);
      else await projectKnowledgeApi.list(projectId, { limit: 1 });
      change({ busy: false, suspended: false, error: "保存被拒绝，草稿已保留，可先复制修改。" });
      if (!mounted.current) notify("Skill 未保存，请回到原项目查看草稿。");
    } catch (readError) {
      if ([401, 403, 404].includes((readError as { status?: number })?.status ?? 0)) {
        update(key, { ...initial, files: {}, title: "", error: "内容不可读，已清除这份草稿。" });
        notify("Skill 内容已不可读，已清除这份草稿。");
        if (mounted.current) onReadLost?.();
      } else {
        change({ busy: false, suspended: true, error: "暂时无法确认阅读权限，草稿已隐藏。" });
        notify("Skill 未保存，请重新确认阅读权限。");
      }
    }
  }

  async function save() {
    if (busy || !projectId || !title.trim()) return;
    if (!KnowledgeSkillBundle.safeParse(files).success) return change({ error: limits });
    notify("");
    change({ busy: true, error: "" });
    const data = { title: title.trim(), files };
    try {
      const result = current
        ? await projectKnowledgeApi.revise(projectId, current.id, { ...data, expected_version: current.version })
        : await projectKnowledgeApi.create(projectId, { ...data, kind: "skill", logical_key: generatedLogicalKey(title, suffix) });
      update(key);
      notify("Skill 已保存为 v" + result.version + "，可刷新归属项目查看。");
      if (mounted.current) onSaved(result);
    } catch (err) {
      const message = formatKnowledgeError(err);
      const conflict = (err as { status?: number })?.status === 409 || /conflict|409|版本冲突|版本已/i.test(message);
      if ([401, 403, 404].includes((err as { status?: number })?.status ?? 0)) {
        await checkReadAccess();
        return;
      }
      change({ busy: false, error: current && conflict ? "当前版本已变更。草稿已保留，请先复制修改，再刷新并对照最新版本修订。" : message });
      if (!mounted.current) notify("Skill 未保存，请回到原项目查看草稿。");
    }
  }

  if (!("SKILL.md" in files)) return <p role="alert">{error}</p>;
  if (draft.suspended) return busy ? <p role="status">正在确认阅读权限…</p> : (
    <div role="alert">{error}
      <button type="button" className="kb-btn" onClick={() => void checkReadAccess()}>重新确认阅读权限</button>
    </div>
  );
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3" aria-label="Skill 文件包">
      <p className="ds-field-hint">草稿按项目和版本暂存，离开本页后清除。</p>
      <input aria-label="Skill 标题" className="ds-input w-full" placeholder="Skill 标题" maxLength={200}
        value={title} onChange={e => change({ title: e.target.value })} />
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
            onClick={() => change({ path: name })}>{name}</button>
        ))}
      </div>
      <textarea aria-label={"编辑 " + path} className="ds-input ds-input-mono ds-textarea w-full" rows={7}
        value={files[path] ?? ""} onChange={e => change({ files: { ...files, [path]: e.target.value } })} />
      {path !== "SKILL.md" && (
        <button type="button" className="kb-btn" onClick={() => {
          const copy = { ...files };
          delete copy[path];
          change({ files: copy, path: "SKILL.md" });
        }}>移除此附件</button>
      )}
      {error && <p role="alert" className="ds-field-error">{error}</p>}
      <button type="button" className="ds-primary-btn" disabled={!projectId || !title.trim()} onClick={() => void save()}>
        {busy ? "处理中…" : current ? "保存 Skill 新版本" : "创建 Skill"}
      </button>
    </fieldset>
  );
}
