/**
 * #1957 镜像工具使用观测与人工需求审议管理端路由。
 * 权限边界：
 * - 观测与需求查询：images:read（项目级 token 强制隔离自身项目）
 * - 维护者提报与认同：images:manage（拒绝项目级 token 修改平台目录）
 * - 维护者人工审议：images:approve（拒绝项目级 token 审议平台目录）
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  CreateHumanToolRequestBody,
  ReviewToolRequestBody,
  RuntimeToolKindSchema,
  RuntimeToolObservationStatusSchema,
  RuntimeToolRequestStatusSchema,
  SupportToolRequestBody,
} from "@deepsonar/shared-types";
import { z } from "zod";
import { sql } from "../../db.js";
import { isProjectScopedActor, PROJECT_SCOPE_FORBIDDEN } from "../../project-scope.js";
import {
  queryRuntimeImageToolsObservability,
  ToolGovernanceHttpError,
} from "./tool-observability.js";
import {
  createHumanRuntimeImageToolRequest,
  listRuntimeImageToolRequests,
  reviewRuntimeImageToolRequest,
  supportRuntimeImageToolRequest,
} from "./tool-requests.js";

const ObservabilityQuerySchema = z.object({
  project_id: z.string().uuid().optional(),
  image_key: z.string().trim().min(1).max(63).optional(),
  version_id: z.string().uuid().optional(),
  status: RuntimeToolObservationStatusSchema.optional(),
  search: z.string().trim().max(128).optional(),
  include_historical: z.enum(["true", "false"]).optional(),
});

const ToolRequestsQuerySchema = z.object({
  project_id: z.string().uuid().optional(),
  target_image_key: z.string().trim().min(1).max(63).optional(),
  status: RuntimeToolRequestStatusSchema.optional(),
  tool_kind: RuntimeToolKindSchema.optional(),
  search: z.string().trim().max(128).optional(),
  sort: z.enum(["jobs", "projects", "newest"]).optional(),
});

function denyProjectScopedGovernance(
  req: { actor?: { projectId?: string | null } },
  reply: FastifyReply,
  message: string,
): unknown | null {
  if (!isProjectScopedActor(req.actor?.projectId)) return null;
  return reply.code(403).send({ error: message, error_code: PROJECT_SCOPE_FORBIDDEN });
}

function handleGovernanceError(reply: FastifyReply, error: unknown) {
  if (error instanceof ToolGovernanceHttpError) {
    return reply.code(error.statusCode).send({ error: error.message, error_code: error.errorCode });
  }
  if (error instanceof z.ZodError) {
    const first = error.issues[0];
    return reply.code(400).send({
      error: first ? `${first.path.join(".") || "input"}: ${first.message}` : "请求参数不合法",
      error_code: "INVALID_REQUEST",
    });
  }
  const pgCode = (error as { code?: string })?.code;
  if (pgCode === "23505") {
    return reply.code(409).send({ error: "存在冲突的工具需求记录，请刷新后重试。", error_code: "TOOL_REQUEST_CONFLICT" });
  }
  throw error;
}

export function registerRuntimeImageToolGovernanceRoutes(app: FastifyInstance): void {
  app.get("/runtime-images/tools/observability", async (req, reply) => {
    try {
      const q = ObservabilityQuerySchema.parse(req.query ?? {});
      return await queryRuntimeImageToolsObservability(sql, req.actor ?? {}, {
        projectId: q.project_id ?? null,
        imageKey: q.image_key ?? null,
        versionId: q.version_id ?? null,
        status: q.status ?? null,
        search: q.search ?? null,
        includeHistorical: q.include_historical === "true",
      });
    } catch (error) {
      return handleGovernanceError(reply, error);
    }
  });

  app.get("/runtime-images/tool-requests", async (req, reply) => {
    try {
      const q = ToolRequestsQuerySchema.parse(req.query ?? {});
      return await listRuntimeImageToolRequests(sql, req.actor ?? {}, {
        projectId: q.project_id ?? null,
        targetImageKey: q.target_image_key ?? null,
        status: q.status ?? null,
        toolKind: q.tool_kind ?? null,
        search: q.search ?? null,
        sort: q.sort ?? "jobs",
      });
    } catch (error) {
      return handleGovernanceError(reply, error);
    }
  });

  app.post("/runtime-images/tool-requests", async (req, reply) => {
    const denied = denyProjectScopedGovernance(req, reply, "项目级 Token 不得提交平台镜像工具需求");
    if (denied) return denied;
    try {
      const body = CreateHumanToolRequestBody.parse(req.body ?? {});
      return await createHumanRuntimeImageToolRequest(sql, req, body);
    } catch (error) {
      return handleGovernanceError(reply, error);
    }
  });

  app.post("/runtime-images/tool-requests/:id([0-9a-fA-F-]{36})/support", async (req, reply) => {
    const denied = denyProjectScopedGovernance(req, reply, "项目级 Token 不得认同平台镜像工具需求");
    if (denied) return denied;
    try {
      const { id } = req.params as { id: string };
      const body = SupportToolRequestBody.parse(req.body ?? {});
      return await supportRuntimeImageToolRequest(sql, req, id, body);
    } catch (error) {
      return handleGovernanceError(reply, error);
    }
  });

  app.post("/runtime-images/tool-requests/:id([0-9a-fA-F-]{36})/review", async (req, reply) => {
    const denied = denyProjectScopedGovernance(req, reply, "项目级 Token 不得审议平台镜像工具需求");
    if (denied) return denied;
    try {
      const { id } = req.params as { id: string };
      const body = ReviewToolRequestBody.parse(req.body ?? {});
      return await reviewRuntimeImageToolRequest(sql, req, id, body);
    } catch (error) {
      return handleGovernanceError(reply, error);
    }
  });
}
