import { FindingProtocolConfig, MAX_PROVIDER_CONCURRENCY, ProviderConcurrencyLimit } from "@deepsonar/shared-types";
import { z } from "zod";
import { isProviderAllowedForKind, isProviderKnown, UNKNOWN_PROVIDER_ERROR } from "./credentials.js";
import {
  isValidRetirementEffectiveAt,
  KNOWLEDGE_RETIRE_BOUNDS,
} from "./domains/project-knowledge/eligibility.js";
import { TRAFFIC_AUDIT_RETENTION_BOUNDS } from "./domains/traffic-audit/contract.js";
import { RUNTIME_KNOB_BOUNDS } from "./runtime-knobs.js";
import { VerificationEscalationRule } from "./verification-escalation-rule.js";
export const LEFTOVER_RULE_ALIAS_KEYS = ["autoVerifySeverities", "hubWaitSeverities", "AUTO_VERIFY_SEVERITIES"] as const;
const RULE_CONCURRENCY_KEYS = new Set(["maxGlobalJobs", "maxJobsPerProject", "maxConcurrentProvisioning"]);
const RUNTIME_KNOB_RULE_KEYS = {
  stallSec: RUNTIME_KNOB_BOUNDS.stallSec,
  jobTokenMaxRequests: RUNTIME_KNOB_BOUNDS.jobTokenMaxRequests,
  auditTimeoutSec: RUNTIME_KNOB_BOUNDS.timeoutSec,
  verifyTimeoutSec: RUNTIME_KNOB_BOUNDS.timeoutSec,
  provisionTimeoutSec: RUNTIME_KNOB_BOUNDS.provisionTimeoutSec,
  shellCommandTimeoutSec: RUNTIME_KNOB_BOUNDS.shellCommandTimeoutSec,
} as const;
const KNOWLEDGE_RETIREMENT_INT_KEYS = {
  knowledge_retirement_negative_tasks: KNOWLEDGE_RETIRE_BOUNDS.negativeTasks,
  knowledge_retirement_idle_days: KNOWLEDGE_RETIRE_BOUNDS.idleDays,
  knowledge_retirement_grace_days: KNOWLEDGE_RETIRE_BOUNDS.graceDays,
} as const;
export const SHARED_RULE_KEYS = new Set([
  "minVerifySeverity",
  "maxFollowupsPerJob",
  "maxFollowupDepth",
  "maxAutoRetries",
  "maxVerificationRounds",
  "maxNoProgressRounds",
  "auditTimeoutSec",
  "verifyTimeoutSec",
  "stallSec",
  "jobTokenMaxRequests",
  "shellCommandTimeoutSec",
  "hubEnabled",
  "maxHubRounds",
  "maxIntentsPerDecision",
  "allowEgress",
]);
export const GLOBAL_ONLY_RULE_KEYS = new Set([
  "verification_escalation",
  "maxGlobalJobs",
  "maxJobsPerProject",
  "maxConcurrentProvisioning",
  "maxConcurrentByProvider",
  "maxConcurrentByAgentCli",
  "provisionTimeoutSec",
  "knowledge_retirement_enabled_at",
  "knowledge_retirement_negative_tasks",
  "knowledge_retirement_idle_days",
  "knowledge_retirement_grace_days",
  "traffic_audit_retention_days",
]);
export const PROJECT_ONLY_RULE_KEYS = new Set(["maxConcurrentJobs"]);
export const KNOWN_GLOBAL_RULE_KEYS = new Set([
  ...SHARED_RULE_KEYS,
  ...GLOBAL_ONLY_RULE_KEYS,
]);
export const KNOWN_PROJECT_RULE_KEYS = new Set([
  ...SHARED_RULE_KEYS,
  ...PROJECT_ONLY_RULE_KEYS,
]);
export const KNOWN_RULE_KEYS = new Set([
  ...SHARED_RULE_KEYS,
  ...GLOBAL_ONLY_RULE_KEYS,
  ...PROJECT_ONLY_RULE_KEYS,
]);
const CLI_CONCURRENCY_KEYS = new Set(["pi", "dsh"]);
const BaseRules = z.record(z.string(), z.unknown()).superRefine((rules, ctx) => {
  for (const key of LEFTOVER_RULE_ALIAS_KEYS) {
    if (Object.hasOwn(rules, key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `${key} 已删除，验证范围只认 minVerifySeverity`,
      });
    }
  }
  if (Object.hasOwn(rules, "finding_protocol")) {
    ctx.addIssue({
      code: "custom",
      path: ["finding_protocol"],
      message: "finding_protocol 不是规则字段，请使用顶层 finding_protocol",
    });
  }
  for (const key of RULE_CONCURRENCY_KEYS) {
    if (!(key in rules)) continue;
    const value = rules[key];
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000)) {
      ctx.addIssue({ code: "custom", path: [key], message: `${key} 必须是 null（不限）或 1-1000 的整数；0 不合法，暂停调度请使用平台暂停` });
    }
  }
  for (const [key, bound] of Object.entries(RUNTIME_KNOB_RULE_KEYS)) {
    if (!(key in rules)) continue;
    const value = rules[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < bound.min || value > bound.max) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `${key} 必须是 ${bound.min}-${bound.max} 的整数${key === "jobTokenMaxRequests" || key === "stallSec" ? "（0 表示不限制）" : ""}`,
      });
    }
  }
  if (Object.hasOwn(rules, "verification_escalation") && !VerificationEscalationRule.safeParse(rules.verification_escalation).success) {
    ctx.addIssue({ code: "custom", path: ["verification_escalation"], message: "验证升级阈值必须是 1 至 1000 的整数，版本仅支持 1" });
  }
  if (Object.hasOwn(rules, "maxVerificationRounds")) {
    const value = rules.maxVerificationRounds;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 20) {
      ctx.addIssue({ code: "custom", path: ["maxVerificationRounds"], message: "maxVerificationRounds 必须是 0-20 的整数（0 表示不限制轮次）" });
    }
  }
  if (Object.hasOwn(rules, "maxNoProgressRounds")) {
    const value = rules.maxNoProgressRounds;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 5) {
      ctx.addIssue({
        code: "custom",
        path: ["maxNoProgressRounds"],
        message: "maxNoProgressRounds 必须是 0-5 的整数（0 表示关闭无进展刹车）",
      });
    }
  }
  if (Object.hasOwn(rules, "maxHubRounds")) {
    const value = rules.maxHubRounds;
    const unlimited = typeof value === "string" && /^unlimited$/i.test(value.trim());
    const finite =
      typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 10_000;
    if (!unlimited && !finite) {
      ctx.addIssue({
        code: "custom",
        path: ["maxHubRounds"],
        message: "maxHubRounds 必须是 0-10000 的整数或 unlimited（0 / unlimited 表示不限制轮次）",
      });
    }
  }
  if (Object.hasOwn(rules, "maxConcurrentJobs")) {
    const value = rules.maxConcurrentJobs;
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1000)) {
      ctx.addIssue({ code: "custom", path: ["maxConcurrentJobs"], message: "maxConcurrentJobs 必须是 0-1000 的整数或 null" });
    }
  }
  if (Object.hasOwn(rules, "maxConcurrentByAgentCli")) {
    const cliRules = rules.maxConcurrentByAgentCli;
    if (!cliRules || typeof cliRules !== "object" || Array.isArray(cliRules)) {
      ctx.addIssue({ code: "custom", path: ["maxConcurrentByAgentCli"], message: "Agent CLI 并发必须是对象" });
    } else {
      for (const [cli, value] of Object.entries(cliRules as Record<string, unknown>)) {
        const knownCli = CLI_CONCURRENCY_KEYS.has(cli);
        if (!knownCli || typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1000) {
          ctx.addIssue({
            code: "custom",
            path: knownCli ? ["maxConcurrentByAgentCli", cli] : ["maxConcurrentByAgentCli"],
            message: knownCli ? `${cli} 必须是 0-1000 的整数` : "未知的 Agent CLI",
          });
        }
      }
    }
  }
  if (Object.hasOwn(rules, "knowledge_retirement_enabled_at")) {
    const value = rules.knowledge_retirement_enabled_at;
    if (value !== null && !isValidRetirementEffectiveAt(value)) {
      ctx.addIssue({
        code: "custom",
        path: ["knowledge_retirement_enabled_at"],
        message: "knowledge_retirement_enabled_at 必须是 null 或不晚于当前时间的 UTC ISO-8601 时间串",
      });
    }
  }
  for (const [key, bound] of Object.entries(KNOWLEDGE_RETIREMENT_INT_KEYS)) {
    if (!Object.hasOwn(rules, key)) continue;
    const value = rules[key];
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < bound.min || value > bound.max)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `${key} 必须是 null（默认 ${bound.default}）或 ${bound.min}-${bound.max} 的整数`,
      });
    }
  }
  if (Object.hasOwn(rules, "traffic_audit_retention_days")) {
    const value = rules.traffic_audit_retention_days;
    const bound = TRAFFIC_AUDIT_RETENTION_BOUNDS;
    if (value !== null && (typeof value !== "number" || !Number.isInteger(value) || value < bound.min || value > bound.max)) {
      ctx.addIssue({
        code: "custom",
        path: ["traffic_audit_retention_days"],
        message: `traffic_audit_retention_days 必须是 null（默认 ${bound.default}）或 ${bound.min}-${bound.max} 的整数`,
      });
    }
  }
});

function validateProviderLimits(rules: Record<string, unknown>, ctx: z.RefinementCtx, allowClear = false) {
  if (!Object.hasOwn(rules, "maxConcurrentByProvider")) return;
  const providerRules = rules.maxConcurrentByProvider;
  if (!providerRules || typeof providerRules !== "object" || Array.isArray(providerRules)) {
    ctx.addIssue({ code: "custom", path: ["maxConcurrentByProvider"], message: "Provider 并发必须是对象" });
    return;
  }
  for (const [provider, value] of Object.entries(providerRules as Record<string, unknown>)) {
    const knownProvider = isProviderKnown(provider) && isProviderAllowedForKind("llm_provider", provider);
    // null 只用于 PATCH 删除单个上限，存量配置必须仍是整数。
    if (knownProvider && allowClear && value === null) continue;
    if (!knownProvider || !ProviderConcurrencyLimit.safeParse(value).success) {
      ctx.addIssue({
        code: "custom",
        path: knownProvider ? ["maxConcurrentByProvider", provider] : ["maxConcurrentByProvider"],
        message: knownProvider ? `${provider} 必须是 0-${MAX_PROVIDER_CONCURRENCY} 的整数` : UNKNOWN_PROVIDER_ERROR,
      });
    }
  }
}

const RulesPatch = BaseRules.superRefine(validateProviderLimits);
export function parseConcurrencyRulesPatch(input: unknown): Record<string, unknown> {
  return RulesPatch.parse(input);
}

const GlobalRules = BaseRules.superRefine((rules, ctx) => {
  if (Object.hasOwn(rules, "maxConcurrentJobs")) {
    ctx.addIssue({ code: "custom", path: ["maxConcurrentJobs"], message: "maxConcurrentJobs 只能在项目设置中配置" });
  }
});
export const GlobalRulesPatch = GlobalRules.superRefine(validateProviderLimits);
export const ProjectRulesPatch = RulesPatch.superRefine((rules, ctx) => {
  if (Object.hasOwn(rules, "knowledge_retirement")) {
    ctx.addIssue({ code: "custom", path: ["knowledge_retirement"], message: "请使用项目设置顶层的 knowledge_retirement" });
  }
  for (const key of GLOBAL_ONLY_RULE_KEYS) {
    if (Object.hasOwn(rules, key)) {
      ctx.addIssue({ code: "custom", path: [key], message: `${key} 属于全局调度上限，不能在项目设置中修改` });
    }
  }
});

export const ProjectEnvironmentBody = z.object({
  software: z.string().trim().min(1).max(80).optional(),
  version: z.string().trim().min(1).max(80).optional(),
}).strict();

const boundedKnowledgeRetireInt = (bound: { min: number; max: number }) =>
  z.number().int().min(bound.min).max(bound.max);

const idleDays = boundedKnowledgeRetireInt(KNOWLEDGE_RETIRE_BOUNDS.idleDays);
const negativeTasks = boundedKnowledgeRetireInt(KNOWLEDGE_RETIRE_BOUNDS.negativeTasks);
const knowledgeRetireEnabledAt = z.string().refine((value) => isValidRetirementEffectiveAt(value), {
  message: "knowledge_retirement_enabled_at 必须是 null 或不晚于当前时间的 UTC ISO-8601 时间串",
});

// 响应只列出有具体值的项目覆盖。存量空值的生效来源单独返回。
export const ProjectKnowledgeRetirementResponse = z.object({
  idle_days: idleDays.optional(),
  negative_tasks: negativeTasks.optional(),
  enabled_at: knowledgeRetireEnabledAt.optional(),
}).strict().nullable();

/**
 * 项目级知识淘汰覆盖（`projects.config_json.knowledge_retirement`，#1321）。
 * 与 `mergeRetirementRules` 白名单同源：仅允许闲置天数、负评任务数与启用时间，
 * 宽限期（`grace_days`）始终全局、在项目级拒绝。
 */
export const ProjectKnowledgeRetirementOverrideBody = z.object({
  idle_days: idleDays.nullish(),
  negative_tasks: negativeTasks.nullish(),
  enabled_at: knowledgeRetireEnabledAt.nullish(),
  knowledge_retirement_idle_days: idleDays.nullish(),
  knowledge_retirement_negative_tasks: negativeTasks.nullish(),
  knowledge_retirement_enabled_at: knowledgeRetireEnabledAt.nullish(),
}).strict();

// 受管入口只写短名，存量配置的完整键仍由读侧和升级预检校验。
export const ProjectKnowledgeRetirementPatch = ProjectKnowledgeRetirementOverrideBody.pick({
  idle_days: true, negative_tasks: true, enabled_at: true,
}).nullable();

export const SettingsPatchBody = z.object({
  rules: ProjectRulesPatch.optional(),
  knowledge_retirement: ProjectKnowledgeRetirementPatch.optional(),
  finding_protocol: FindingProtocolConfig.nullable().optional(),
  /** 真实设备接入（#495）项目级 opt-in；null = 清除（默认关）。 */
  device_access_enabled: z.boolean().nullable().optional(),
  /** 项目启用的 Agent CLI 白名单（组合积木）；Hub 只能从中提案。 */
  enabled_agent_clis: z.array(z.enum(["pi", "dsh"])).min(1).optional(),
  /** 项目启用的 Provider Credential 白名单。 */
  enabled_credential_ids: z.array(z.string().uuid()).optional(),
  /** Hub 省略时的软缺省 CLI（必须 ∈ 白名单）。 */
  default_agent_cli: z.enum(["pi", "dsh"]).nullable().optional(),
  /** Hub 省略时的软缺省 Provider（必须 ∈ 白名单）。 */
  default_credential_id: z.string().uuid().nullable().optional(),
  /** Hub/Scheduler soft default model paired with default_credential_id. */
  default_model_ref: z.string().trim().min(1).max(200).regex(/^\S+$/u).nullable().optional(),
  /** Ordered model fallback list paired with default_credential_id. */
  fallback_model_refs: z.array(z.string().trim().min(1).max(200).regex(/^\S+$/u)).max(16).optional(),
  /** Project opt-in for aliases outside the observed Provider catalog. */
  allow_model_catalog_passthrough: z.boolean().optional(),
});

/** 持久化在 `projects.config_json` 中的完整受控契约（供离线升级预检复用）。 */
export const StoredProjectConfig = SettingsPatchBody.extend({
  skill_source_allowlist_configured: z.boolean().optional(),
  target_environment: ProjectEnvironmentBody.optional(),
  knowledge_retirement: ProjectKnowledgeRetirementOverrideBody.optional(),
}).strict();

export const GlobalSettingsPatchBody = z.object({
  rules: GlobalRules.superRefine((rules, ctx) => validateProviderLimits(rules, ctx, true)).optional(),
  finding_protocol: FindingProtocolConfig.nullable().optional(),
}).refine((body) => body.rules !== undefined || body.finding_protocol !== undefined, {
  message: "at least one global setting is required",
});
