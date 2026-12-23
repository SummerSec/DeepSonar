import type { TransactionSql } from 'postgres';
import { sql } from '../../db.js';
import { maintenanceIdentityMatches } from '../../platform-maintenance.js';
import {
  LEXICAL_RESULT_LIMIT, LEXICAL_SCAN_LIMIT, lexicalFeatures, lexicalWindowQuery,
  type DeclarationRow,
} from './lexical-search.js';
import type { FindingFeatures } from './model.js';
import {
  CANDIDATE_BATCH_SIZE, CANDIDATE_PROJECT_SCAN_SIZE, CANDIDATE_RULE_VERSION,
  loadCandidateSourcesBatch, type LoadedCandidateSource,
} from './candidate-source.js';

type Db = typeof sql;

export interface CandidateWindowRow extends DeclarationRow {
  valid_chain: boolean;
}

export interface PreparedCandidateWindowEntry {
  readonly row: DeclarationRow;
  readonly features: FindingFeatures;
  readonly tokenCount: number;
}

export interface PreparedCandidateWindow {
  readonly examined: number;
  readonly entries: readonly PreparedCandidateWindowEntry[];
  readonly tokenPostings: ReadonlyMap<string, readonly number[]>;
  readonly byId: ReadonlyMap<string, { declaration: DeclarationRow; features: FindingFeatures }>;
}

export interface CandidateWindowMatchItem {
  readonly finding_id: string;
  readonly lexical_digest: string;
  readonly kind: 'similar' | 'insufficient_information';
  readonly matched_fields: string[];
  readonly score: number;
}

export interface CandidateWindowRankResult {
  readonly subject_digest: string;
  readonly examined: number;
  readonly rank_truncated: boolean;
  readonly items: CandidateWindowMatchItem[];
}

/** 批次内共享 128 条窗口的解析/分词结果并建词元倒排，避免逐条重复分词与全窗扫描。 */
export function prepareCandidateWindow(rawWindowRows: readonly CandidateWindowRow[]): PreparedCandidateWindow {
  const window = rawWindowRows.slice(0, LEXICAL_SCAN_LIMIT);
  const entries: PreparedCandidateWindowEntry[] = [];
  const tokenPostings = new Map<string, number[]>();
  const byId = new Map<string, { declaration: DeclarationRow; features: FindingFeatures }>();

  for (const raw of window) {
    if (!raw.valid_chain) continue;
    const row: DeclarationRow = {
      id: raw.id,
      project_id: raw.project_id,
      job_id: raw.job_id,
      canvas_id: raw.canvas_id,
      title: raw.title,
      location: raw.location,
      summary: raw.summary,
      profile: raw.profile,
      category: raw.category,
      updated_at: raw.updated_at,
      declaration_stamp: raw.declaration_stamp,
      text_truncated: Boolean(raw.text_truncated),
    };
    const features = lexicalFeatures(row);
    const entryIndex = entries.length;
    entries.push({ row, features, tokenCount: features.lexical.tokens.length });
    byId.set(row.id, { declaration: row, features });
    for (const token of features.lexical.tokens) {
      let postings = tokenPostings.get(token);
      if (!postings) {
        postings = [];
        tokenPostings.set(token, postings);
      }
      postings.push(entryIndex);
    }
  }

  return { examined: window.length, entries, tokenPostings, byId };
}

/** 复用预分词共享窗口为单条 subject 计算前 25 候选，结果与 `searchFindingLexicalSnapshot` 逐位一致。 */
export function rankCandidateWindowForSubject(
  subjectRow: Pick<DeclarationRow, 'id' | 'project_id' | 'job_id'>,
  subjectFeatures: FindingFeatures,
  preparedWindow: PreparedCandidateWindow,
): CandidateWindowRankResult {
  const subjectTokens = subjectFeatures.lexical.tokens;
  const entryCount = preparedWindow.entries.length;
  if (entryCount === 0 || subjectTokens.length === 0) {
    return {
      subject_digest: subjectFeatures.source_digest,
      examined: preparedWindow.examined,
      rank_truncated: false,
      items: [],
    };
  }

  const counts = new Uint32Array(entryCount);
  const touched: number[] = [];
  for (let i = 0; i < subjectTokens.length; i += 1) {
    const postings = preparedWindow.tokenPostings.get(subjectTokens[i]!);
    if (!postings) continue;
    for (let j = 0; j < postings.length; j += 1) {
      const entryIndex = postings[j]!;
      const prev = counts[entryIndex]!;
      if (prev === 0) touched.push(entryIndex);
      counts[entryIndex] = prev + 1;
    }
  }

  const ranked: Array<{ entryIndex: number; finding_id: string; score: number }> = [];
  for (let i = 0; i < touched.length; i += 1) {
    const entryIndex = touched[i]!;
    const entry = preparedWindow.entries[entryIndex]!;
    if (
      entry.row.project_id !== subjectRow.project_id
      || entry.row.id === subjectRow.id
      || entry.row.job_id === subjectRow.job_id
    ) {
      continue;
    }
    const inter = counts[entryIndex]!;
    const union = subjectTokens.length + entry.tokenCount - inter;
    const score = union ? inter / union : 0;
    if (score > 0) {
      ranked.push({ entryIndex, finding_id: entry.row.id, score });
    }
  }

  ranked.sort(
    (left, right) => right.score - left.score || (left.finding_id < right.finding_id ? -1 : left.finding_id > right.finding_id ? 1 : 0),
  );
  const rankTruncated = ranked.length > LEXICAL_RESULT_LIMIT;
  const items: CandidateWindowMatchItem[] = ranked.slice(0, LEXICAL_RESULT_LIMIT).map((candidate) => {
    const entry = preparedWindow.entries[candidate.entryIndex]!;
    const matchedFields: string[] = [];
    if (subjectFeatures.declared.category && subjectFeatures.declared.category === entry.features.declared.category) {
      matchedFields.push('declared.category');
    }
    if (subjectFeatures.lexical.location && subjectFeatures.lexical.location === entry.features.lexical.location) {
      matchedFields.push('lexical.location');
    }
    let kind: 'similar' | 'insufficient_information' = 'insufficient_information';
    if (candidate.score >= 0.25) {
      matchedFields.push('lexical.tokens');
      kind = 'similar';
    }
    return {
      finding_id: entry.row.id,
      lexical_digest: entry.features.source_digest,
      kind,
      matched_fields: matchedFields,
      score: candidate.score,
    };
  });

  return {
    subject_digest: subjectFeatures.source_digest,
    examined: preparedWindow.examined,
    rank_truncated: rankTruncated,
    items,
  };
}

export async function requestCandidateRebuild(projectId: string, tx: TransactionSql): Promise<void> {
  await tx`INSERT INTO project_finding_candidate_work(project_id,rule_version) VALUES (${projectId}::uuid,${CANDIDATE_RULE_VERSION})
    ON CONFLICT(project_id) DO UPDATE SET generation=gen_random_uuid(),rule_version=EXCLUDED.rule_version,
      cursor_id=NULL,status='pending',attempts=0,error_code=NULL,next_run_at=now(),updated_at=now()`;
}

export async function scanCandidateProjects(tx: TransactionSql): Promise<number> {
  const [scan] = await tx`SELECT cursor_id FROM project_finding_candidate_scan WHERE id='global' FOR UPDATE SKIP LOCKED`;
  if (!scan) return 0;
  const projects = await tx`SELECT id FROM projects WHERE ${scan.cursor_id ? tx`id>${scan.cursor_id}::uuid` : tx`true`}
    ORDER BY id LIMIT ${CANDIDATE_PROJECT_SCAN_SIZE}`;
  for (const project of projects) {
    await tx`INSERT INTO project_finding_candidate_work(project_id,rule_version) VALUES (${project.id}::uuid,${CANDIDATE_RULE_VERSION})
      ON CONFLICT(project_id) DO UPDATE SET generation=gen_random_uuid(),rule_version=EXCLUDED.rule_version,
        cursor_id=NULL,status='pending',attempts=0,error_code=NULL,next_run_at=now(),updated_at=now()
      WHERE project_finding_candidate_work.rule_version IS DISTINCT FROM EXCLUDED.rule_version`;
    // #1122：只在来源集合变化时唤醒已发布的项目，取代「succeeded 后每 30 秒无条件全量重建」。
    // 用 findings 行数与已发布 generation 的 sources 行数比较，两次都是走索引的计数，代价与项目规模线性。
    await tx`UPDATE project_finding_candidate_work w SET next_run_at=now(),updated_at=now()
      WHERE w.project_id=${project.id}::uuid AND w.status='succeeded'
        AND (SELECT count(*) FROM findings f WHERE f.project_id=w.project_id)
          IS DISTINCT FROM (SELECT count(*) FROM project_finding_candidate_sources s
            WHERE s.project_id=w.project_id AND s.generation=w.active_generation)`;
  }
  await tx`UPDATE project_finding_candidate_scan SET cursor_id=${projects.length<CANDIDATE_PROJECT_SCAN_SIZE ? null : projects.at(-1)?.id}::uuid WHERE id='global'`;
  return projects.length;
}

async function computeSourceBatch(
  tx: TransactionSql,
  project: string,
  generation: string,
  subjectIds: readonly string[],
): Promise<void> {
  if (subjectIds.length === 0) return;

  // 1. 一次批量拉取共享 128 窗与本批全部 subject 源，批次内共享预分词窗口。
  const windowRows = await lexicalWindowQuery(tx, project, null) as unknown as CandidateWindowRow[];
  const preparedWindow = prepareCandidateWindow(windowRows);
  const initialById = await loadCandidateSourcesBatch(tx, subjectIds, project, preparedWindow.byId);

  const computedSubjects: Array<{
    id: string;
    initial: LoadedCandidateSource;
    ranked: CandidateWindowRankResult;
  }> = [];
  const peerIdSet = new Set<string>();
  for (const id of subjectIds) {
    const initial = initialById.get(id);
    if (!initial) continue;
    const ranked = rankCandidateWindowForSubject(initial.declaration, initial.features, preparedWindow);
    if (ranked.subject_digest !== initial.lexical_digest) continue;
    computedSubjects.push({ id, initial, ranked });
    for (const item of ranked.items) peerIdSet.add(item.finding_id);
  }
  if (computedSubjects.length === 0) return;

  // 2. 一次批量加载所有未在 subject 集合中的匹配 peer 源（复用窗口特征，零重复分词）。
  const missingPeerIds = [...peerIdSet].filter((peerId) => !initialById.has(peerId));
  if (missingPeerIds.length > 0) {
    const peerLoaded = await loadCandidateSourcesBatch(tx, missingPeerIds, project, preparedWindow.byId);
    for (const [peerId, source] of peerLoaded.entries()) {
      initialById.set(peerId, source);
    }
  }

  // 3. 收集全部待写端点并按规范 UUID 升序一次批量 FOR SHARE 锁定。
  const endpointSet = new Set<string>();
  for (const entry of computedSubjects) {
    endpointSet.add(entry.id);
    for (const item of entry.ranked.items) {
      const peerInitial = initialById.get(item.finding_id);
      if (peerInitial && peerInitial.lexical_digest === item.lexical_digest) {
        endpointSet.add(item.finding_id);
      }
    }
  }
  const lockedEndpointIds = [...endpointSet].sort();
  // Compatible shared endpoint locks in canonical order; writers cannot change findings before checkpoint commit.
  await tx`SELECT id FROM findings WHERE project_id=${project}::uuid AND id=ANY(${lockedEndpointIds}::uuid[]) ORDER BY id FOR SHARE`;

  // 4. 持锁后一次批量复验全部端点输入摘要与词法摘要，阻断并发写旧快照落库。
  const currentById = await loadCandidateSourcesBatch(tx, lockedEndpointIds, project, initialById);

  interface EdgeUpsertRow {
    left_id: string;
    right_id: string;
    left_input_digest: string;
    right_input_digest: string;
    left_lexical_digest: string;
    right_lexical_digest: string;
    kind: 'similar' | 'insufficient_information';
    matched_fields_json: string;
    score: number;
  }
  const edgeByPairKey = new Map<string, EdgeUpsertRow>();
  const sourceRows: Array<{
    finding_id: string;
    input_digest: string;
    lexical_digest: string;
    examined: number;
    rank_truncated: boolean;
  }> = [];

  for (const { id, initial, ranked } of computedSubjects) {
    const currentSubject = currentById.get(id);
    if (
      !currentSubject
      || currentSubject.input_digest !== initial.input_digest
      || currentSubject.lexical_digest !== initial.lexical_digest
    ) {
      continue;
    }
    for (const item of ranked.items) {
      const peerInitial = initialById.get(item.finding_id);
      if (!peerInitial || peerInitial.lexical_digest !== item.lexical_digest) continue;
      const currentPeer = currentById.get(item.finding_id);
      if (
        !currentPeer
        || currentPeer.input_digest !== peerInitial.input_digest
        || currentPeer.lexical_digest !== peerInitial.lexical_digest
      ) {
        continue;
      }
      const [left, right] = id < item.finding_id ? [id, item.finding_id] : [item.finding_id, id];
      const l = id === left ? currentSubject : currentPeer;
      const r = id === left ? currentPeer : currentSubject;
      edgeByPairKey.set(`${left}:${right}`, {
        left_id: left,
        right_id: right,
        left_input_digest: l.input_digest,
        right_input_digest: r.input_digest,
        left_lexical_digest: l.lexical_digest,
        right_lexical_digest: r.lexical_digest,
        kind: item.kind,
        matched_fields_json: JSON.stringify(item.matched_fields),
        score: item.score,
      });
    }
    sourceRows.push({
      finding_id: id,
      input_digest: currentSubject.input_digest,
      lexical_digest: currentSubject.lexical_digest,
      examined: ranked.examined,
      rank_truncated: ranked.rank_truncated,
    });
  }

  // 5. 单条 UNNEST 批量写入去重后的候选边与来源检查点。
  if (edgeByPairKey.size > 0) {
    const edges = [...edgeByPairKey.values()];
    await tx`
      INSERT INTO project_finding_candidate_edges (
        project_id, generation, left_id, right_id,
        left_input_digest, right_input_digest, left_lexical_digest, right_lexical_digest,
        kind, matched_fields, score, rule_version
      )
      SELECT
        ${project}::uuid,
        ${generation}::uuid,
        v.left_id,
        v.right_id,
        v.left_input_digest,
        v.right_input_digest,
        v.left_lexical_digest,
        v.right_lexical_digest,
        v.kind,
        ARRAY(SELECT jsonb_array_elements_text(v.matched_fields_json::jsonb)),
        v.score,
        ${CANDIDATE_RULE_VERSION}
      FROM unnest(
        ${edges.map((row) => row.left_id)}::uuid[],
        ${edges.map((row) => row.right_id)}::uuid[],
        ${edges.map((row) => row.left_input_digest)}::text[],
        ${edges.map((row) => row.right_input_digest)}::text[],
        ${edges.map((row) => row.left_lexical_digest)}::text[],
        ${edges.map((row) => row.right_lexical_digest)}::text[],
        ${edges.map((row) => row.kind)}::text[],
        ${edges.map((row) => row.matched_fields_json)}::text[],
        ${edges.map((row) => row.score)}::double precision[]
      ) AS v(
        left_id, right_id, left_input_digest, right_input_digest,
        left_lexical_digest, right_lexical_digest, kind, matched_fields_json, score
      )
      ON CONFLICT (project_id, generation, left_id, right_id) DO UPDATE SET
        left_input_digest = EXCLUDED.left_input_digest,
        right_input_digest = EXCLUDED.right_input_digest,
        left_lexical_digest = EXCLUDED.left_lexical_digest,
        right_lexical_digest = EXCLUDED.right_lexical_digest,
        kind = EXCLUDED.kind,
        matched_fields = EXCLUDED.matched_fields,
        score = EXCLUDED.score,
        rule_version = EXCLUDED.rule_version,
        processed_at = now()`;
  }

  if (sourceRows.length > 0) {
    // postgres.js 对裸 boolean[] 会推断标量 OID 16，改以 text[] 传入并在 SQL 端转为 boolean。
    await tx`
      INSERT INTO project_finding_candidate_sources (
        project_id, generation, finding_id, input_digest, lexical_digest,
        rule_version, examined, rank_truncated, window_limited
      )
      SELECT
        ${project}::uuid,
        ${generation}::uuid,
        v.finding_id,
        v.input_digest,
        v.lexical_digest,
        ${CANDIDATE_RULE_VERSION},
        v.examined,
        v.rank_truncated::boolean,
        true
      FROM unnest(
        ${sourceRows.map((row) => row.finding_id)}::uuid[],
        ${sourceRows.map((row) => row.input_digest)}::text[],
        ${sourceRows.map((row) => row.lexical_digest)}::text[],
        ${sourceRows.map((row) => row.examined)}::int[],
        ${sourceRows.map((row) => (row.rank_truncated ? 'true' : 'false'))}::text[]
      ) AS v(finding_id, input_digest, lexical_digest, examined, rank_truncated)
      ON CONFLICT (project_id, generation, finding_id) DO UPDATE SET
        input_digest = EXCLUDED.input_digest,
        lexical_digest = EXCLUDED.lexical_digest,
        rule_version = EXCLUDED.rule_version,
        examined = EXCLUDED.examined,
        rank_truncated = EXCLUDED.rank_truncated,
        processed_at = now()`;
  }
}

/**
 * Durable checkpoint and atomic generation publication; no source mutation.
 * #1122：一轮发布后不再 30 秒无条件重建；下一次重建只由 rule_version 变化或来源集合变化
 * （count 漂移）触发，另有 7 天兜底刷新，避免无变化时无限全量重算。
 */
export async function processCandidateBatch(db: Db = sql, enabled=()=>true): Promise<number> {
  if (!enabled()) return 0;
  return db.begin(async tx=>{
    await tx`SET LOCAL statement_timeout='3000ms'`;
    const [maintenance] = await tx`SELECT phase,generation,runtime_role,target_version,CURRENT_USER AS current_role
      FROM platform_upgrade_state WHERE id='global' FOR SHARE`;
    if (!enabled() || !maintenance || maintenance.phase!=='active' || !maintenanceIdentityMatches(maintenance as never,{
      generation:process.env.DEEPSONAR_UPGRADE_GENERATION??'',version:process.env.DEEPSONAR_VERSION??'',
    })) return 0;
    await scanCandidateProjects(tx);
    let [work] = await tx`SELECT * FROM project_finding_candidate_work WHERE status<>'failed' AND next_run_at<=now()
      ORDER BY next_run_at,project_id LIMIT 1 FOR UPDATE SKIP LOCKED`;
    if (!work) return 0;
    const project=String(work.project_id);
    if (work.rule_version!==CANDIDATE_RULE_VERSION || work.status==='succeeded') {
      await requestCandidateRebuild(project,tx);
      [work]=await tx`SELECT * FROM project_finding_candidate_work WHERE project_id=${project}::uuid`;
    }
    try {
      return await tx.savepoint(async batch=>{
        const ids=await batch`SELECT id FROM findings WHERE project_id=${project}::uuid
          ${work.cursor_id ? batch`AND id>${work.cursor_id}::uuid` : batch``} ORDER BY id LIMIT ${CANDIDATE_BATCH_SIZE}`;
        await batch`UPDATE project_finding_candidate_work SET status='running',updated_at=now() WHERE project_id=${project}::uuid`;
        await computeSourceBatch(batch, project, String(work.generation), ids.map((row) => String(row.id)));
        if (!enabled()) throw new Error('maintenance_stopped');
        const done=ids.length<CANDIDATE_BATCH_SIZE;
        await batch`UPDATE project_finding_candidate_work SET cursor_id=${done?null:ids.at(-1)?.id}::uuid,
          status=${done?'succeeded':'running'},active_generation=CASE WHEN ${done} THEN generation ELSE active_generation END,
          attempts=0,error_code=NULL,updated_at=now(),next_run_at=now()+${done?604800:0}*interval '1 second'
          WHERE project_id=${project}::uuid AND generation=${work.generation}::uuid`;
        return ids.length;
      });
    } catch(error) {
      if (!enabled()) return 0;
      const code=error instanceof Error && error.message==='CANDIDATE_EVIDENCE_BUDGET_EXCEEDED' ? error.message : 'CANDIDATE_COMPUTATION_FAILED';
      await tx`UPDATE project_finding_candidate_work SET attempts=LEAST(attempts+1,3),
        status=CASE WHEN attempts+1>=3 THEN 'failed' ELSE 'pending' END,error_code=${code},
        next_run_at=now()+interval '30 seconds',updated_at=now() WHERE project_id=${project}::uuid AND generation=${work.generation}::uuid`;
      return 0;
    }
  });
}

/** Explicit operator cleanup, at most 500 derived rows; never active/build generations. */
export async function pruneInactiveCandidateBatch(project: string,tx: TransactionSql): Promise<number> {
  const [work]=await tx`SELECT generation,active_generation FROM project_finding_candidate_work WHERE project_id=${project}::uuid FOR UPDATE`;
  if (!work) return 0;
  const edges=await tx`DELETE FROM project_finding_candidate_edges WHERE (project_id,generation,left_id,right_id) IN (
    SELECT project_id,generation,left_id,right_id FROM project_finding_candidate_edges WHERE project_id=${project}::uuid
      AND generation<>${work.generation}::uuid AND generation IS DISTINCT FROM ${work.active_generation}::uuid
    ORDER BY generation,left_id,right_id LIMIT 500) RETURNING left_id`;
  const sources=await tx`DELETE FROM project_finding_candidate_sources WHERE (project_id,generation,finding_id) IN (
    SELECT project_id,generation,finding_id FROM project_finding_candidate_sources WHERE project_id=${project}::uuid
      AND generation<>${work.generation}::uuid AND generation IS DISTINCT FROM ${work.active_generation}::uuid
    ORDER BY generation,finding_id LIMIT ${500-edges.length}) RETURNING finding_id`;
  return edges.length+sources.length;
}
