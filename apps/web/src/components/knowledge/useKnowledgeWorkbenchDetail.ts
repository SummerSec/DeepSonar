import { useForgetSkillDrafts } from "./SkillBundleEditor";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatKnowledgeError } from "../../project-knowledge-card.js";
import {
  projectKnowledgeApi,
  type KnowledgeDetail,
  type KnowledgeFeedbackOutcome,
  type KnowledgeGrant,
  type KnowledgeUsage,
  type KnowledgeVersion,
  type KnowledgeVersionDetail,
} from "../../ProjectKnowledgeApi";
import type { VersionFeedbackState } from "./KnowledgeDetailPane";

function emptyFeedbackState(versionId = ""): VersionFeedbackState {
  return { versionId, status: "loading", counts: null, items: [], nextOffset: null };
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

export function useKnowledgeWorkbenchDetail({
  selectedProjectId,
  selectedItemId,
  canRead,
  refresh,
}: {
  selectedProjectId: string | null;
  selectedItemId: string | null;
  canRead: boolean;
  refresh: number;
}) {
  const forget = useForgetSkillDrafts();
  const [detail, setDetail] = useState<KnowledgeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [versions, setVersions] = useState<KnowledgeVersion[]>([]);
  const [nextVersionOffset, setNextVersionOffset] = useState<number | null>(null);
  const [versionId, setVersionId] = useState<string | null>(null);
  const versionIdRef = useRef<string | null>(null);
  versionIdRef.current = versionId;
  const loadedSelectionRef = useRef<string | null>(null);
  const [version, setVersion] = useState<KnowledgeVersionDetail | null>(null);

  const [versionFeedbackState, setVersionFeedbackState] = useState<VersionFeedbackState>(() => emptyFeedbackState());
  const [feedbackOutcome, setFeedbackOutcome] = useState<KnowledgeFeedbackOutcome | "">("");
  const [usageIndex, setUsageIndex] = useState<Record<string, KnowledgeUsage>>({});
  const [grants, setGrants] = useState<KnowledgeGrant[]>([]);

  const rememberUsage = useCallback((rows: readonly KnowledgeVersion[]) => {
    setUsageIndex((current) => {
      const next = { ...current };
      let changed = false;
      for (const row of rows) {
        if (row.usage) {
          next[row.id] = row.usage;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);

  useEffect(() => {
    if (!canRead || !selectedProjectId || !selectedItemId) {
      loadedSelectionRef.current = null;
      setDetail(null);
      setVersions([]);
      setNextVersionOffset(null);
      setVersion(null);
      setVersionId(null);
      return;
    }
    const selectionToken = `${selectedProjectId}:${selectedItemId}`;
    const sameItemRefresh = loadedSelectionRef.current === selectionToken;
    loadedSelectionRef.current = selectionToken;
    if (!sameItemRefresh) {
      setVersionId(null);
      versionIdRef.current = null;
    }
    const controller = new AbortController();
    let active = true;
    setDetailError(null);
    setDetailLoading(true);
    setVersion(null);
    setVersions([]);
    projectKnowledgeApi.detail(selectedProjectId, selectedItemId, controller.signal)
      .then(async (result) => {
        if (!active || controller.signal.aborted) return;
        setDetail(result);
        setVersions(result.versions);
        rememberUsage(result.versions);
        setNextVersionOffset(result.versions_next_offset);
        setDetailLoading(false);
        const fallback = result.active_version_id ?? result.versions[0]?.id ?? null;
        const wanted = sameItemRefresh ? versionIdRef.current : null;
        if (!wanted) {
          setVersionId(fallback);
          return;
        }
        try {
          await projectKnowledgeApi.version(selectedProjectId, selectedItemId, wanted, controller.signal);
          if (active && !controller.signal.aborted) setVersionId(wanted);
        } catch {
          if (active && !controller.signal.aborted) setVersionId(fallback);
        }
      })
      .catch((error) => {
        if (!active || controller.signal.aborted || isAbortError(error)) return;
        forget?.(selectedProjectId, error);
        setDetail(null);
        setDetailError(formatKnowledgeError(error));
        setDetailLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedProjectId, selectedItemId, canRead, refresh, rememberUsage]);

  useEffect(() => {
    setFeedbackOutcome("");
  }, [selectedProjectId, selectedItemId, versionId]);

  useEffect(() => {
    if (!canRead || !selectedProjectId || !selectedItemId || !versionId) {
      setVersion(null);
      setGrants([]);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setDetailError(null);
    projectKnowledgeApi.version(selectedProjectId, selectedItemId, versionId, controller.signal)
      .then((detailVersion) => {
        if (!active || controller.signal.aborted) return;
        setVersion(detailVersion);
        if (detailVersion.item.kind === "skill" && typeof projectKnowledgeApi.grants === "function") {
          projectKnowledgeApi.grants(selectedProjectId, selectedItemId, versionId)
            .then((versionGrants) => { if (active && !controller.signal.aborted) setGrants(versionGrants); })
            .catch(() => { if (active && !controller.signal.aborted) setGrants([]); });
        } else {
          setGrants([]);
        }
      })
      .catch((error) => {
        if (active && !controller.signal.aborted && !isAbortError(error)) {
          forget?.(selectedProjectId, error);
          setVersion(null);
          setGrants([]);
          setDetailError(formatKnowledgeError(error));
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedProjectId, selectedItemId, versionId, canRead, refresh]);

  useEffect(() => {
    if (!canRead || !selectedProjectId || !selectedItemId || !versionId) {
      setVersionFeedbackState(emptyFeedbackState());
      return;
    }
    if (typeof projectKnowledgeApi.versionFeedback !== "function") {
      setVersionFeedbackState({
        versionId,
        status: "ready",
        counts: { total: 0, success: 0, failure: 0, inapplicable: 0, unrated: 0 },
        items: [],
        nextOffset: null,
      });
      return;
    }
    const wanted = versionId;
    let active = true;
    setVersionFeedbackState(emptyFeedbackState(wanted));
    projectKnowledgeApi.versionFeedback(selectedProjectId, selectedItemId, wanted, {
      outcome: feedbackOutcome || undefined,
      limit: 10,
      offset: 0,
    })
      .then((result) => {
        if (!active) return;
        setVersionFeedbackState({
          versionId: wanted,
          status: "ready",
          counts: result.counts,
          items: Array.isArray(result.items) ? result.items : [],
          nextOffset: result.next_offset ?? null,
        });
      })
      .catch(() => {
        if (!active) return;
        setVersionFeedbackState({ versionId: wanted, status: "error", counts: null, items: [], nextOffset: null });
      });
    return () => { active = false; };
  }, [selectedProjectId, selectedItemId, versionId, feedbackOutcome, canRead, refresh]);

  const loadMoreVersions = useCallback(async () => {
    if (!selectedProjectId || !selectedItemId || nextVersionOffset === null) return;
    try {
      const page = await projectKnowledgeApi.versions(selectedProjectId, selectedItemId, nextVersionOffset);
      rememberUsage(page.items);
      setVersions((current) => [...current, ...page.items.filter((item) => !current.some((prior) => prior.id === item.id))]);
      setNextVersionOffset(page.next_offset);
    } catch (error) {
      setDetailError(formatKnowledgeError(error));
    }
  }, [nextVersionOffset, rememberUsage, selectedItemId, selectedProjectId]);

  const loadMoreFeedback = useCallback(async () => {
    if (!selectedProjectId || !selectedItemId || !versionId || versionFeedbackState.nextOffset === null) return;
    const wanted = versionId;
    try {
      const page = await projectKnowledgeApi.versionFeedback(selectedProjectId, selectedItemId, wanted, {
        outcome: feedbackOutcome || undefined,
        limit: 10,
        offset: versionFeedbackState.nextOffset,
      });
      setVersionFeedbackState((current) => {
        if (current.versionId !== wanted) return current;
        const incoming = Array.isArray(page.items) ? page.items : [];
        return {
          ...current,
          counts: page.counts,
          items: [...current.items, ...incoming.filter((entry) => !current.items.some((prior) => prior.id === entry.id))],
          nextOffset: page.next_offset ?? null,
        };
      });
    } catch {
      // 保留已有明细
    }
  }, [feedbackOutcome, selectedItemId, selectedProjectId, versionFeedbackState.nextOffset, versionId]);

  const selectedVersionUsage = version
    ? versions.find((entry) => entry.id === version.id)?.usage ?? usageIndex[version.id] ?? null
    : null;
  const currentFeedbackState = version && versionFeedbackState.versionId === version.id
    ? versionFeedbackState
    : null;

  return {
    detail,
    setDetail,
    detailLoading,
    detailError,
    versions,
    nextVersionOffset,
    versionId,
    setVersionId,
    version,
    selectedVersionUsage,
    currentFeedbackState,
    feedbackOutcome,
    setFeedbackOutcome,
    grants,
    loadMoreVersions,
    loadMoreFeedback,
  };
}
