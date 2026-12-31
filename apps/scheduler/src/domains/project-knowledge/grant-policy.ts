import type { KnowledgeDb } from "./types.js";
import { publicKnowledgeVersion, readableVersionSources } from "./version-visibility.js";

/** 跨项目只共享已批准的精确 Skill 版本，接收方不继承授权人的来源权限或治理清单。 */
export function grantableSkillVersion(db: KnowledgeDb) {
  return db`i.kind='skill' AND v.revoked_at IS NULL AND ${publicKnowledgeVersion(db)} AND ${readableVersionSources(db, "")}
    AND (i.active_version_id=v.id OR EXISTS (
      SELECT 1 FROM project_knowledge_proposals p WHERE p.project_id=v.project_id
        AND p.candidate_version_id=v.id AND p.state='active'
    ))`;
}

export async function approvedKnowledgeVersion(db: KnowledgeDb, ownerProjectId: string, versionId: string): Promise<boolean> {
  const [row] = await db`SELECT v.id FROM project_knowledge_versions v
    JOIN project_knowledge_items i ON i.project_id=v.project_id AND i.id=v.item_id
    WHERE v.id=${versionId} AND v.project_id=${ownerProjectId} AND ${grantableSkillVersion(db)}`;
  return Boolean(row);
}
