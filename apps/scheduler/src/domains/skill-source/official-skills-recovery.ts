import { createHash } from "node:crypto";
import { recordSystemAudit } from "../../audit.js";
import { sql } from "../../db.js";
import { DEEPSONAR_SKILLS_SOURCE_ID, OFFICIAL_SKILL_SOURCE_ID } from "./official-catalog.js";
import { canonicalSkillSourceIdentity } from "./registration.js";

export const DEEPSONAR_BUILTIN_REPO_URL = "https://github.com/SummerSec/DeepSonar.git";
export const DEEPSONAR_SKILLS_REPO_URL = "https://github.com/SummerSec/DeepSonar-Skills.git";
export const DEEPSONAR_SKILLS_NAME = "DeepSonar-Skills";
export const DEEPSONAR_SKILLS_BRANCH = "main";

export type OfficialSkillsRecoveryErrorCode =
  | "OFFICIAL_SKILLS_EXPLICITLY_DELETED"
  | "OFFICIAL_SKILLS_RECOVERY_PRECONDITION_FAILED"
  | "OFFICIAL_SKILLS_ALREADY_PRESENT"
  | "OFFICIAL_SKILLS_RECOVERY_CONFLICT";

export class OfficialSkillsRecoveryError extends Error {
  readonly statusCode = 409;
  readonly code: OfficialSkillsRecoveryErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    readonly error_code: OfficialSkillsRecoveryErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = error_code;
    this.details = details;
  }
}

export interface OfficialSkillsInheritedPolicy {
  trust_status: "trusted" | "quarantined" | "disabled";
  enabled: boolean;
  auto_update: "on" | "default";
}

export function deriveInheritedOfficialSkillsPolicy(builtin: {
  trust_status?: unknown;
  enabled?: unknown;
}): OfficialSkillsInheritedPolicy {
  const trustStatus =
    builtin.trust_status === "trusted" || builtin.trust_status === "quarantined" || builtin.trust_status === "disabled"
      ? builtin.trust_status
      : "disabled";
  const enabled = trustStatus === "trusted" && builtin.enabled === true;
  return {
    trust_status: trustStatus,
    enabled,
    auto_update: enabled ? "on" : "default",
  };
}

export interface OfficialSkillsRecoveryInput {
  confirm: true;
  reason: string;
  dry_run?: boolean;
}

export interface OfficialSkillsRecoveryResult {
  recovered: boolean;
  dry_run: boolean;
  source_id: string;
  inherited: OfficialSkillsInheritedPolicy & { copied_project_disables: number };
  row?: Record<string, unknown>;
}

/**
 * #1609 P1-3 / #1588：针对曾由 v0.8.2 升级至 v0.8.3 时重建漏种 `DeepSonar-Skills`（f250...）的实例，
 * 提供显式、可审计、fail-closed 的管理员恢复路径：
 * 1. 绝不隐式或自动凭缺行复活，必须显式确认并记录操作理由；
 * 2. 校验 `audit_logs` 中无 `f250...` 显式删除记录（存在则拒绝复活）；
 * 3. 校验 `f150...` 存在且已解耦指向 `SummerSec/DeepSonar.git@main`；
 * 4. 在与 `registerSkillSource` 共享的 advisory lock 下检查同 ID / 同名 / 同规范仓库+分支冲突（含手工登记的随机 UUID 行）；
 * 5. 继承平台 `f150...` 信任/启用状态及 `project_skill_sources` 的 `enabled=false` 项目停用行；
 * 6. 恢复写入与 `audit_logs` 记录在单一事务中提交，审计写入失败时整笔回滚。
 */
export async function recoverOfficialSkillsSource(
  db: typeof sql,
  input: OfficialSkillsRecoveryInput,
  actor: { id?: string | null; name: string },
  hooks?: { recordAudit?: typeof recordSystemAudit },
): Promise<OfficialSkillsRecoveryResult> {
  const skillsIdentity = canonicalSkillSourceIdentity(DEEPSONAR_SKILLS_REPO_URL, DEEPSONAR_SKILLS_BRANCH);
  const builtinIdentity = canonicalSkillSourceIdentity(DEEPSONAR_BUILTIN_REPO_URL, DEEPSONAR_SKILLS_BRANCH);
  const lockKey = createHash("sha256").update(skillsIdentity).digest("hex");
  const writeAudit = hooks?.recordAudit ?? recordSystemAudit;

  return db.begin(async (rawTx) => {
    const tx = rawTx as unknown as typeof sql;
    // 与 POST /skill-sources 共享同一规范化身份锁，避免并发登记制造歧义行。
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`skill-source-register:${lockKey}`}, 0))`;

    const [deletedAudit] = await tx`
      SELECT id, created_at
      FROM audit_logs
      WHERE action = 'skill_source.delete'
        AND resource_type = 'skill_source'
        AND resource_id = ${DEEPSONAR_SKILLS_SOURCE_ID}
      ORDER BY created_at DESC, id DESC
      LIMIT 1`;
    if (deletedAudit) {
      throw new OfficialSkillsRecoveryError(
        "OFFICIAL_SKILLS_EXPLICITLY_DELETED",
        "审计日志存在 DeepSonar-Skills（f250...）的显式删除记录，禁止复活已主动删除的来源。",
        { deleted_audit_id: String(deletedAudit.id) },
      );
    }

    const rows = await tx`SELECT id, name, repo_url, branch, trust_status, enabled FROM skill_sources ORDER BY id FOR UPDATE`;
    const builtin = rows.find((row) => String(row.id) === OFFICIAL_SKILL_SOURCE_ID);
    if (!builtin) {
      throw new OfficialSkillsRecoveryError(
        "OFFICIAL_SKILLS_RECOVERY_PRECONDITION_FAILED",
        "缺少内置源 DeepSonar-Builtin（f150...），无法证实当前库属于 v0.8.3 升级漏种实例，拒绝恢复。",
      );
    }
    let builtinCanonical = "";
    try {
      builtinCanonical = canonicalSkillSourceIdentity(String(builtin.repo_url), String(builtin.branch));
    } catch {
      builtinCanonical = "";
    }
    if (builtinCanonical !== builtinIdentity) {
      throw new OfficialSkillsRecoveryError(
        "OFFICIAL_SKILLS_RECOVERY_PRECONDITION_FAILED",
        "内置源 DeepSonar-Builtin（f150...）尚未指向 SummerSec/DeepSonar.git@main，不属于已升级 v0.8.3 漏种状态。",
      );
    }

    const existingById = rows.find((row) => String(row.id) === DEEPSONAR_SKILLS_SOURCE_ID);
    if (existingById) {
      throw new OfficialSkillsRecoveryError(
        "OFFICIAL_SKILLS_ALREADY_PRESENT",
        "官方业务源 DeepSonar-Skills（f250...）已存在，无需恢复。",
        { existing_source_id: String(existingById.id) },
      );
    }

    for (const row of rows) {
      if (String(row.name) === DEEPSONAR_SKILLS_NAME) {
        throw new OfficialSkillsRecoveryError(
          "OFFICIAL_SKILLS_RECOVERY_CONFLICT",
          "已存在同名 DeepSonar-Skills 来源，请先核实并清理冲突行，避免制造身份歧义。",
          { conflict_kind: "name", conflict_source_id: String(row.id) },
        );
      }
      let rowIdentity = "";
      try {
        rowIdentity = canonicalSkillSourceIdentity(String(row.repo_url), String(row.branch));
      } catch {
        continue;
      }
      if (rowIdentity === skillsIdentity) {
        throw new OfficialSkillsRecoveryError(
          "OFFICIAL_SKILLS_RECOVERY_CONFLICT",
          "已存在同规范仓库地址（SummerSec/DeepSonar-Skills@main）的来源行（例如此前手工登记的随机 UUID 行），拒绝制造重复身份。",
          { conflict_kind: "canonical_repo", conflict_source_id: String(row.id) },
        );
      }
    }

    const inheritedPolicy = deriveInheritedOfficialSkillsPolicy(builtin);
    const disabledProjects = await tx`
      SELECT project_id::text AS project_id
      FROM project_skill_sources
      WHERE skill_source_id = ${OFFICIAL_SKILL_SOURCE_ID}
        AND enabled = false
      ORDER BY project_id`;

    if (input.dry_run === true) {
      return {
        recovered: false,
        dry_run: true,
        source_id: DEEPSONAR_SKILLS_SOURCE_ID,
        inherited: {
          ...inheritedPolicy,
          copied_project_disables: disabledProjects.length,
        },
      };
    }

    const [inserted] = await tx`
      INSERT INTO skill_sources (id, name, repo_url, branch, trust_status, enabled, auto_update)
      VALUES (
        ${DEEPSONAR_SKILLS_SOURCE_ID},
        ${DEEPSONAR_SKILLS_NAME},
        ${DEEPSONAR_SKILLS_REPO_URL},
        ${DEEPSONAR_SKILLS_BRANCH},
        ${inheritedPolicy.trust_status},
        ${inheritedPolicy.enabled},
        ${inheritedPolicy.auto_update}
      )
      RETURNING *`;
    if (!inserted) throw new Error("failed to insert recovered official skills source");

    for (const entry of disabledProjects) {
      await tx`
        INSERT INTO project_skill_sources (project_id, skill_source_id, enabled)
        VALUES (${String(entry.project_id)}::uuid, ${DEEPSONAR_SKILLS_SOURCE_ID}::uuid, false)
        ON CONFLICT (project_id, skill_source_id) DO NOTHING`;
    }

    await writeAudit(
      {
        actorId: actor.name,
        action: "skill_source.official_skills_recover",
        resourceType: "skill_source",
        resourceId: DEEPSONAR_SKILLS_SOURCE_ID,
        before: {
          present: false,
          builtin_source_id: OFFICIAL_SKILL_SOURCE_ID,
          builtin_trust_status: String(builtin.trust_status),
          builtin_enabled: Boolean(builtin.enabled),
        },
        after: {
          present: true,
          source_id: DEEPSONAR_SKILLS_SOURCE_ID,
          trust_status: inheritedPolicy.trust_status,
          enabled: inheritedPolicy.enabled,
          auto_update: inheritedPolicy.auto_update,
          copied_project_disables: disabledProjects.length,
          reason: input.reason,
        },
      },
      tx,
    );

    return {
      recovered: true,
      dry_run: false,
      source_id: DEEPSONAR_SKILLS_SOURCE_ID,
      inherited: {
        ...inheritedPolicy,
        copied_project_disables: disabledProjects.length,
      },
      row: inserted as Record<string, unknown>,
    };
  });
}
