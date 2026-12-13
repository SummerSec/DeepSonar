import type { SelectOption } from "./searchable-select-model";
import type { TrafficQueryFacets } from "./traffic-audit-api";

export type TrafficExplorerScope = "task" | "project" | "global";

export interface TrafficScopeSelection {
  projectIds: string[];
  canvasIds: string[];
  jobIds: string[];
  attemptIds: string[];
}

export const EMPTY_TRAFFIC_SCOPE: TrafficScopeSelection = {
  projectIds: [],
  canvasIds: [],
  jobIds: [],
  attemptIds: [],
};

function parseCsvList(params: URLSearchParams, keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of keys) {
    for (const raw of params.getAll(key)) {
      for (const piece of raw.split(",")) {
        const trimmed = piece.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

export function readTrafficScopeFromParams(
  params: URLSearchParams,
  scope: TrafficExplorerScope,
): TrafficScopeSelection {
  return {
    projectIds: scope === "global" ? parseCsvList(params, ["project_ids", "project_id"]) : [],
    canvasIds: scope !== "task" ? parseCsvList(params, ["canvas_ids", "canvas_id"]) : [],
    jobIds: parseCsvList(params, ["job_ids", "job_id"]),
    attemptIds: parseCsvList(params, ["attempt_ids", "attempt_id"]),
  };
}

export function writeTrafficScopeToParams(
  current: URLSearchParams,
  scope: TrafficExplorerScope,
  selection: TrafficScopeSelection,
): URLSearchParams {
  const next = new URLSearchParams(current);
  const setOrDelete = (key: string, legacyKey: string, values: readonly string[], enabled: boolean) => {
    next.delete(legacyKey);
    if (enabled && values.length > 0) next.set(key, values.join(","));
    else next.delete(key);
  };
  setOrDelete("project_ids", "project_id", selection.projectIds, scope === "global");
  setOrDelete("canvas_ids", "canvas_id", selection.canvasIds, scope !== "task");
  setOrDelete("job_ids", "job_id", selection.jobIds, true);
  setOrDelete("attempt_ids", "attempt_id", selection.attemptIds, true);
  return next;
}

export function hasTrafficScopeSelection(selection: TrafficScopeSelection): boolean {
  return (
    selection.projectIds.length > 0
    || selection.canvasIds.length > 0
    || selection.jobIds.length > 0
    || selection.attemptIds.length > 0
  );
}

/**
 * 级联裁剪下级范围：切换上级勾选时，移除已知不再归属当前上级集合的下级 ID，
 * 避免向服务端发送跨项目冲突组合触发 403。
 */
export function pruneTrafficScopeSelection(
  current: TrafficScopeSelection,
  patch: Partial<TrafficScopeSelection>,
  facets?: TrafficQueryFacets,
): TrafficScopeSelection {
  const nextProjects = patch.projectIds ?? current.projectIds;
  let nextCanvases = patch.canvasIds ?? current.canvasIds;
  let nextJobs = patch.jobIds ?? current.jobIds;
  let nextAttempts = patch.attemptIds ?? current.attemptIds;

  const projectSet = new Set(nextProjects);
  const canvasById = new Map((facets?.canvases ?? []).map((c) => [c.id, c]));
  const jobById = new Map((facets?.jobs ?? []).map((j) => [j.id, j]));
  const attemptById = new Map((facets?.attempts ?? []).map((a) => [a.id, a]));

  if (patch.projectIds !== undefined && nextProjects.length > 0) {
    nextCanvases = nextCanvases.filter((id) => {
      const meta = canvasById.get(id);
      return meta ? projectSet.has(meta.project_id) : false;
    });
    nextJobs = nextJobs.filter((id) => {
      const meta = jobById.get(id);
      return meta ? projectSet.has(meta.project_id) : false;
    });
    nextAttempts = nextAttempts.filter((id) => {
      const meta = attemptById.get(id);
      return meta ? projectSet.has(meta.project_id) : false;
    });
  }

  const canvasSet = new Set(nextCanvases);
  if ((patch.projectIds !== undefined || patch.canvasIds !== undefined) && nextCanvases.length > 0) {
    nextJobs = nextJobs.filter((id) => {
      const meta = jobById.get(id);
      return meta ? canvasSet.has(meta.canvas_id) : false;
    });
    nextAttempts = nextAttempts.filter((id) => {
      const meta = attemptById.get(id);
      return meta ? canvasSet.has(meta.canvas_id) : false;
    });
  }

  const jobSet = new Set(nextJobs);
  if ((patch.projectIds !== undefined || patch.canvasIds !== undefined || patch.jobIds !== undefined) && nextJobs.length > 0) {
    nextAttempts = nextAttempts.filter((id) => {
      const meta = attemptById.get(id);
      return meta ? jobSet.has(meta.job_id) : false;
    });
  }

  return {
    projectIds: nextProjects,
    canvasIds: nextCanvases,
    jobIds: nextJobs,
    attemptIds: nextAttempts,
  };
}

function recordCountHint(count: number): string {
  return count > 0 ? `${count} 条流量` : "暂无流量";
}

function jobPrimaryLabel(job: { id: string; type: string; role_name: string | null }): string {
  const roleLabel = job.role_name && job.role_name !== job.type
    ? `${job.role_name} (${job.type})`
    : job.type;
  return `${roleLabel} · ${job.id.slice(0, 8)}`;
}

function attemptPrimaryLabel(attempt: { id: string; attempt_no: number | null }): string {
  return attempt.attempt_no != null
    ? `第 ${attempt.attempt_no} 次尝试 · ${attempt.id.slice(0, 6)}`
    : attempt.id.slice(0, 8);
}

export interface TrafficScopeOptionSets {
  projects: SelectOption[];
  canvases: SelectOption[];
  jobs: SelectOption[];
  attempts: SelectOption[];
}

export function buildTrafficScopeOptions(
  scope: TrafficExplorerScope,
  selection: TrafficScopeSelection,
  facets?: TrafficQueryFacets,
): TrafficScopeOptionSets {
  const projectMap = new Map<string, SelectOption>();
  for (const p of facets?.projects ?? []) {
    projectMap.set(p.id, {
      value: p.id,
      label: p.name,
      hint: recordCountHint(p.record_count),
      keywords: [p.name, p.id],
    });
  }
  for (const id of selection.projectIds) {
    if (!projectMap.has(id)) {
      projectMap.set(id, { value: id, label: id.slice(0, 8), hint: id, keywords: [id] });
    }
  }

  const canvasMap = new Map<string, SelectOption>();
  for (const c of facets?.canvases ?? []) {
    const hintParts = [
      scope === "global" ? c.project_name : null,
      recordCountHint(c.record_count),
    ].filter(Boolean);
    canvasMap.set(c.id, {
      value: c.id,
      label: c.title,
      hint: hintParts.join(" · "),
      keywords: [c.title, c.project_name, c.id],
    });
  }
  for (const id of selection.canvasIds) {
    if (!canvasMap.has(id)) {
      canvasMap.set(id, { value: id, label: id.slice(0, 8), hint: id, keywords: [id] });
    }
  }

  const jobMap = new Map<string, SelectOption>();
  if (facets?.jobs && facets.jobs.length > 0) {
    for (const j of facets.jobs) {
      const hintParts = [
        scope !== "task" && j.canvas_title ? j.canvas_title : null,
        j.status,
        recordCountHint(j.record_count),
      ].filter(Boolean);
      jobMap.set(j.id, {
        value: j.id,
        label: jobPrimaryLabel(j),
        hint: hintParts.join(" · "),
        keywords: [j.id, j.type, j.role_name ?? "", j.canvas_title, j.status ?? ""],
      });
    }
  } else {
    for (const id of facets?.job_ids ?? []) {
      jobMap.set(id, { value: id, label: id.slice(0, 8), hint: id, keywords: [id] });
    }
  }
  for (const id of selection.jobIds) {
    if (!jobMap.has(id)) {
      jobMap.set(id, { value: id, label: id.slice(0, 8), hint: id, keywords: [id] });
    }
  }

  const attemptMap = new Map<string, SelectOption>();
  if (facets?.attempts && facets.attempts.length > 0) {
    for (const a of facets.attempts) {
      const hintParts = [
        `Job ${a.job_id.slice(0, 8)}`,
        a.status,
        recordCountHint(a.record_count),
      ].filter(Boolean);
      attemptMap.set(a.id, {
        value: a.id,
        label: attemptPrimaryLabel(a),
        hint: hintParts.join(" · "),
        keywords: [a.id, a.job_id, a.attempt_no != null ? `#${a.attempt_no}` : "", a.status ?? ""],
      });
    }
  } else {
    for (const id of facets?.attempt_ids ?? []) {
      attemptMap.set(id, { value: id, label: id.slice(0, 8), hint: id, keywords: [id] });
    }
  }
  for (const id of selection.attemptIds) {
    if (!attemptMap.has(id)) {
      attemptMap.set(id, { value: id, label: id.slice(0, 8), hint: id, keywords: [id] });
    }
  }

  return {
    projects: [...projectMap.values()],
    canvases: [...canvasMap.values()],
    jobs: [...jobMap.values()],
    attempts: [...attemptMap.values()],
  };
}

export function summarizeTrafficScopeChips(
  scope: TrafficExplorerScope,
  selection: TrafficScopeSelection,
  facets?: TrafficQueryFacets,
): string[] {
  const chips: string[] = [];
  const projectNames = new Map((facets?.projects ?? []).map((p) => [p.id, p.name]));
  const canvasTitles = new Map((facets?.canvases ?? []).map((c) => [c.id, c.title]));
  const jobLabels = new Map((facets?.jobs ?? []).map((j) => [j.id, jobPrimaryLabel(j)]));
  const attemptLabels = new Map((facets?.attempts ?? []).map((a) => [a.id, attemptPrimaryLabel(a)]));

  if (scope === "global" && selection.projectIds.length > 0) {
    const names = selection.projectIds.map((id) => projectNames.get(id) ?? id.slice(0, 8));
    chips.push(`项目 ${names.join(", ")}`);
  }
  if (scope !== "task" && selection.canvasIds.length > 0) {
    const titles = selection.canvasIds.map((id) => canvasTitles.get(id) ?? id.slice(0, 8));
    chips.push(`任务 ${titles.join(", ")}`);
  }
  if (selection.jobIds.length > 0) {
    const labels = selection.jobIds.map((id) => jobLabels.get(id) ?? id.slice(0, 8));
    chips.push(`运行 ${labels.join(", ")}`);
  }
  if (selection.attemptIds.length > 0) {
    const labels = selection.attemptIds.map((id) => attemptLabels.get(id) ?? id.slice(0, 8));
    chips.push(`尝试 ${labels.join(", ")}`);
  }
  return chips;
}
