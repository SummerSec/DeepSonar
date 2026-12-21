/**
 * 运维 CLI：对单个项目执行显式重聚类（默认 --dry-run，需显式传 --apply 才落库）（#1725）。
 * 只写 finding_research* 表，绝不修改 findings 表或触发模型调用。
 */
import { pathToFileURL } from "node:url";
import { isUuid } from "../../project-scope.js";

export interface ReclusterCliInput {
  projectId: string;
  databaseUrl: string;
  dryRun: boolean;
  includeSingletons: boolean;
}

export class ReclusterCliInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ReclusterCliInputError";
    this.code = code;
  }
}

export function parseReclusterCliArgs(
  args: readonly string[],
  envDatabaseUrl?: string,
): ReclusterCliInput {
  let projectId = "";
  let databaseUrl = (envDatabaseUrl ?? "").trim();
  let sawDryRun = false;
  let sawApply = false;
  let includeSingletons = false;

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--") continue;
    if (token === "--project-id") {
      projectId = String(args[++index] ?? "").trim();
      continue;
    }
    if (token === "--database-url") {
      databaseUrl = String(args[++index] ?? "").trim();
      continue;
    }
    if (token === "--dry-run") {
      sawDryRun = true;
      continue;
    }
    if (token === "--apply") {
      sawApply = true;
      continue;
    }
    if (token === "--include-singletons") {
      includeSingletons = true;
      continue;
    }
    throw new ReclusterCliInputError("RECLUSTER_UNKNOWN_ARG", `unknown argument: ${token}`);
  }

  if (sawDryRun && sawApply) {
    throw new ReclusterCliInputError("RECLUSTER_MODE_CONFLICT", "--dry-run and --apply cannot both be specified");
  }
  if (!isUuid(projectId)) {
    throw new ReclusterCliInputError("RECLUSTER_INVALID_PROJECT_ID", "--project-id must be a valid UUID");
  }
  if (!databaseUrl) {
    throw new ReclusterCliInputError("RECLUSTER_DATABASE_URL_REQUIRED", "DATABASE_URL or --database-url is required");
  }

  return {
    projectId,
    databaseUrl,
    dryRun: !sawApply,
    includeSingletons,
  };
}

export async function runFindingResearchReclusterCli(args: readonly string[]) {
  const input = parseReclusterCliArgs(args, process.env.DATABASE_URL);
  process.env.DATABASE_URL = input.databaseUrl;
  const [{ sql }, { reclusterProjectFindings }] = await Promise.all([
    import("../../db.js"),
    import("./recluster.js"),
  ]);
  try {
    const [project] = await sql`SELECT id FROM projects WHERE id = ${input.projectId}::uuid`;
    if (!project) {
      throw new ReclusterCliInputError("RECLUSTER_PROJECT_NOT_FOUND", `project ${input.projectId} not found`);
    }
    return await reclusterProjectFindings(sql, {
      projectId: input.projectId,
      dryRun: input.dryRun,
      includeSingletons: input.includeSingletons,
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runFindingResearchReclusterCli(process.argv.slice(2))
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((error: unknown) => {
      const code = error instanceof ReclusterCliInputError ? error.code : "RECLUSTER_FAILED";
      console.error(code);
      process.exitCode = 1;
    });
}
