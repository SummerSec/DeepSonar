import type { TransactionSql } from 'postgres';
import { sql } from '../../db.js';
import { loadFeatureSource } from './store.js';
import {
  EXTRACTOR_VERSION, NORMALIZATION_VERSION, RELATION_RULE_VERSION, sourceInputDigest,
  type FindingFeatures, type FindingFeatureSource,
} from './model.js';
import { lexicalFeatures, loadLexicalSubject, type DeclarationRow } from './lexical-search.js';

export const CANDIDATE_RULE_VERSION = ['durable-candidates/v1', EXTRACTOR_VERSION, NORMALIZATION_VERSION, RELATION_RULE_VERSION].join('|');
export const CANDIDATE_BATCH_SIZE = 5;
export const CANDIDATE_PROJECT_SCAN_SIZE = 25;
const CANDIDATE_TEXT_LIMIT = 16_000;

export interface LoadedCandidateSource {
  source: FindingFeatureSource;
  declaration: DeclarationRow;
  features: FindingFeatures;
  input_digest: string;
  lexical_digest: string;
  title: string;
  text_truncated: boolean;
}

interface CandidateSourceBatchRow extends FindingFeatureSource {
  decl_title: string;
  decl_location: string | null;
  decl_summary: string | null;
  declaration_stamp: string;
  text_truncated: boolean;
}

/** Full internal input digest is private freshness metadata, never an API field. */
export async function loadCandidateSource(tx: TransactionSql, id: string, project?: string | null) {
  const source = await loadFeatureSource(tx as unknown as typeof sql, id);
  if (!source || (project && source.project_id !== project)) return null;
  const evidence = (source.artifact_evidence as { evidence?: unknown[] } | undefined)?.evidence;
  if (Array.isArray(evidence) && evidence.length >= 129) throw new Error('CANDIDATE_EVIDENCE_BUDGET_EXCEEDED');
  const declaration = await loadLexicalSubject(tx, id, project);
  if (!declaration) return null;
  const features = lexicalFeatures(declaration);
  return { source, input_digest: sourceInputDigest(source), lexical_digest: features.source_digest,
    title: declaration.title, text_truncated: declaration.text_truncated || features.lexical.truncated };
}

/**
 * 批量加载候选源与声明摘要，保持与 `loadCandidateSource` 逐位一致的
 * `sourceInputDigest`、`lexical_digest` 与证据预算门禁，消除逐条 2×N SQL 往返。
 */
export async function loadCandidateSourcesBatch(
  tx: TransactionSql,
  ids: readonly string[],
  project: string,
  reuseFeaturesById?: ReadonlyMap<string, { declaration: DeclarationRow; features: FindingFeatures }>,
): Promise<Map<string, LoadedCandidateSource>> {
  const uniqueIds = [...new Set(ids)];
  const loaded = new Map<string, LoadedCandidateSource>();
  if (uniqueIds.length === 0) return loaded;

  const rows = await tx<CandidateSourceBatchRow[]>`
    SELECT f.id, f.project_id, f.job_id, j.canvas_id, f.artifact_id, a.revision AS artifact_revision,
      f.title, f.location, f.summary, f.profile, f.category, f.source_digest,
      to_char(f.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
      f.evidence_refs_json,
      jsonb_build_object('artifact_status', a.status, 'artifact_updated_at', a.updated_at,
        'evidence', (SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.ordinal), '[]'::jsonb)
          FROM (SELECT id, ordinal, kind, polarity, uri, sha256, md5(statement) AS statement_digest, md5(payload_json::text) AS payload_digest
            FROM artifact_evidence WHERE artifact_id = a.id ORDER BY ordinal LIMIT 129) e)) AS artifact_evidence,
      left(f.title, ${CANDIDATE_TEXT_LIMIT}) AS decl_title,
      left(f.location, greatest(0, ${CANDIDATE_TEXT_LIMIT} - char_length(f.title))) AS decl_location,
      left(f.summary, greatest(0, ${CANDIDATE_TEXT_LIMIT} - char_length(f.title) - coalesce(char_length(f.location), 0))) AS decl_summary,
      encode(sha256(convert_to(jsonb_build_array(f.title, f.location, f.summary, f.profile, f.category)::text, 'UTF8')), 'hex') AS declaration_stamp,
      char_length(f.title) + coalesce(char_length(f.location), 0) + coalesce(char_length(f.summary), 0) > ${CANDIDATE_TEXT_LIMIT} AS text_truncated
    FROM findings f
    JOIN jobs j ON j.id = f.job_id AND j.project_id = f.project_id
    JOIN canvases c ON c.id = j.canvas_id AND c.project_id = f.project_id
    LEFT JOIN artifacts a ON a.id = f.artifact_id AND a.project_id = f.project_id AND a.job_id = f.job_id AND a.canvas_id = j.canvas_id
    WHERE (f.artifact_id IS NULL OR a.id IS NOT NULL)
      AND f.project_id = ${project}::uuid
      AND f.id = ANY(${uniqueIds}::uuid[])`;

  for (const row of rows) {
    // 精确保持与 loadFeatureSource 完全相同的 15 列结构，避免多余列改变 sourceInputDigest。
    const source: FindingFeatureSource = {
      id: row.id,
      project_id: row.project_id,
      job_id: row.job_id,
      canvas_id: row.canvas_id,
      artifact_id: row.artifact_id,
      artifact_revision: row.artifact_revision,
      title: row.title,
      location: row.location,
      summary: row.summary,
      profile: row.profile,
      category: row.category,
      source_digest: row.source_digest,
      updated_at: row.updated_at,
      evidence_refs_json: row.evidence_refs_json,
      artifact_evidence: row.artifact_evidence,
    };
    const evidence = (source.artifact_evidence as { evidence?: unknown[] } | undefined)?.evidence;
    if (Array.isArray(evidence) && evidence.length >= 129) {
      throw new Error('CANDIDATE_EVIDENCE_BUDGET_EXCEEDED');
    }
    const declaration: DeclarationRow = {
      id: row.id,
      project_id: row.project_id,
      job_id: row.job_id,
      canvas_id: row.canvas_id,
      title: row.decl_title,
      location: row.decl_location,
      summary: row.decl_summary,
      profile: row.profile,
      category: row.category,
      updated_at: row.updated_at,
      declaration_stamp: row.declaration_stamp,
      text_truncated: Boolean(row.text_truncated),
    };
    const reused = reuseFeaturesById?.get(row.id);
    const canReuseFeatures = Boolean(
      reused
      && reused.declaration.declaration_stamp === declaration.declaration_stamp
      && reused.declaration.updated_at === declaration.updated_at
      && reused.declaration.job_id === declaration.job_id
      && reused.declaration.canvas_id === declaration.canvas_id
      && reused.declaration.project_id === declaration.project_id,
    );
    const features = canReuseFeatures ? reused!.features : lexicalFeatures(declaration);
    loaded.set(row.id, {
      source,
      declaration,
      features,
      input_digest: sourceInputDigest(source),
      lexical_digest: features.source_digest,
      title: declaration.title,
      text_truncated: declaration.text_truncated || features.lexical.truncated,
    });
  }

  return loaded;
}
