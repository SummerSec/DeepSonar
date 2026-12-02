import type { sql } from "../../db.js";
import { classifyProjectEnvironment } from "../../target-environment-merge.js";

export type ProjectEnvironmentOutcome =
  | { state: "configured"; value: { software?: string; version?: string } }
  | { state: "absent" }
  | { state: "unavailable" };

type Reader = (db: typeof sql, projectId: string) => Promise<ProjectEnvironmentOutcome>;

/**
 * #1320：读取项目默认目标环境。
 * 读取失败与"未配置"必须分开：读失败返回 unavailable，由调用方明确拒绝，
 * 不能静默按未声明创建任务。
 */
async function readProjectEnvironmentDefault(db: typeof sql, projectId: string): Promise<ProjectEnvironmentOutcome> {
  try {
    const [row] = await db<{ env: unknown }[]>`
      SELECT config_json #> '{target_environment}' AS env
      FROM projects WHERE id = ${projectId}`;
    if (!row) return { state: "unavailable" };
    return classifyProjectEnvironment(row.env);
  } catch {
    return { state: "unavailable" };
  }
}

let reader: Reader = readProjectEnvironmentDefault;

/** 测试用：只替换默认环境读取这一处，其余路由与检查保持真实。 */
export function setProjectEnvironmentReaderForTests(next: Reader | null): void {
  reader = next ?? readProjectEnvironmentDefault;
}

export function readProjectEnvironment(db: typeof sql, projectId: string): Promise<ProjectEnvironmentOutcome> {
  return reader(db, projectId);
}
