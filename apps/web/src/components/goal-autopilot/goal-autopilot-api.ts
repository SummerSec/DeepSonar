/**
 * Typed client for project-goal-driven automatic task dispatching APIs.
 * Uses shared `authFetch` so 401 session expiry redirects cleanly to login.
 */

import type {
  CreateProjectGoalMessageBody,
  CreateProjectGoalRoundBody,
  PatchProjectGoalStateBody,
  ProjectGoalAutopilotResponse,
  ProjectGoalWriteResponse,
  PutProjectGoalBody,
} from "@deepsonar/shared-types";
import { authFetch } from "../../auth-session";
import { ApiRequestError } from "../../login-error";
import { extractJsonErrorDetail, parseValidatedJson, readOptionalJsonRecord } from "../../api-response-guard";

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
    const { errorCode, message } = extractJsonErrorDetail(await readOptionalJsonRecord(response));
    throw new ApiRequestError({
      method,
      path,
      status: response.status,
      errorCode,
      serverMessage: message ?? `请求失败（HTTP ${response.status}）`,
    });
  }
  return parseValidatedJson<T>(response, path);
}

export const goalAutopilotApi = {
  get(projectId: string, signal?: AbortSignal): Promise<ProjectGoalAutopilotResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot`, { signal });
  },

  saveGoal(projectId: string, body: PutProjectGoalBody): Promise<ProjectGoalWriteResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/goal`, {
      method: "PUT",
      body,
    });
  },

  startRound(projectId: string, body: CreateProjectGoalRoundBody): Promise<ProjectGoalWriteResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/rounds`, {
      method: "POST",
      body,
    });
  },

  updateState(
    projectId: string,
    action: PatchProjectGoalStateBody["action"],
  ): Promise<ProjectGoalWriteResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/state`, {
      method: "PATCH",
      body: { action },
    });
  },

  sendMessage(
    projectId: string,
    body: CreateProjectGoalMessageBody,
  ): Promise<ProjectGoalWriteResponse> {
    return requestGoalApi(`/projects/${encodeURIComponent(projectId)}/goal-autopilot/messages`, {
      method: "POST",
      body,
    });
  },
};
