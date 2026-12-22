/**
 * Typed client for project-goal-driven automatic task dispatching APIs.
 * Uses shared `authFetch` so 401 session expiry redirects cleanly to login.
 */

import type {
  CreateProjectGoalRoundBody,
  PatchProjectGoalStateBody,
  ProjectGoalAutopilotResponse,
  PutProjectGoalBody,
} from "@deepsonar/shared-types";
import { authFetch } from "../../auth-session";
import { ApiRequestError } from "../../login-error";

async function requestGoalApi<T>(
  path: string,
  options: {
    method?: "GET" | "PUT" | "POST" | "PATCH";
    body?: unknown;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const hasBody = options.body !== undefined;
  const response = await authFetch(path, {
    method,
    ...(hasBody ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) } : {}),
    signal: options.signal,
  });

  if (!response.ok) {
    let payload: Record<string, unknown> = {};
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const message = typeof payload.error === "string" && payload.error.trim()
      ? payload.error
      : `请求失败（HTTP ${response.status}）`;
    throw new ApiRequestError({
      method,
      path,
      status: response.status,
      errorCode: typeof payload.error_code === "string" ? payload.error_code : null,
      serverMessage: message,
    });
  }
  return (await response.json()) as T;
}

export const goalAutopilotApi = {
  get(projectId: string, signal?: AbortSignal): Promise<ProjectGoalAutopilotResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot`, { signal });
  },

  saveGoal(projectId: string, body: PutProjectGoalBody): Promise<ProjectGoalAutopilotResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/goal`, {
      method: "PUT",
      body,
    });
  },

  startRound(projectId: string, body: CreateProjectGoalRoundBody): Promise<ProjectGoalAutopilotResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/rounds`, {
      method: "POST",
      body,
    });
  },

  updateState(
    projectId: string,
    action: PatchProjectGoalStateBody["action"],
  ): Promise<ProjectGoalAutopilotResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/state`, {
      method: "PATCH",
      body: { action },
    });
  },
};
