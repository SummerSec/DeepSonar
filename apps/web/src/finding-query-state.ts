import { readDates, timeQuery } from "./project-dates";
import type { CanvasNode, FindingQueryFilters } from "./api";
import { readMultiSearchParam, writeMultiSearchParam } from "./searchable-select-model";

export const FINDING_FILTER_PARAMS = ["severity", "profile", "verify", "disposition", "project", "canvas", "q", "risk_date"] as const;
export const FINDING_PAGE_SIZE = 50;

export function linkedFindingId(node: CanvasNode, seen?: ReadonlyMap<string, string>): string | null {
  if (node.node_type !== "finding") return null;
  const id = node.body_json?.finding_id;
  return typeof id === "string" && id ? id : seen?.get(node.id) ?? null;
}

export type FindingView = "active" | "below_threshold" | "excluded";

export function readFindingView(params: URLSearchParams): FindingView {
  const raw = params.get("view");
  if (raw === "below_threshold") return "below_threshold";
  if (raw === "excluded") return "excluded";
  return "active";
}

function viewToAttentionScope(view: FindingView): FindingQueryFilters["attention_scope"] {
  if (view === "below_threshold") return "below_threshold";
  if (view === "excluded") return "excluded_or_archived";
  return undefined;
}

/** Task scope comes from the route, never from optional project/list URL parameters. */
export function taskFindingQueryFilters(params: URLSearchParams, canvasId: string | undefined): FindingQueryFilters {
  return {
    canvas_id: canvasId,
    severity: readMultiSearchParam(params, "severity").join(",") || undefined,
    profile: readMultiSearchParam(params, "profile").join(",") || undefined,
    verify_status: readMultiSearchParam(params, "verify").join(",") || undefined,
    disposition: readMultiSearchParam(params, "disposition").join(",") || undefined,
  };
}

/** URL state is shared by list and aggregate; opening a detail never changes the query. */
export function findingQueryFilters(params: URLSearchParams, scope: "project" | "global", projectId?: string): FindingQueryFilters {
  const csv = (key: string) => readMultiSearchParam(params, key).join(",") || undefined;
  const view = readFindingView(params);
  const attentionScope = viewToAttentionScope(view);
  return {
    ...timeQuery(readDates(params.get("risk_date"))),
    project_id: scope === "project" ? projectId : csv("project"),
    severity: csv("severity"),
    profile: csv("profile"),
    verify_status: csv("verify"),
    disposition: csv("disposition"),
    canvas_id: scope === "project" ? csv("canvas") : undefined,
    q: params.get("q")?.trim() || undefined,
    ...(attentionScope ? { attention_scope: attentionScope } : undefined),
  };
}

export function updateFindingQuery(params: URLSearchParams, key: string, value: string | readonly string[] | null): URLSearchParams {
  const next = new URLSearchParams(params);
  if (typeof value !== "string" && value !== null) writeMultiSearchParam(next, key, value);
  else if (value) next.set(key, value);
  else next.delete(key);
  if (key === "view" || FINDING_FILTER_PARAMS.includes(key as typeof FINDING_FILTER_PARAMS[number])) next.delete("cursor");
  return next;
}

export function clearFindingQuery(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const key of [...FINDING_FILTER_PARAMS, "cursor"]) next.delete(key);
  return next;
}
