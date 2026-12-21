import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { projectKnowledgeApi } from "../ProjectKnowledgeApi";
import { formatKnowledgeError, parseKnowledgeKeywords } from "../project-knowledge-card.js";

/** 保存成功后决定编辑草稿的去留：内容没再变就收起，变了就挪到新版本上继续写。 */
export function rebaseEditDraft(current: EditDraft | null, snapshot: EditDraft,
  result: { version: number; version_ref: string }): EditDraft | null {
  if (!current || current.itemId !== snapshot.itemId) return current;
  const untouched = current.title === snapshot.title && current.content === snapshot.content
    && current.reason === snapshot.reason && (current.keywords ?? "") === (snapshot.keywords ?? "");
  if (untouched) return null;
  return { ...current, versionId: result.version_ref, expectedVersion: result.version };
}

/** 切条目/切版本后的草稿去留：同条目同版本保留，刚被保存挪到新版本的草稿多活一轮。 */
export function nextEditDraft(current: EditDraft | null, context: {
  selectedId: string | null; versionId: string | null; keepRebased: boolean;
}): EditDraft | null {
  if (!current || current.itemId !== context.selectedId) return null;
  if (current.versionId === context.versionId) return current;
  return context.keepRebased ? current : null;
}

export interface EditDraft {
  itemId: string;
  versionId: string;
  expectedVersion: number;
  title: string;
  content: string;
  /** 可选标签编辑串（逗号/空格分隔）。 */
  keywords?: string;
  /** 打开编辑时的原始标签串，用于判断是否需要显式提交 keywords。 */
  initialKeywords?: string;
  /** 可选修订原因，随这一版一起保存。 */
  reason?: string;
}

/**
 * 逻辑键由系统生成：纯中文标题折叠后为空，同名英文也会撞，所以再带一个
 * 本份草稿固定的短后缀——同一份草稿重试时不变，不同草稿（含连续新建两条
 * 中文标题）不会互相占用同一个标识。
 */
export function generatedLogicalKey(title: string, draftSuffix: string): string {
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 80);
  return `human-${slug || "note"}-${draftSuffix}`;
}

export interface MaintenanceInput {
  projectId: string;
  selectedId: string | null;
  versionId: string | null;
  refreshKey: number;
  onSelectItem: (itemId: string, projectId?: string) => void;
  onSelectVersion?: (versionId: string) => void;
  onRefresh: () => void;
}

export function useProjectKnowledgeMaintenance(input: MaintenanceInput) {
  const { projectId, selectedId, versionId, onSelectItem, onSelectVersion, onRefresh } = input;
  // 新建草稿按项目隔离：切到别的项目不会带着上一个项目的正文，回到原项目还能接着写。
  interface CreateDraft { open: boolean; title: string; content: string; keywords: string; suffix: string }
  const [drafts, setDrafts] = useState<Record<string, CreateDraft>>({});
  const draftsRef = useRef<Record<string, CreateDraft>>({});
  draftsRef.current = drafts;
  const newSuffix = (): string => Math.random().toString(36).slice(2, 8);
  const draft: CreateDraft = drafts[projectId] ?? { open: false, title: "", content: "", keywords: "", suffix: newSuffix() };
  const updateDraft = useCallback((change: Partial<CreateDraft>) => {
    setDrafts((map) => {
      const current = map[projectId] ?? { open: false, title: "", content: "", keywords: "", suffix: newSuffix() };
      return { ...map, [projectId]: { ...current, ...change } };
    });
  }, [projectId]);
  const createOpen = draft.open;
  const setCreateOpen = useCallback((value: boolean) => updateDraft({ open: value }), [updateDraft]);
  const draftTitle = draft.title;
  const setDraftTitle = useCallback((value: string) => updateDraft({ title: value }), [updateDraft]);
  const draftContent = draft.content;
  const setDraftContent = useCallback((value: string) => updateDraft({ content: value }), [updateDraft]);
  const draftKeywords = draft.keywords;
  const setDraftKeywords = useCallback((value: string) => updateDraft({ keywords: value }), [updateDraft]);
  const draftSuffix = draft.suffix;

  // 新建提交状态与反馈按项目隔离：A 的进行中/失败不影响 B 的按钮与提示。
  interface SubmitState { busy: boolean; notice: string | null; error: string | null }
  const [submits, setSubmits] = useState<Record<string, SubmitState>>({});
  const submitState = submits[projectId] ?? { busy: false, notice: null, error: null };
  const patchSubmit = useCallback((target: string, change: Partial<SubmitState>) => {
    setSubmits((map) => {
      const base: SubmitState = map[target] ?? { busy: false, notice: null, error: null };
      return { ...map, [target]: { ...base, ...change } };
    });
  }, []);
  const createBusy = submitState.busy;
  const createNotice = submitState.notice;
  const createError = submitState.error;

  const [editDraft, setEditDraft] = useState<EditDraft | null>(null);
  const editDraftRef = useRef<EditDraft | null>(null);
  editDraftRef.current = editDraft;
  const keepRebasedDraft = useRef(false);
  const [busyEdits, setBusyEdits] = useState<Record<string, true>>({});
  const [editNotice, setEditNotice] = useState<string | null>(null);
  const [editError, setEditError] = useState<string | null>(null);

  // 下架/恢复反馈独立存放，不借用 createError，避免报错跑到新建表单里。
  // 拆开「可恢复资格 archiveReceipts」与「短时浮条已关闭 dismissedArchiveReceipts」：
  // 关掉浮条只收起短时提示，不删页内「撤销下架」恢复入口。
  const archiveSeqRef = useRef(0);
  const [archiveReceipts, setArchiveReceipts] = useState<Record<string, { receiptId: string; projectId: string; itemId: string; title: string }>>({});
  const [dismissedArchiveReceipts, setDismissedArchiveReceipts] = useState<Record<string, string>>({});
  const [latestArchiveKey, setLatestArchiveKey] = useState<string | null>(null);
  const [itemActionBusy, setItemActionBusy] = useState(false);
  const [itemActionNotice, setItemActionNotice] = useState<string | null>(null);
  const [itemActionError, setItemActionError] = useState<string | null>(null);

  // 切条目或切版本后旧草稿一律作废：草稿只属于打开它时的「项目+条目+基准版本」。
  // 例外：保存成功后草稿已经挪到新版本上（versionId 等于当前版本），此时要保留它继续写。
  const noticeScope = useRef({ projectId, selectedId });
  useEffect(() => {
    if (noticeScope.current.projectId !== projectId || noticeScope.current.selectedId !== selectedId) {
      noticeScope.current = { projectId, selectedId };
      setEditNotice(null);
      setEditError(null);
      setItemActionNotice(null);
      setItemActionError(null);
    }
    const keepRebased = keepRebasedDraft.current;
    keepRebasedDraft.current = false;
    setEditDraft((current) => nextEditDraft(current, { selectedId, versionId, keepRebased }));
  }, [selectedId, versionId, projectId]);

  const editActive = Boolean(editDraft && editDraft.itemId === selectedId && editDraft.versionId === versionId);
  const busyKey = (project: string, itemId: string | null | undefined) => `${project}:${itemId ?? ""}`;
  const editBusy = Boolean(busyEdits[busyKey(projectId, editDraft?.itemId ?? selectedId)]);
  const draftKey = useMemo(() => generatedLogicalKey(draftTitle, draftSuffix), [draftTitle, draftSuffix]);
  const canUndoArchive = useCallback(
    (itemId: string, targetProject = projectId) => Boolean(archiveReceipts[busyKey(targetProject, itemId)]),
    [archiveReceipts, projectId],
  );
  const undoBarReceiptId = useCallback(
    (itemId: string, targetProject = projectId) => archiveReceipts[busyKey(targetProject, itemId)]?.receiptId ?? null,
    [archiveReceipts, projectId],
  );
  const isUndoBarOpen = useCallback((itemId: string, targetProject = projectId) => {
    const key = busyKey(targetProject, itemId);
    const receipt = archiveReceipts[key];
    return Boolean(receipt && dismissedArchiveReceipts[key] !== receipt.receiptId);
  }, [archiveReceipts, dismissedArchiveReceipts, projectId]);
  const dismissUndoBar = useCallback((itemId: string, targetProject = projectId) => {
    const key = busyKey(targetProject, itemId);
    const receipt = archiveReceipts[key];
    if (!receipt) return;
    setDismissedArchiveReceipts((map) => ({ ...map, [key]: receipt.receiptId }));
  }, [archiveReceipts, projectId]);
  const activeUndoTarget = useMemo(() => {
    if (selectedId) {
      const selectedKey = busyKey(projectId, selectedId);
      const selectedReceipt = archiveReceipts[selectedKey];
      if (selectedReceipt && dismissedArchiveReceipts[selectedKey] !== selectedReceipt.receiptId) {
        return selectedReceipt;
      }
    }
    if (latestArchiveKey) {
      const latest = archiveReceipts[latestArchiveKey];
      if (latest && (!projectId || latest.projectId === projectId) && dismissedArchiveReceipts[latestArchiveKey] !== latest.receiptId) {
        return latest;
      }
    }
    return null;
  }, [archiveReceipts, dismissedArchiveReceipts, latestArchiveKey, projectId, selectedId]);

  const currentProject = useRef(projectId);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  currentProject.current = projectId;

  // 提交成功后的处理：判断草稿是否被继续编辑过、必要时保留草稿并换新标识。
  const settleCreate = useCallback((requestProject: string, draftOwnerProject: string, snapshot: { title: string; content: string; keywords: string },
    itemRef: string, suffixAfterSubmit: string): void => {
    const current = draftsRef.current[draftOwnerProject];
    const unchanged = !current || (current.title === snapshot.title && current.content === snapshot.content && current.keywords === snapshot.keywords);
    setDrafts((map) => {
      if (unchanged) {
        const next = { ...map };
        delete next[draftOwnerProject];
        return next;
      }
      const kept = map[draftOwnerProject];
      if (!kept) return map;
      return { ...map, [draftOwnerProject]: { ...kept, suffix: suffixAfterSubmit } };
    });
    if (currentProject.current !== draftOwnerProject) {
      patchSubmit(draftOwnerProject, { busy: false, notice: "新建知识成功（已在对应项目保存）" });
      return;
    }
    if (!unchanged) {
      patchSubmit(draftOwnerProject, { busy: false, notice: "上一次提交已成功；当前草稿已保留，可继续提交" });
      return;
    }
    patchSubmit(draftOwnerProject, { busy: false, notice: "新建知识成功，已打开该条目" });
    onSelectItem(itemRef, requestProject);
    onRefresh();
  }, [patchSubmit, onSelectItem, onRefresh]);

  const submitCreate = useCallback((overrideProjectId?: string) => {
    const draftOwnerProject = projectId;
    const requestProject = typeof overrideProjectId === "string" && overrideProjectId ? overrideProjectId : projectId;
    const snapshot = { title: draftTitle, content: draftContent, keywords: draftKeywords };
    const parsedKeywords = parseKnowledgeKeywords(draftKeywords);
    patchSubmit(draftOwnerProject, { busy: true, notice: null, error: null });
    projectKnowledgeApi.create(requestProject, {
      kind: "memory",
      logical_key: draftKey,
      title: draftTitle.trim(),
      ...(parsedKeywords.length > 0 ? { keywords: parsedKeywords } : {}),
      content: draftContent,
    }).then((result) => settleCreate(requestProject, draftOwnerProject, snapshot, result.item_ref, newSuffix()))
      .catch((error) => patchSubmit(draftOwnerProject, { busy: false, error: formatKnowledgeError(error) }));
  }, [projectId, draftTitle, draftContent, draftKeywords, draftKey, patchSubmit, settleCreate]);

  const editRequest = useRef<{ requestId: number; projectId: string; itemId: string } | null>(null);
  const settleEdit = useCallback((snapshot: EditDraft, requestId: number, result: { version: number; version_ref: string }): void => {
    const request = editRequest.current;
    if (request?.requestId !== requestId) return;
    editRequest.current = null;
    editBusyRef.current = false;
    setBusyEdits((map) => { const next = { ...map }; delete next[busyKey(request.projectId, request.itemId)]; return next; });
    if (currentProject.current !== request.projectId || selectedIdRef.current !== request.itemId) return;
    const next = rebaseEditDraft(editDraftRef.current, snapshot, result);
    const keptDraft = Boolean(next && next !== editDraftRef.current);
    keepRebasedDraft.current = keptDraft;
    setEditDraft(next);
    // 无论草稿是否收起，保存成功后都把视图版本推进到刚生成的最新版本，避免停留在旧版触发二次编辑 409。
    onSelectVersion?.(result.version_ref);
    setEditNotice(`已生成 v${result.version}`);
    onRefresh();
  }, [onRefresh, onSelectVersion]);

  const editBusyRef = useRef(false);
  const failEdit = useCallback((requestId: number, error: unknown): void => {
    const request = editRequest.current;
    if (request?.requestId !== requestId) return;
    editRequest.current = null;
    editBusyRef.current = false;
    setBusyEdits((map) => { const next = { ...map }; delete next[busyKey(request.projectId, request.itemId)]; return next; });
    if (currentProject.current !== request.projectId || selectedIdRef.current !== request.itemId) return;
    setEditError(formatKnowledgeError(error));
  }, []);

  const submitEdit = useCallback(() => {
    if (!editDraft) return;
    if (editBusyRef.current && editRequest.current
      && editRequest.current.projectId === projectId && editRequest.current.itemId === editDraft.itemId) return;
    const snapshot = editDraft;
    const requestId = Date.now() + Math.random();
    editRequest.current = { requestId, projectId, itemId: snapshot.itemId };
    editBusyRef.current = true;
    setBusyEdits((map) => ({ ...map, [busyKey(projectId, snapshot.itemId)]: true }));
    setEditError(null);
    const keywordsChanged = snapshot.keywords !== undefined
      && snapshot.keywords !== (snapshot.initialKeywords ?? "");
    projectKnowledgeApi.revise(projectId, snapshot.itemId, {
      expected_version: snapshot.expectedVersion,
      title: snapshot.title.trim(),
      ...(keywordsChanged ? { keywords: parseKnowledgeKeywords(snapshot.keywords ?? "") } : {}),
      content: snapshot.content,
      ...(snapshot.reason?.trim() ? { reason: snapshot.reason.trim() } : {}),
    }).then((result) => settleEdit(snapshot, requestId, result))
      .catch((error) => failEdit(requestId, error))
      .finally(() => { editBusyRef.current = false; });
  }, [projectId, editDraft, settleEdit, failEdit]);

  const archiveItem = useCallback(async (itemId: string, title = ""): Promise<void> => {
    const requestProject = projectId;
    const key = busyKey(requestProject, itemId);
    setItemActionBusy(true);
    setItemActionNotice(null);
    setItemActionError(null);
    try {
      await projectKnowledgeApi.archive(requestProject, itemId);
      const receiptId = `${key}:${Date.now()}:${++archiveSeqRef.current}`;
      setArchiveReceipts((map) => ({ ...map, [key]: { receiptId, projectId: requestProject, itemId, title } }));
      setLatestArchiveKey(key);
      setDismissedArchiveReceipts((map) => {
        if (!(key in map)) return map;
        const next = { ...map };
        delete next[key];
        return next;
      });
      if (currentProject.current === requestProject && selectedIdRef.current === itemId) {
        setEditDraft(null);
        setItemActionNotice("已下架该条目，可随时恢复生效。");
      }
      onRefresh();
    } catch (error) {
      const formatted = formatKnowledgeError(error);
      if (currentProject.current === requestProject && selectedIdRef.current === itemId) {
        setItemActionError(formatted);
      }
      throw new Error(formatted);
    } finally {
      setItemActionBusy(false);
    }
  }, [projectId, onRefresh]);

  const restoreItem = useCallback(async (itemId: string, targetProject?: string): Promise<void> => {
    const requestProject = targetProject ?? projectId;
    const key = busyKey(requestProject, itemId);
    setItemActionBusy(true);
    setItemActionNotice(null);
    setItemActionError(null);
    try {
      await projectKnowledgeApi.restore(requestProject, itemId);
      setArchiveReceipts((map) => { const next = { ...map }; delete next[key]; return next; });
      setDismissedArchiveReceipts((map) => {
        if (!(key in map)) return map;
        const next = { ...map };
        delete next[key];
        return next;
      });
      setLatestArchiveKey((current) => (current === key ? null : current));
      if (currentProject.current === requestProject && selectedIdRef.current === itemId) {
        setItemActionNotice("已恢复生效。");
      }
      onRefresh();
    } catch (error) {
      const formatted = formatKnowledgeError(error);
      if (currentProject.current === requestProject && selectedIdRef.current === itemId) {
        setItemActionError(formatted);
      }
      throw new Error(formatted);
    } finally {
      setItemActionBusy(false);
    }
  }, [projectId, onRefresh]);

  const openEdit = useCallback((draftToOpen: EditDraft) => {
    setEditDraft(draftToOpen);
    setEditNotice(null);
    setEditError(null);
  }, []);

  return {
    createOpen, setCreateOpen, draftTitle, setDraftTitle, draftContent, setDraftContent, draftKeywords, setDraftKeywords, draftKey,
    createBusy, createNotice, createError, submitCreate,
    editDraft, setEditDraft, editActive, editBusy, editNotice, editError, submitEdit, openEdit,
    archiveReceipts, canUndoArchive, isUndoBarOpen, undoBarReceiptId, dismissUndoBar, activeUndoTarget,
    undoBusy: itemActionBusy, itemActionBusy, itemActionNotice, itemActionError,
    archiveItem, restoreItem, undoArchive: restoreItem,
  };
}
