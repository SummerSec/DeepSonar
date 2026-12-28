/**
 * ADR-0034: HTTP routes for project-goal-driven automatic task dispatching.
 */

import type { FastifyInstance } from "fastify";
import {
  CreateProjectGoalMessageBodySchema,
  CreateProjectGoalRoundBodySchema,
  PatchProjectGoalStateBodySchema,
  PutProjectGoalBodySchema,
  type ProjectGoalWriteReceipt,
} from "@deepsonar/shared-types";
import { audit } from "../../audit.js";
import { actorHasScope, type Actor } from "../../auth.js";
import { sql } from "../../db.js";
import { isUuid } from "../../project-scope.js";
import {
  createProjectGoalMessage,
  GoalAutopilotConflictError,
  readProjectGoalAutopilotView,
  startNextGoalRound,
  updateProjectGoalState,
  upsertProjectGoal,
} from "./store.js";

function actorIdentity(req: { actor?: { id?: string | null; name?: string | null } }): string {
  return req.actor?.name ?? req.actor?.id ?? "operator";
}

function canReadGoalView(req: { actor?: Actor }): boolean {
  return Boolean(req.actor && actorHasScope(req.actor, "tasks:read"));
}

function canReadFindings(req: { actor?: Actor }): boolean {
  return Boolean(req.actor && actorHasScope(req.actor, "findings:read"));
}

function writeReceipt(
  projectId: string,
  round: {
    id: string;
    round_number: number;
    revision: number;
    status: ProjectGoalWriteReceipt["status"];
    autopilot_enabled: boolean;
  },
  extra?: Pick<ProjectGoalWriteReceipt, "action" | "message_id" | "created" | "woke">,
): ProjectGoalWriteReceipt {
  return {
    view_omitted: true,
    project_id: projectId,
    goal_round_id: round.id,
    round_number: round.round_number,
    revision: round.revision,
    status: round.status,
    autopilot_enabled: round.autopilot_enabled,
    ...extra,
  };
}

export function registerProjectGoalAutopilotRoutes(app: FastifyInstance): void {
  app.get("/projects/:id/goal-autopilot", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const view = await readProjectGoalAutopilotView(sql, id, { includeFindings: canReadFindings(req) });
    if (!view) return reply.code(404).send({ error: "project not found" });
    return view;
  });

  app.put("/projects/:id/goal-autopilot/goal", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const body = PutProjectGoalBodySchema.parse(req.body);
    try {
      const { round, created } = await upsertProjectGoal(sql, id, body, actorIdentity(req));
      await audit(req, {
        action: created ? "project_goal.create" : "project_goal.update",
        resourceType: "project_goal_round",
        resourceId: round.id,
        projectId: id,
        after: {
          round_number: round.round_number,
          revision: round.revision,
          max_dispatch_per_wake: round.max_dispatch_per_wake,
          status: round.status,
          autopilot_enabled: round.autopilot_enabled,
        },
      });
      if (!canReadGoalView(req)) {
        return reply.code(created ? 201 : 200).send(writeReceipt(id, round, { created }));
      }
      const view = await readProjectGoalAutopilotView(sql, id, { includeFindings: canReadFindings(req) });
      return reply.code(created ? 201 : 200).send(view);
    } catch (error) {
      if (error instanceof GoalAutopilotConflictError) {
        return reply.code(error.statusCode).send({ error: error.message, error_code: error.errorCode });
      }
      throw error;
    }
  });

  app.post("/projects/:id/goal-autopilot/rounds", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const body = CreateProjectGoalRoundBodySchema.parse(req.body);
    try {
      const round = await startNextGoalRound(sql, id, body, actorIdentity(req));
      await audit(req, {
        action: "project_goal.new_round",
        resourceType: "project_goal_round",
        resourceId: round.id,
        projectId: id,
        after: {
          round_number: round.round_number,
          revision: round.revision,
          max_dispatch_per_wake: round.max_dispatch_per_wake,
          status: round.status,
          autopilot_enabled: round.autopilot_enabled,
        },
      });
      if (!canReadGoalView(req)) {
        return reply.code(201).send(writeReceipt(id, round, { created: true }));
      }
      const view = await readProjectGoalAutopilotView(sql, id, { includeFindings: canReadFindings(req) });
      return reply.code(201).send(view);
    } catch (error) {
      if (error instanceof GoalAutopilotConflictError) {
        return reply.code(error.statusCode).send({ error: error.message, error_code: error.errorCode });
      }
      throw error;
    }
  });

  app.patch("/projects/:id/goal-autopilot/state", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const body = PatchProjectGoalStateBodySchema.parse(req.body);
    try {
      const round = await updateProjectGoalState(sql, id, body.action, actorIdentity(req));
      await audit(req, {
        action: `project_goal.${body.action}`,
        resourceType: "project_goal_round",
        resourceId: round.id,
        projectId: id,
        after: {
          action: body.action,
          round_number: round.round_number,
          status: round.status,
          autopilot_enabled: round.autopilot_enabled,
        },
      });
      if (!canReadGoalView(req)) {
        return reply.code(200).send(writeReceipt(id, round, { action: body.action }));
      }
      const view = await readProjectGoalAutopilotView(sql, id, { includeFindings: canReadFindings(req) });
      return reply.code(200).send(view);
    } catch (error) {
      if (error instanceof GoalAutopilotConflictError) {
        return reply.code(error.statusCode).send({ error: error.message, error_code: error.errorCode });
      }
      throw error;
    }
  });

  app.post("/projects/:id/goal-autopilot/messages", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) {
      return reply.code(400).send({ error: "invalid project_id", error_code: "INVALID_ID" });
    }
    const body = CreateProjectGoalMessageBodySchema.parse(req.body);
    try {
      const { message, round, created, woke } = await createProjectGoalMessage(
        sql,
        id,
        body,
        actorIdentity(req),
      );
      if (created) {
        await audit(req, {
          action: "project_goal.reply",
          resourceType: "project_goal_message",
          resourceId: message.id,
          projectId: id,
          after: {
            goal_round_id: round.id,
            round_number: round.round_number,
            goal_revision: round.revision,
            woke,
          },
        });
      }
      if (!canReadGoalView(req)) {
        return reply.code(created ? 201 : 200).send(writeReceipt(id, round, {
          message_id: message.id,
          created,
          woke,
        }));
      }
      const view = await readProjectGoalAutopilotView(sql, id, { includeFindings: canReadFindings(req) });
      return reply.code(created ? 201 : 200).send(view);
    } catch (error) {
      if (error instanceof GoalAutopilotConflictError) {
        return reply.code(error.statusCode).send({ error: error.message, error_code: error.errorCode });
      }
      throw error;
    }
  });
}
