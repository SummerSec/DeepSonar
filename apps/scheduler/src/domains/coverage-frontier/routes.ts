/**
 * #1579 Canvas 覆盖前沿管理端只读查询路由（支持服务端分页与状态/暴露面类型筛选）。
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CoverageItemStatus, CoverageSurfaceKind } from "@deepsonar/shared-types";
import { sql } from "../../db.js";
import { listCoverageFrontier } from "./store.js";

const CoverageQuerySchema = z
  .object({
    status: CoverageItemStatus.optional(),
    surface_kind: CoverageSurfaceKind.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).max(10_000).optional(),
  })
  .strict();

export function registerCanvasCoverageRoutes(app: FastifyInstance): void {
  app.get("/canvases/:id/coverage", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = CoverageQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "覆盖前沿查询参数无效",
        error_code: "INVALID_QUERY",
      });
    }
    const [canvas] = await sql<Array<{ id: string }>>`SELECT id FROM canvases WHERE id = ${id}`;
    if (!canvas) {
      return reply.code(404).send({ error: "canvas not found", error_code: "CANVAS_NOT_FOUND" });
    }
    const result = await listCoverageFrontier(sql, {
      canvasId: id,
      status: parsed.data.status,
      surfaceKind: parsed.data.surface_kind,
      limit: parsed.data.limit,
      offset: parsed.data.offset,
    });
    return {
      canvas_id: id,
      ...result,
    };
  });
}
