import type { ISql } from "postgres";

export const SOURCE_SQL_MODULE_URL = import.meta.url;

/** 强关系只读取 Finding 本身，不以 Artifact 归属筛选来源。 */
export function findingEnvelopeFrom(db: ISql) {
  return db`FROM findings f
    JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
    JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id`;
}

/** 特征与词法候选还读取 Artifact 元数据，计数和加载必须使用同一来源链。 */
export function featureSourceFrom(db: ISql) {
  return db`${findingEnvelopeFrom(db)}
    LEFT JOIN artifacts a ON a.id = f.artifact_id AND a.project_id = f.project_id
      AND a.job_id = f.job_id AND a.canvas_id = j.canvas_id
    WHERE (f.artifact_id IS NULL OR a.id IS NOT NULL)`;
}
