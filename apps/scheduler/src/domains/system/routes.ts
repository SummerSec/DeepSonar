import { audit } from "../../audit.js";
import { actorHasScope, type Actor } from "../../auth.js";
import { PROJECT_SCOPE_FORBIDDEN } from "../../project-scope.js";
import type { FastifyInstance } from "fastify";
import { renderMetrics } from "../../metrics.js";
import { observeQuantileBucketSeconds, observeThresholdCounts } from "../../metrics.js";
import { buildOpenApiDocument, buildSchemaSummary, loadApiMarkdown } from "../../openapi.js";
import { resolveGitRevision, resolveProductVersion } from "../../product-version.js";
import {
  openSandboxAllowsDispatch,
  refreshOpenSandboxServerStatus,
  sanitizeOpenSandboxHealthError,
  type OpenSandboxServerStatus,
} from "../../opensandbox-health.js";
import { openSandboxCreateCircuitStatus } from "../../opensandbox-create-circuit.js";
import { openSandboxUploadCircuitAllowsDispatch, openSandboxUploadCircuitStatus } from "../../opensandbox-upload-circuit.js";
import { runtimeImageWarmupStatus } from "../../runtime-image-warmup.js";
import { globalRules } from "../../core.js";
import { sql } from "../../db.js";
import { dispatcherRuntimeStatus } from "../../startup-status.js";

async function defaultOfficialImageWarnings(): Promise<string[]> {
  try {
    const { listOfficialDefaultImageTrustWarnings, officialDefaultImageRevokedWarning } = await import("../../runtime-images.js");
    const rows = await listOfficialDefaultImageTrustWarnings();
    return [...new Set(rows.map((row) => officialDefaultImageRevokedWarning(String(row.image_key))))];
  } catch {
    return [];
  }
}

/** 运行时端点摘要：api.md 不可用时（例如容器未挂载 skills/）的 Markdown 回退。 */
function runtimeSchemaMarkdown(): string {
  const summary = buildSchemaSummary() as {
    title: string;
    endpoints: { method: string; path: string; summary: string; scope: string }[];
  };
  return [
    `# ${summary.title}`,
    "",
    "（未找到 skills/.../api.md，以下为运行时生成的端点摘要，与 `GET /openapi.json` 同源）",
    "",
    ...summary.endpoints.map((endpoint) => `- \`${endpoint.method} ${endpoint.path}\` — ${endpoint.summary} _(scope: ${endpoint.scope})_`),
    "",
  ].join("\n");
}

export function registerSystemRoutes(
  app: FastifyInstance,
  dependencies: {
    runtimeImageStatus?: typeof runtimeImageWarmupStatus;
    dispatcherStatus?: typeof dispatcherRuntimeStatus;
    concurrencyLimits?: () => Promise<Pick<Awaited<ReturnType<typeof globalRules>>, "maxGlobalJobs" | "maxJobsPerProject" | "maxConcurrentProvisioning"> | null>;
    officialImageWarnings?: () => Promise<string[]> | string[];
    openSandboxStatus?: () => Promise<OpenSandboxServerStatus> | OpenSandboxServerStatus;
  } = {},
): void {
  app.get("/metrics", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!req.actor) return reply.code(401).send({ error: "需要登录" });
    // 指标汇总全平台数据，项目内的 admin 也不能读取。
    const projectScoped = req.actor.projectId !== null;
    if (projectScoped || !actorHasScope(req.actor, "admin")) {
      await audit(req, {
        action: "auth.denied", resourceType: "route", resourceId: `${req.method} /metrics`,
        projectId: req.actor.projectId, result: "denied",
        errorCode: projectScoped ? PROJECT_SCOPE_FORBIDDEN : "insufficient_scope",
      });
      return reply.code(403).send(projectScoped
        ? { error: "项目级 Token 不能读取平台指标", error_code: PROJECT_SCOPE_FORBIDDEN }
        : { error: "scope 不足：需要 admin" });
    }
    return reply.type("text/plain; version=0.0.4").send(await renderMetrics());
  });

  app.get("/openapi.json", async (_req, reply) =>
    reply.type("application/json; charset=utf-8").send(buildOpenApiDocument()));

  app.get("/schema", async (req, reply) => {
    const format = String((req.query as { format?: string }).format ?? "openapi").toLowerCase();
    if (format === "summary") {
      return reply.type("application/json; charset=utf-8").send(buildSchemaSummary());
    }
    if (format === "markdown" || format === "md") {
      const md = loadApiMarkdown();
      if (md) return reply.type("text/markdown; charset=utf-8").send(md);
      return reply.type("text/markdown; charset=utf-8").send(runtimeSchemaMarkdown());
    }
    return reply.type("application/json; charset=utf-8").send(buildOpenApiDocument());
  });

  app.get("/schema.md", async (_req, reply) => {
    const md = loadApiMarkdown();
    if (md) return reply.type("text/markdown; charset=utf-8").send(md);
    // 不再 404 占位：回退到运行时端点清单，避免第三份契约静默分叉（#492）。
    return reply.type("text/markdown; charset=utf-8").send(runtimeSchemaMarkdown());
  });

  // Liveness stays HTTP 200 while startup images are preparing or retrying.
  app.get("/health", async () => health());
  app.get("/health/startup", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!req.actor) return reply.code(401).send({ error: "需要登录" });
    return health(req.actor);
  });

  async function health(actor?: Actor) {
    const runtimeImages = (dependencies.runtimeImageStatus ?? runtimeImageWarmupStatus)();
    const { progress, ...summary } = runtimeImages;
    const canReadImages = actor && !actor.projectId && actorHasScope(actor, "images:read");
    const dispatcher = (dependencies.dispatcherStatus ?? dispatcherRuntimeStatus)();
    const officialTrustWarnings = await Promise.resolve(
      (dependencies.officialImageWarnings ?? defaultOfficialImageWarnings)(),
    );
    if (officialTrustWarnings.length > 0) {
      console.warn(`[health] ${officialTrustWarnings.join("; ")}`);
    }
    const openSandbox = await Promise.resolve(
      (dependencies.openSandboxStatus ?? refreshOpenSandboxServerStatus)(),
    );
    const loadLimits = dependencies.concurrencyLimits ?? (async () => {
      const rules = await globalRules(sql);
      return {
        maxGlobalJobs: rules.maxGlobalJobs,
        maxJobsPerProject: rules.maxJobsPerProject,
        maxConcurrentProvisioning: rules.maxConcurrentProvisioning,
      };
    });
    const concurrencyLimits = await loadLimits().catch(() => null);
    // 只读状态，健康请求不能替调度器触发半开探测或占用试派名额。
    const createCircuit = openSandboxCreateCircuitStatus();
    const sandboxReady = openSandbox.level === "skipped" || (openSandboxAllowsDispatch(openSandbox)
      && createCircuit.state !== "open" && openSandboxUploadCircuitAllowsDispatch());
    return {
      ok: true,
      ready: runtimeImages.ready && dispatcher.enabled && sandboxReady,
      version: resolveProductVersion(),
      git_revision: resolveGitRevision(),
      runtime_images: {
        ...summary,
        ...(progress && {
          error: canReadImages ? summary.error : null,
          ...(actor && { progress: canReadImages ? progress
            : { ...progress, image: null, version: null, failure: null } }),
        }),
        official_trust_warnings: !runtimeImages.ready && !canReadImages ? [] : officialTrustWarnings,
      },
      dispatcher,
      concurrency_limits: concurrencyLimits,
      // #1260：网关 /_allowance 咨询耗时的服务端视图。桶上界近似，不是精确 P95：
      // 10–30 秒桶内所有样本都读成 30 秒，判断 15 秒界线要看 allowance_over_15s / allowance_samples。
      // 样本是进程启动以来累计；与「客户端 15s 期限是否命中」不是同一件事。
      gateway: (() => {
        const name = "deepsonar_gateway_allowance_duration_seconds";
        const quantile = observeQuantileBucketSeconds(name);
        const counts = observeThresholdCounts(name, 15);
        return {
          allowance_p95_bucket_ms:
            quantile === null || quantile.overflow ? null : Math.round(quantile.bucketSeconds * 1000),
          // 目标分位落进 +Inf 桶：不用 300 秒冒充，改为显式溢出标记。
          allowance_p95_overflow: quantile !== null && quantile.overflow,
          allowance_samples: counts.total,
          allowance_over_15s: counts.total === 0 ? null : counts.above,
        };
      })(),
      opensandbox: {
        level: openSandbox.level,
        domain: openSandbox.domain ? "<redacted>" : "",
        ready: sandboxReady,
        error: openSandbox.error === null ? null : sanitizeOpenSandboxHealthError(openSandbox.error),
        checkedAt: openSandbox.checkedAt,
        upload_circuit: openSandboxUploadCircuitStatus(),
        // #1119 方案 A 的可观测面：create 熔断状态（state/episode/openedAt/lastTripReason/recentFailures）
        create_circuit: createCircuit,
      },
      ts: Date.now(),
    };
  }
}
