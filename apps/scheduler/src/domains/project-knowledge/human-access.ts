import type { Actor } from "../../auth.js";
import type { KnowledgeDb, KnowledgeRow } from "./types.js";

// Aggregate by UTC day, without recording the reader, query text or version content.
// Count returned hits, never the extra row fetched for pagination.
async function increment(db: KnowledgeDb, versions: string[], action: "search_hit" | "read") {
  if (!versions.length) return;
  await db`INSERT INTO project_knowledge_human_access AS h
      (project_id,item_id,version_id,access_day,search_hits,reads)
    SELECT v.project_id,v.item_id,v.id,(now() AT TIME ZONE 'UTC')::date,
      ${action === "search_hit" ? 1 : 0},${action === "read" ? 1 : 0}
    FROM project_knowledge_versions v
    WHERE v.id = ANY(${versions}::uuid[])
    ORDER BY v.id
    ON CONFLICT (project_id,item_id,version_id,access_day)
    DO UPDATE SET search_hits = h.search_hits + excluded.search_hits, reads = h.reads + excluded.reads`;
}

export async function recordHumanSearch(
  db: KnowledgeDb, actor: Actor, query: string | undefined, items: readonly KnowledgeRow[],
) {
  if (actor.type !== "user" || !actor.id || !query?.trim()) return;
  const versions = items.flatMap(item => {
    const id = item.pinned_version_id ?? item.active_version_id;
    return typeof id === "string" ? [id] : [];
  });
  if (!versions.length) return;
  try {
    await db.begin(async tx => {
      await tx`SET LOCAL statement_timeout = '500ms'`;
      // SAFETY: increment only runs SQL on this transaction, never starts a nested transaction.
      await increment(tx as unknown as KnowledgeDb, versions, "search_hit");
    });
  } catch {
    // Reporting failure must not change a previously authorized page or its cursor.
    return { human_access_unavailable: true };
  }
}

export async function humanVersionAccess(
  db: KnowledgeDb, actor: Actor, projectId: string, itemId: string, versionId: string,
) {
  try {
    return await db.begin(async tx => {
      await tx`SET LOCAL statement_timeout = '500ms'`;
      if (actor.type === "user" && actor.id) {
        // SAFETY: increment only runs SQL on this transaction.
        await increment(tx as unknown as KnowledgeDb, [versionId], "read");
      }
      const [counts] = await tx<Array<{ search_hits: number; reads: number }>>`
        SELECT coalesce(sum(search_hits),0)::float8 AS search_hits, coalesce(sum(reads),0)::float8 AS reads
        FROM project_knowledge_human_access
        WHERE project_id=${projectId} AND item_id=${itemId} AND version_id=${versionId}`;
      return counts ?? null;
    });
  } catch {
    return null;
  }
}
