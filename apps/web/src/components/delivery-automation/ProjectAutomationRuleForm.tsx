import { useMemo, useState } from "react";
import type {
  AutomationEventType,
  AutomationPrecondition,
  AutomationTriggerKind,
  AutomationWorkDedupeMode,
  CreateAutomationRuleBody,
  DeliveryBatchMode,
  PatchAutomationRuleBody,
  TaskContractTemplateId,
} from "@deepsonar/shared-types";
import type { AutomationRuleItem } from "../../delivery-automation-api";
import { SearchableSelect } from "../../SearchableSelect";
import { PrimaryButton, SecondaryButton } from "../../ui";
import {
  CONTRACT_TEMPLATE_OPTIONS,
  CRON_PRESET_OPTIONS,
  EVENT_TYPE_OPTIONS,
  TIMEZONE_OPTIONS,
} from "./delivery-automation-model";

interface ProjectAutomationRuleFormProps {
  initialRule?: AutomationRuleItem | null;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (
    payload: CreateAutomationRuleBody | PatchAutomationRuleBody,
    editingRuleId: string | null,
  ) => Promise<void>;
}

const DEDUPE_MODE_OPTIONS = [
  { value: "per_rule", label: "按规则独立去重（日历例行）" },
  { value: "shared_delivery_unit", label: "跨规则同交付单元去重（批次+对象+版本+核对项）" },
] as const;

const BATCH_MODE_OPTIONS = [
  { value: "iso_week", label: "按周自动生成（ISO 周，如 2026-W51）" },
  { value: "iso_date", label: "按日自动生成（日期，如 2026-12-19）" },
  { value: "static", label: "固定批次号" },
] as const;

const PRECONDITION_OPTIONS = [
  { value: "none", label: "无额外前置检查" },
  { value: "required_shared_assets", label: "必需共享材料就绪后建单（缺件跳过不占位）" },
  { value: "external_probe", label: "平台外部前置探针（超时按未知态跳过）" },
] as const;

export function ProjectAutomationRuleForm({
  initialRule,
  submitting,
  onCancel,
  onSubmit,
}: ProjectAutomationRuleFormProps) {
  const isEditing = Boolean(initialRule);
  const initTemplate = initialRule?.template;
  const initContract = initTemplate?.task_contract;
  const initDelivery = initTemplate?.delivery_defaults;

  const [name, setName] = useState(initialRule?.name ?? "");
  const [description, setDescription] = useState(initialRule?.description ?? "");
  const [triggerKind, setTriggerKind] = useState<AutomationTriggerKind>(
    initialRule?.trigger_kind ?? "schedule",
  );
  const [cronPreset, setCronPreset] = useState<string>(() => {
    const expr = initialRule?.cron_expr ?? "0 9 * * 1";
    const matched = CRON_PRESET_OPTIONS.find((opt) => opt.value === expr);
    return matched ? matched.value : "custom";
  });
  const [cronExpr, setCronExpr] = useState(initialRule?.cron_expr ?? "0 9 * * 1");
  const [timezone, setTimezone] = useState(initialRule?.timezone ?? "Asia/Shanghai");
  const [misfireGrace, setMisfireGrace] = useState(String(initialRule?.misfire_grace_seconds ?? 300));
  const [eventType, setEventType] = useState<AutomationEventType>(
    initialRule?.event_type ?? "shared_asset.version_published",
  );
  const [filterObjectKey, setFilterObjectKey] = useState(initialRule?.event_filter?.object_key ?? "");
  const [filterPrefix, setFilterPrefix] = useState(initialRule?.event_filter?.logical_key_prefix ?? "");

  const [workDedupeMode, setWorkDedupeMode] = useState<AutomationWorkDedupeMode>(
    initialRule?.work_dedupe_mode ?? "per_rule",
  );
  const [allowChain, setAllowChain] = useState(initialRule?.allow_automation_chain ?? false);
  const [maxChainDepth, setMaxChainDepth] = useState(String(initialRule?.max_chain_depth ?? 3));
  const [maxDispatches, setMaxDispatches] = useState(String(initialRule?.max_dispatches_per_window ?? 20));

  const [batchMode, setBatchMode] = useState<DeliveryBatchMode>(
    initDelivery?.delivery_batch_mode ?? "iso_week",
  );
  const [staticBatch, setStaticBatch] = useState(
    initDelivery?.delivery_batch ?? initContract?.delivery?.delivery_batch ?? "",
  );
  const [objectKey, setObjectKey] = useState(
    initDelivery?.object_key ?? initContract?.delivery?.object_key ?? "",
  );
  const [targetVersion, setTargetVersion] = useState(
    initDelivery?.target_version ?? initContract?.delivery?.target_version ?? "",
  );
  const [checkItemKey, setCheckItemKey] = useState(
    initDelivery?.check_item_key ?? initContract?.delivery?.check_item_key ?? "",
  );

  const [preconditionKind, setPreconditionKind] = useState<"none" | "required_shared_assets" | "external_probe">(
    initialRule?.precondition?.kind ?? "none",
  );
  const [requiredKeys, setRequiredKeys] = useState(
    initialRule?.precondition?.kind === "required_shared_assets"
      ? initialRule.precondition.logical_keys.join(", ")
      : "",
  );
  const [probeKey, setProbeKey] = useState(
    initialRule?.precondition?.kind === "external_probe" ? initialRule.precondition.probe_key : "",
  );

  const [titleTemplate, setTitleTemplate] = useState(
    initTemplate?.title_template ?? "周期核对：{{delivery_batch}} {{object_key}} {{target_version}}",
  );
  const [contentTemplate, setContentTemplate] = useState(
    initTemplate?.content_template ?? "按预授权模板执行只读基线核对并输出可追溯证据。",
  );
  const [contractTemplateId, setContractTemplateId] = useState<TaskContractTemplateId>(
    initContract?.template_id ?? "whitebox",
  );
  const [objective, setObjective] = useState(initContract?.objective ?? "核对指定基线版本的材料完整性与风险状态");
  const [targetList, setTargetList] = useState(initContract?.targets?.join(", ") ?? "project-baseline");
  const [acceptanceList, setAcceptanceList] = useState(
    initContract?.acceptance?.join("\n") ?? "输出带引用版本的只读核对证据与独立复核结论",
  );
  const [formError, setFormError] = useState<string | null>(null);

  const effectiveCron = useMemo(
    () => (cronPreset === "custom" ? cronExpr.trim() : cronPreset),
    [cronPreset, cronExpr],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!name.trim()) return setFormError("请填写规则名称");
    if (triggerKind === "schedule" && effectiveCron.split(/\s+/).length !== 5) {
      return setFormError("Cron 表达式必须为标准 5 段格式（分 时 日 月 周）");
    }
    const graceSec = Number.parseInt(misfireGrace, 10);
    if (!Number.isInteger(graceSec) || graceSec < 0 || graceSec > 86_400) {
      return setFormError("错过宽限窗口必须在 0 至 86400 秒之间");
    }
    const chainDepth = Number.parseInt(maxChainDepth, 10);
    const windowCap = Number.parseInt(maxDispatches, 10);
    if (!Number.isInteger(chainDepth) || chainDepth < 1 || chainDepth > 10) {
      return setFormError("最大串联深度必须在 1 至 10 之间");
    }
    if (!Number.isInteger(windowCap) || windowCap < 1 || windowCap > 500) {
      return setFormError("周期建单上限必须在 1 至 500 之间");
    }
    if (!titleTemplate.trim() || !contentTemplate.trim()) {
      return setFormError("请填写任务标题模板与任务说明模板");
    }

    let precondition: AutomationPrecondition | null = null;
    if (preconditionKind === "required_shared_assets") {
      const keys = requiredKeys.split(",").map((s) => s.trim()).filter(Boolean);
      const existingAssetIds = initialRule?.precondition?.kind === "required_shared_assets"
        ? initialRule.precondition.asset_ids
        : [];
      if (keys.length === 0 && existingAssetIds.length === 0) {
        return setFormError("请至少填写一个必需共享材料的逻辑键名");
      }
      precondition = { kind: "required_shared_assets", logical_keys: keys, asset_ids: existingAssetIds };
    } else if (preconditionKind === "external_probe") {
      if (!probeKey.trim()) return setFormError("请填写平台外部探针标识");
      const existingTimeout = initialRule?.precondition?.kind === "external_probe"
        ? initialRule.precondition.timeout_ms
        : 3_000;
      precondition = { kind: "external_probe", probe_key: probeKey.trim(), timeout_ms: existingTimeout };
    }

    const parsedTargets = targetList.split(",").map((s) => s.trim()).filter(Boolean);
    const parsedAcceptance = acceptanceList.split("\n").map((s) => s.trim()).filter(Boolean);
    const deliveryDefaults = {
      ...(initDelivery?.target_asset_id ? { target_asset_id: initDelivery.target_asset_id } : {}),
      delivery_batch_mode: batchMode,
      ...(staticBatch.trim() ? { delivery_batch: staticBatch.trim() } : {}),
      ...(objectKey.trim() ? { object_key: objectKey.trim() } : {}),
      ...(targetVersion.trim() ? { target_version: targetVersion.trim() } : {}),
      ...(checkItemKey.trim() ? { check_item_key: checkItemKey.trim() } : {}),
    };

    const template = {
      ...(initTemplate?.runtime_profile !== undefined ? { runtime_profile: initTemplate.runtime_profile } : {}),
      ...(initTemplate?.environment !== undefined ? { environment: initTemplate.environment } : {}),
      title_template: titleTemplate.trim(),
      content_template: contentTemplate.trim(),
      allow_egress: initTemplate?.allow_egress ?? false,
      task_contract: {
        ...(initContract ?? {}),
        schema_version: 1 as const,
        template_id: contractTemplateId,
        template_version: 1 as const,
        objective: objective.trim() || "执行只读交付基线核对",
        targets: parsedTargets.length > 0 ? parsedTargets : ["project-baseline"],
        scope: initContract?.scope?.length ? initContract.scope : ["只读交付核对"],
        exclusions: initContract?.exclusions ?? [],
        acceptance: parsedAcceptance.length > 0 ? parsedAcceptance : ["保留可追溯引用证据"],
        evidence: initContract?.evidence?.length ? initContract.evidence : ["引用共享资产版本与核对记录"],
        stop_conditions: initContract?.stop_conditions?.length ? initContract.stop_conditions : ["遇到权限或前置缺失立即停止"],
        cleanup: initContract?.cleanup ?? [],
        materials: initContract?.materials ?? [],
        hypotheses: initContract?.hypotheses ?? [],
        allowed_actions: initContract?.allowed_actions?.length ? initContract.allowed_actions : ["read" as const],
        required_actions: initContract?.required_actions?.length ? initContract.required_actions : ["read" as const],
        forbidden_actions: initContract?.forbidden_actions?.length ? initContract.forbidden_actions : ["write" as const],
        credential_refs: initContract?.credential_refs ?? [],
        prerequisites: initContract?.prerequisites ?? [],
      },
      delivery_defaults: deliveryDefaults,
    };

    const eventFilter = {
      ...(initialRule?.event_filter?.asset_id ? { asset_id: initialRule.event_filter.asset_id } : {}),
      ...(initialRule?.event_filter?.delivery_batch ? { delivery_batch: initialRule.event_filter.delivery_batch } : {}),
      ...(initialRule?.event_filter?.check_item_key ? { check_item_key: initialRule.event_filter.check_item_key } : {}),
      ...(filterObjectKey.trim() ? { object_key: filterObjectKey.trim() } : {}),
      ...(filterPrefix.trim() ? { logical_key_prefix: filterPrefix.trim() } : {}),
    };

    if (isEditing && initialRule) {
      const patchBody: PatchAutomationRuleBody = {
        name: name.trim(),
        description: description.trim(),
        ...(triggerKind === "schedule"
          ? { cron_expr: effectiveCron, timezone, misfire_grace_seconds: graceSec }
          : { event_type: eventType, event_filter: eventFilter }),
        work_dedupe_mode: workDedupeMode,
        allow_automation_chain: allowChain,
        max_chain_depth: chainDepth,
        max_dispatches_per_window: windowCap,
        precondition,
        template,
      };
      await onSubmit(patchBody, initialRule.id);
      return;
    }

    const createBody: CreateAutomationRuleBody = {
      name: name.trim(),
      description: description.trim(),
      enabled: true,
      trigger_kind: triggerKind,
      event_filter: triggerKind === "event" ? eventFilter : {},
      ...(triggerKind === "schedule"
        ? { cron_expr: effectiveCron, timezone, misfire_grace_seconds: graceSec }
        : { event_type: eventType, misfire_grace_seconds: 300 }),
      work_dedupe_mode: workDedupeMode,
      allow_automation_chain: allowChain,
      max_chain_depth: chainDepth,
      max_dispatches_per_window: windowCap,
      dispatch_window_seconds: 86_400,
      precondition,
      template,
    };
    await onSubmit(createBody, null);
  };

  return (
    <form className="ds-surface" onSubmit={(e) => void handleSubmit(e)} aria-label="触发规则配置表单">
      <div className="da-surface-header">
        <div className="da-surface-heading">
          <h2 className="da-surface-title">{isEditing ? "编辑自动触发规则" : "新建自动触发规则"}</h2>
          <p className="da-surface-subtitle">
            默认创建只读预授权模板，实际触发时实时重验授权、镜像与配额，不沿用静态配置。
          </p>
        </div>
      </div>

      <div className="p-5 da-stack" style={{ gap: 16 }}>
        {formError && (
          <div className="da-alert-banner" data-tone="danger" role="alert">
            <span>{formError}</span>
          </div>
        )}

        <div className="da-form-grid">
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-rule-name">规则名称</label>
            <input
              id="da-rule-name"
              className="da-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：每周一基线交付核对"
              required
            />
          </div>
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-rule-desc">说明（可选）</label>
            <input
              id="da-rule-desc"
              className="da-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简述触发目的与核对范围"
            />
          </div>
        </div>

        {!isEditing && (
          <div className="da-field">
            <span className="da-field-label">触发方式</span>
            <div className="ds-segmented" role="radiogroup" aria-label="触发方式选择">
              <button
                type="button"
                role="radio"
                aria-checked={triggerKind === "schedule"}
                className="ds-segmented-btn"
                onClick={() => setTriggerKind("schedule")}
              >
                周期触发（Cron + 时区）
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={triggerKind === "event"}
                className="ds-segmented-btn"
                onClick={() => setTriggerKind("event")}
              >
                事件触发（状态变更）
              </button>
            </div>
          </div>
        )}

        {triggerKind === "schedule" ? (
          <div className="da-form-grid">
            <SearchableSelect
              label="执行频率预设"
              placeholder="选择频率"
              value={cronPreset}
              onChange={(v) => {
                setCronPreset(v);
                if (v !== "custom") setCronExpr(v);
              }}
              options={CRON_PRESET_OPTIONS}
              searchable={false}
            />
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-cron-expr">Cron 表达式（分 时 日 月 周）</label>
              <input
                id="da-cron-expr"
                className="da-input da-mono"
                value={effectiveCron}
                onChange={(e) => {
                  setCronPreset("custom");
                  setCronExpr(e.target.value);
                }}
                placeholder="0 9 * * 1"
              />
            </div>
            <SearchableSelect
              label="触发时区"
              placeholder="选择时区"
              value={timezone}
              onChange={setTimezone}
              options={TIMEZONE_OPTIONS}
              searchable={false}
            />
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-misfire-grace">重启宽限窗口（秒，0 表示过点即跳过）</label>
              <input
                id="da-misfire-grace"
                type="number"
                min={0}
                max={86400}
                className="da-input"
                value={misfireGrace}
                onChange={(e) => setMisfireGrace(e.target.value)}
              />
            </div>
          </div>
        ) : (
          <div className="da-form-grid">
            <SearchableSelect
              label="监听事件类型"
              placeholder="选择事件"
              value={eventType}
              onChange={(v) => setEventType(v as AutomationEventType)}
              options={EVENT_TYPE_OPTIONS}
              searchable={false}
            />
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-filter-object">精确对象键过滤（可选）</label>
              <input
                id="da-filter-object"
                className="da-input da-mono"
                value={filterObjectKey}
                onChange={(e) => setFilterObjectKey(e.target.value)}
                placeholder="例如：release/spec.md"
              />
            </div>
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-filter-prefix">逻辑键前缀过滤（可选）</label>
              <input
                id="da-filter-prefix"
                className="da-input da-mono"
                value={filterPrefix}
                onChange={(e) => setFilterPrefix(e.target.value)}
                placeholder="例如：release/"
              />
            </div>
          </div>
        )}

        <div className="da-form-grid">
          <SearchableSelect
            label="工作去重策略"
            placeholder="选择去重模式"
            value={workDedupeMode}
            onChange={(v) => setWorkDedupeMode(v as AutomationWorkDedupeMode)}
            options={DEDUPE_MODE_OPTIONS}
            searchable={false}
          />
          <SearchableSelect
            label="前置就绪条件"
            placeholder="选择前置检查"
            value={preconditionKind}
            onChange={(v) => setPreconditionKind(v as "none" | "required_shared_assets" | "external_probe")}
            options={PRECONDITION_OPTIONS}
            searchable={false}
          />
          {preconditionKind === "required_shared_assets" && (
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-req-assets">必需共享材料键名（逗号分隔）</label>
              <input
                id="da-req-assets"
                className="da-input da-mono"
                value={requiredKeys}
                onChange={(e) => setRequiredKeys(e.target.value)}
                placeholder="spec.md, checklist.json"
              />
            </div>
          )}
          {preconditionKind === "external_probe" && (
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-probe-key">平台探针标识</label>
              <input
                id="da-probe-key"
                className="da-input da-mono"
                value={probeKey}
                onChange={(e) => setProbeKey(e.target.value)}
                placeholder="release.ready"
              />
            </div>
          )}
        </div>

        <div className="da-form-grid">
          <SearchableSelect
            label="交付批次生成方式"
            placeholder="选择批次策略"
            value={batchMode}
            onChange={(v) => setBatchMode(v as DeliveryBatchMode)}
            options={BATCH_MODE_OPTIONS}
            searchable={false}
          />
          {batchMode === "static" && (
            <div className="da-field">
              <label className="da-field-label" htmlFor="da-static-batch">固定交付批次号</label>
              <input
                id="da-static-batch"
                className="da-input da-mono"
                value={staticBatch}
                onChange={(e) => setStaticBatch(e.target.value)}
                placeholder="2026-W51"
              />
            </div>
          )}
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-obj-key">默认基线对象键（可选）</label>
            <input
              id="da-obj-key"
              className="da-input da-mono"
              value={objectKey}
              onChange={(e) => setObjectKey(e.target.value)}
              placeholder="release/spec.md"
            />
          </div>
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-target-ver">默认基线版本（可选）</label>
            <input
              id="da-target-ver"
              className="da-input da-mono"
              value={targetVersion}
              onChange={(e) => setTargetVersion(e.target.value)}
              placeholder="v2"
            />
          </div>
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-check-item">核对项标识（可选）</label>
            <input
              id="da-check-item"
              className="da-input da-mono"
              value={checkItemKey}
              onChange={(e) => setCheckItemKey(e.target.value)}
              placeholder="security-baseline"
            />
          </div>
        </div>

        <div className="da-form-grid">
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-title-tpl">任务标题模板</label>
            <input
              id="da-title-tpl"
              className="da-input"
              value={titleTemplate}
              onChange={(e) => setTitleTemplate(e.target.value)}
              required
            />
          </div>
          <SearchableSelect
            label="任务契约场景"
            placeholder="选择契约模板"
            value={contractTemplateId}
            onChange={(v) => setContractTemplateId(v as TaskContractTemplateId)}
            options={CONTRACT_TEMPLATE_OPTIONS}
            searchable={false}
          />
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-objective">契约目标</label>
            <input
              id="da-objective"
              className="da-input"
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
            />
          </div>
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-targets">契约目标对象（逗号分隔）</label>
            <input
              id="da-targets"
              className="da-input"
              value={targetList}
              onChange={(e) => setTargetList(e.target.value)}
            />
          </div>
        </div>

        <div className="da-field">
          <label className="da-field-label" htmlFor="da-content-tpl">任务说明模板</label>
          <textarea
            id="da-content-tpl"
            rows={3}
            className="da-textarea"
            value={contentTemplate}
            onChange={(e) => setContentTemplate(e.target.value)}
            required
          />
        </div>

        <div className="da-field">
          <label className="da-field-label" htmlFor="da-acceptance">验收标准（每行一条）</label>
          <textarea
            id="da-acceptance"
            rows={2}
            className="da-textarea"
            value={acceptanceList}
            onChange={(e) => setAcceptanceList(e.target.value)}
          />
        </div>

        <label className="da-checkbox-row" htmlFor="da-allow-chain">
          <input
            id="da-allow-chain"
            type="checkbox"
            className="da-checkbox-input"
            checked={allowChain}
            onChange={(e) => setAllowChain(e.target.checked)}
          />
          <span className="da-checkbox-text">
            <span>允许由自动创建的任务级联触发本规则</span>
            <span className="da-checkbox-hint">
              默认关闭以防规则循环；开启后仍强制检查无环、深度上限与 24 小时建单上限。
            </span>
          </span>
        </label>

        <div className="da-form-grid">
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-max-depth">级联最大深度</label>
            <input
              id="da-max-depth"
              type="number"
              min={1}
              max={10}
              className="da-input"
              value={maxChainDepth}
              onChange={(e) => setMaxChainDepth(e.target.value)}
            />
          </div>
          <div className="da-field">
            <label className="da-field-label" htmlFor="da-max-dispatches">24 小时建单硬上限</label>
            <input
              id="da-max-dispatches"
              type="number"
              min={1}
              max={500}
              className="da-input"
              value={maxDispatches}
              onChange={(e) => setMaxDispatches(e.target.value)}
            />
          </div>
        </div>

        <div className="da-actions-row" style={{ justifyContent: "flex-end" }}>
          <SecondaryButton type="button" onClick={onCancel} disabled={submitting}>
            取消
          </SecondaryButton>
          <PrimaryButton type="submit" disabled={submitting}>
            {submitting ? "保存中…" : isEditing ? "保存规则" : "创建触发规则"}
          </PrimaryButton>
        </div>
      </div>
    </form>
  );
}
