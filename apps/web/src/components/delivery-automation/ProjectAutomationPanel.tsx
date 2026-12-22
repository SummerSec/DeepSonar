import {
  AlarmClock,
  ArrowRight,
  Ban,
  CircleCheck,
  RotateCw,
  ShieldAlert,
  Trash,
  Workflow,
  WorkflowPlus,
  Zap,
} from "kubai-icons-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type {
  AutomationReceiptOutcome,
  CreateAutomationRuleBody,
  PatchAutomationRuleBody,
} from "@deepsonar/shared-types";
import {
  deliveryAutomationApi,
  type AutomationReceiptItem,
  type AutomationRuleItem,
} from "../../delivery-automation-api";
import { FeedbackNotice } from "../../FeedbackNotice";
import { SearchableSelect } from "../../SearchableSelect";
import { useConfirmDialog } from "../ConfirmDialog";
import { FilterBar } from "../FilterBar";
import { useOperationFeedback } from "../../use-operation-feedback";
import { EmptyState, PageSkeleton, PrimaryButton, SecondaryButton } from "../../ui";
import {
  RECEIPT_OUTCOME_META,
  RECEIPT_OUTCOME_OPTIONS,
  TRIGGER_KIND_LABELS,
  WORK_DEDUPE_LABELS,
  formatShortTimestamp,
  isAccessDeniedError,
} from "./delivery-automation-model";
import { ProjectAutomationRuleForm } from "./ProjectAutomationRuleForm";
import { eventText, nextTime, scheduleText, taskLabel } from "./rule-editor";

interface ProjectAutomationPanelProps {
  projectId: string;
  projectActive?: boolean;
}

export function ProjectAutomationPanel(props: ProjectAutomationPanelProps) {
  return <AutomationPanel key={props.projectId} {...props} />;
}

function AutomationPanel({
  projectId,
  projectActive = true,
}: ProjectAutomationPanelProps) {
  const { message, kind, flash, clear } = useOperationFeedback();
  const confirm = useConfirmDialog();

  const [rules, setRules] = useState<AutomationRuleItem[] | null>(null);
  const [receipts, setReceipts] = useState<AutomationReceiptItem[]>([]);
  const [receiptsTruncated, setReceiptsTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);

  const [composerOpen, setComposerOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AutomationRuleItem | null>(null);
  const [submittingForm, setSubmittingForm] = useState(false);

  const [manualRuleId, setManualRuleId] = useState<string | null>(null);
  const [manualReason, setManualReason] = useState("");
  const [manualVersion, setManualVersion] = useState("");
  const [manualSubmitting, setManualSubmitting] = useState(false);

  const [receiptRuleFilter, setReceiptRuleFilter] = useState("");
  const [receiptOutcomeFilter, setReceiptOutcomeFilter] = useState<AutomationReceiptOutcome | "">("");

  const receiptAnchor = useRef<HTMLDivElement>(null);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (isRefresh = false) => {
    const seq = ++seqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);

    try {
      const [rulesRes, receiptsRes] = await Promise.all([
        deliveryAutomationApi.listRules(projectId, controller.signal),
        deliveryAutomationApi.listReceipts(
          projectId,
          {
            rule_id: receiptRuleFilter || undefined,
            outcome: receiptOutcomeFilter || undefined,
            limit: 60,
          },
          controller.signal,
        ),
      ]);
      if (seq !== seqRef.current) return;
      setAccessDenied(false);
      setRules(rulesRes.items);
      setReceipts(receiptsRes.items);
      setReceiptsTruncated(receiptsRes.truncated);
    } catch (err) {
      if (seq !== seqRef.current) return;
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (isAccessDeniedError(err)) {
        setRules(null);
        setReceipts([]);
        setAccessDenied(true);
        setError(err instanceof Error ? err.message : "无权访问本项目的触发规则");
      } else {
        setError(err instanceof Error ? err.message : "加载触发规则失败");
      }
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [projectId, receiptRuleFilter, receiptOutcomeFilter]);

  useEffect(() => {
    void load(rules !== null);
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  const ruleFilterOptions = useMemo(
    () => (rules ?? []).map((r) => ({ value: r.id, label: r.name })),
    [rules],
  );

  const stats = useMemo(() => {
    const list = rules ?? [];
    return {
      enabled: list.filter((r) => r.enabled).length,
      total: list.length,
      created: list.reduce((sum, r) => sum + r.stats.created, 0),
      deduplicated: list.reduce((sum, r) => sum + r.stats.deduplicated, 0),
      skippedOrBlocked: list.reduce((sum, r) => sum + r.stats.skipped + r.stats.blocked, 0),
    };
  }, [rules]);

  const handleSaveRule = async (
    payload: CreateAutomationRuleBody | PatchAutomationRuleBody,
    editingId: string | null,
  ) => {
    setSubmittingForm(true);
    try {
      if (editingId) {
        await deliveryAutomationApi.updateRule(projectId, editingId, payload as PatchAutomationRuleBody);
        flash("触发规则已更新");
      } else {
        await deliveryAutomationApi.createRule(projectId, payload as CreateAutomationRuleBody);
        flash("触发规则已创建并启用");
      }
      setComposerOpen(false);
      setEditingRule(null);
      await load(true);
    } finally {
      setSubmittingForm(false);
    }
  };

  const handleToggleEnabled = async (rule: AutomationRuleItem) => {
    try {
      const updated = await deliveryAutomationApi.updateRule(projectId, rule.id, { enabled: !rule.enabled });
      setRules((prev) => (prev ?? []).map((item) => (item.id === rule.id ? updated : item)));
      flash(updated.enabled ? `已启用规则「${rule.name}」` : `已停用规则「${rule.name}」`);
    } catch (err) {
      flash(`切换状态失败：${err instanceof Error ? err.message : err}`, "error");
    }
  };

  const handleDeleteRule = async (rule: AutomationRuleItem) => {
    const ok = await confirm({
      title: `删除触发规则「${rule.name}」？`,
      description: "删除后不再按该规则自动派单；历史不可变触发回执与已创建任务都会完整保留。",
      confirmLabel: "删除规则",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await deliveryAutomationApi.deleteRule(projectId, rule.id);
      flash(`已删除规则「${rule.name}」，历史回执已保留`);
      await load(true);
    } catch (err) {
      flash(`删除失败：${err instanceof Error ? err.message : err}`, "error");
    }
  };

  const handleManualSubmit = async (rule: AutomationRuleItem) => {
    if (!manualReason.trim()) {
      flash("请填写人工放行原因", "error");
      return;
    }
    setManualSubmitting(true);
    try {
      const res = await deliveryAutomationApi.triggerManual(projectId, rule.id, {
        reason: manualReason.trim(),
        ...(manualVersion.trim() ? { target_version: manualVersion.trim() } : {}),
      });
      if (res.receipt.outcome === "created") {
        flash(`人工放行成功（序号 #${res.receipt.manual_override_seq}），已创建新任务`);
      } else {
        flash(
          `人工放行未建单（${RECEIPT_OUTCOME_META[res.receipt.outcome].label}）：${res.receipt.reason_detail ?? res.receipt.reason_code ?? ""}`,
          "warn",
        );
      }
      setManualRuleId(null);
      setManualReason("");
      setManualVersion("");
      await load(true);
    } catch (err) {
      flash(`人工放行失败：${err instanceof Error ? err.message : err}`, "error");
    } finally {
      setManualSubmitting(false);
    }
  };

  if (accessDenied) {
    return (
      <section className="ds-surface p-6" role="alert">
        <div className="flex items-start gap-3">
          <ShieldAlert size={20} trigger="none" />
          <div className="da-stack" style={{ gap: 6 }}>
            <h2 className="da-surface-title">无权查看触发规则</h2>
            <p className="da-surface-subtitle">{error}</p>
          </div>
        </div>
      </section>
    );
  }

  if (loading && !rules) {
    return (
      <div role="status" aria-label="正在加载项目自动触发规则">
        <PageSkeleton rows={4} />
      </div>
    );
  }

  if (!rules && error) {
    return (
      <section className="ds-surface p-6" role="alert">
        <div className="da-stack" style={{ gap: 12 }}>
          <h2 className="da-surface-title">加载触发规则失败</h2>
          <p className="da-surface-subtitle">{error}</p>
          <div>
            <SecondaryButton onClick={() => void load(false)}>重试加载</SecondaryButton>
          </div>
        </div>
      </section>
    );
  }

  if (composerOpen) return (
    <ProjectAutomationRuleForm
      projectId={projectId}
      initialRule={editingRule}
      submitting={submittingForm}
      onCancel={() => {
        setComposerOpen(false);
        setEditingRule(null);
      }}
      onSubmit={handleSaveRule}
    />
  );

  const ruleList = rules ?? [];
  const hasReceiptFilters = Boolean(receiptRuleFilter || receiptOutcomeFilter);

  return (
    <div className="da-stack">
      <FeedbackNotice message={message} kind={kind} onDismiss={clear} />

      {error && rules && (
        <div className="da-alert-banner" role="alert">
          <span>刷新失败，已保留上一份有效规则列表：{error}</span>
          <button type="button" className="da-link-btn" onClick={() => void load(true)}>
            <RotateCw size={14} trigger="auto" />
            重新刷新
          </button>
        </div>
      )}

      <section className="da-kpi-grid" aria-label="触发规则统计">
        <div className="da-kpi-cell">
          <span className="da-kpi-label">启用中规则</span>
          <strong className="da-kpi-value" data-tone="accent">
            {stats.enabled} / {stats.total}
          </strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">累计自动建单</span>
          <strong className="da-kpi-value" data-tone="ok">{stats.created}</strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">去重复用次数</span>
          <strong className="da-kpi-value">{stats.deduplicated}</strong>
        </div>
        <div className="da-kpi-cell">
          <span className="da-kpi-label">跳过与阻断</span>
          <strong className="da-kpi-value" data-tone={stats.skippedOrBlocked > 0 ? "warn" : undefined}>
            {stats.skippedOrBlocked}
          </strong>
        </div>
      </section>

      <section className="ds-surface" aria-label="服务端触发规则列表">
        <div className="da-surface-header">
          <div className="da-surface-heading">
            <h2 className="da-surface-title">服务端触发规则</h2>
          </div>
          <div className="da-actions-row">
            <Link to={`/projects/${projectId}/findings?panel=summary`} className="da-link-btn">
              查看交付核对
              <ArrowRight size={14} trigger="auto" />
            </Link>
            <button
              type="button"
              className="da-link-btn"
              onClick={() => void load(true)}
              disabled={refreshing}
            >
              <RotateCw size={14} trigger="auto" />
              {refreshing ? "刷新中…" : "刷新"}
            </button>
            {projectActive && (
              <PrimaryButton
                onClick={() => {
                  setEditingRule(null);
                  setComposerOpen(true);
                }}
              >
                <WorkflowPlus size={15} trigger="auto" />
                新建触发规则
              </PrimaryButton>
            )}
          </div>
        </div>

        {ruleList.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="尚未配置服务端触发规则"
              hint="设置定时执行或事件触发，规则由服务端运行。"
              action={
                projectActive && (
                  <PrimaryButton
                    onClick={() => {
                      setEditingRule(null);
                      setComposerOpen(true);
                    }}
                  >
                    新建第一条触发规则
                  </PrimaryButton>
                )
              }
            />
          </div>
        ) : (
          <div className="da-list">
            {ruleList.map((rule) => (
              <article key={rule.id} className="da-row" aria-label={`触发规则：${rule.name}`}>
                <div className="da-row-top">
                  <div className="da-row-title-wrap">
                    <div className="da-actions-row">
                      {rule.trigger_kind === "schedule"
                        ? <AlarmClock size={16} trigger="none" />
                        : <Zap size={16} trigger="none" />}
                      <strong className="da-surface-title" style={{ fontSize: 14 }}>
                        {rule.name}
                      </strong>
                      <span className="da-badge" data-tone={rule.enabled ? "ok" : "muted"}>
                        {rule.enabled ? "已启用" : "已停用"}
                      </span>
                      <span className="da-badge" data-tone="info">
                        {WORK_DEDUPE_LABELS[rule.work_dedupe_mode]}
                      </span>
                      <span className="da-badge" data-tone="muted">
                        {rule.allow_automation_chain ? `允许级联 ≤${rule.max_chain_depth} 层` : "禁止自动级联"}
                      </span>
                    </div>
                    <div className="ar-summary">
                      {rule.trigger_kind === "schedule"
                        ? scheduleText(rule.cron_expr ?? "", rule.timezone ?? "Asia/Shanghai")
                        : rule.event_type && eventText(rule.event_type, rule.event_filter)}
                      {" · 尝试创建" + taskLabel(rule.template)}
                    </div>
                    {rule.description && <p className="da-surface-subtitle">{rule.description}</p>}
                    {rule.trigger_kind === "schedule" && <div className="da-row-meta">
                      {rule.enabled && <span>下次触发 {nextTime(rule) ?? "暂未确定"} {rule.timezone}</span>}
                      <span>允许延迟 {rule.misfire_grace_seconds} 秒</span>
                    </div>}
                    <div className="da-row-meta">
                      累计已创建 {rule.stats.created} · 去重 {rule.stats.deduplicated} · 跳过 {rule.stats.skipped} · 受阻或失败 {rule.stats.blocked}
                    </div>
                  </div>

                  <div className="da-actions-row">
                    <button type="button" className="da-link-btn" onClick={() => {
                      setReceiptRuleFilter(rule.id);
                      setReceiptOutcomeFilter("");
                      receiptAnchor.current?.focus();
                      receiptAnchor.current?.scrollIntoView?.({ block: "start" });
                    }}>查看记录</button>
                    <button
                      type="button"
                      className="da-link-btn"
                      onClick={() => void handleToggleEnabled(rule)}
                    >
                      {rule.enabled ? <Ban size={14} trigger="auto" /> : <CircleCheck size={14} trigger="auto" />}
                      {rule.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="da-link-btn"
                      onClick={() => {
                        setEditingRule(rule);
                        setComposerOpen(true);
                      }}
                    >
                      编辑
                    </button>
                    <details className="ar-more">
                      <summary className="da-link-btn">更多</summary>
                      <button
                        type="button"
                        className="da-link-btn"
                        onClick={() => {
                          setManualRuleId((curr) => (curr === rule.id ? null : rule.id));
                          setManualReason("");
                          setManualVersion("");
                        }}
                      >
                        <Workflow size={14} trigger="auto" />
                        手动放行
                      </button>
                      <button
                        type="button"
                        className="da-link-btn"
                        data-tone="danger"
                        onClick={() => void handleDeleteRule(rule)}
                      >
                        <Trash size={14} trigger="auto" />
                        删除
                      </button>
                    </details>
                  </div>
                </div>

                {manualRuleId === rule.id && (
                  <div className="da-inline-trigger" role="region" aria-label={`手动放行规则 ${rule.name}`}>
                    <span className="da-surface-subtitle">
                      人工显式放行会生成递增放行序号的独立回执，绝不修改或删除历史回执。
                    </span>
                    <div className="da-form-grid">
                      <div className="da-field">
                        <label className="da-field-label" htmlFor={`da-manual-reason-${rule.id}`}>
                          放行原因（必填）
                        </label>
                        <input
                          id={`da-manual-reason-${rule.id}`}
                          className="da-input"
                          value={manualReason}
                          onChange={(e) => setManualReason(e.target.value)}
                          placeholder="例如：上次沙箱瞬态故障后人工复核重跑"
                        />
                      </div>
                      <div className="da-field">
                        <label className="da-field-label" htmlFor={`da-manual-ver-${rule.id}`}>
                          覆盖基线版本（可选）
                        </label>
                        <input
                          id={`da-manual-ver-${rule.id}`}
                          className="da-input da-mono"
                          value={manualVersion}
                          onChange={(e) => setManualVersion(e.target.value)}
                          placeholder="留空沿用规则模板版本"
                        />
                      </div>
                    </div>
                    <div className="da-actions-row" style={{ justifyContent: "flex-end" }}>
                      <SecondaryButton
                        type="button"
                        onClick={() => setManualRuleId(null)}
                        disabled={manualSubmitting}
                      >
                        取消
                      </SecondaryButton>
                      <PrimaryButton
                        type="button"
                        onClick={() => void handleManualSubmit(rule)}
                        disabled={manualSubmitting}
                      >
                        {manualSubmitting ? "执行中…" : "确认放行重跑"}
                      </PrimaryButton>
                    </div>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 不可变触发回执流水 */}
      <div tabIndex={-1} ref={receiptAnchor} aria-label="查看触发记录" role="region">
        <FilterBar
          label="触发回执筛选"
          summary={
            receiptsTruncated
              ? `展示最近 ${receipts.length} 条不可变回执（已截断）`
              : `共 ${receipts.length} 条不可变触发回执`
          }
          onClear={
            hasReceiptFilters
              ? () => {
                  setReceiptRuleFilter("");
                  setReceiptOutcomeFilter("");
                }
              : undefined
          }
        >
          <SearchableSelect
            label="按规则筛选"
            placeholder="全部规则"
            value={receiptRuleFilter}
            onChange={setReceiptRuleFilter}
            options={ruleFilterOptions}
            clearable
            searchable={ruleFilterOptions.length > 6}
            emptyText="暂无规则"
          />
          <SearchableSelect
            label="回执结果"
            placeholder="全部结果"
            value={receiptOutcomeFilter}
            onChange={(v) => setReceiptOutcomeFilter(v as AutomationReceiptOutcome | "")}
            options={RECEIPT_OUTCOME_OPTIONS}
            clearable
            searchable={false}
          />
        </FilterBar>
      </div>

      <section className="ds-surface" aria-label="不可变触发回执记录">
        <div className="da-surface-header">
          <div className="da-surface-heading">
            <h2 className="da-surface-title">不可变触发回执</h2>
            <p className="da-surface-subtitle">
              完整记录建单、跨规则去重复用、缺材料跳过、循环阻断、错过槽位与人工放行轨迹。
            </p>
          </div>
        </div>
        {receipts.length === 0 ? (
          <div className="p-6">
            <EmptyState
              title="暂无触发回执"
              hint="周期到点、监听事件到达或人工放行后，所有评估结果会按时间倒序展示。"
            />
          </div>
        ) : (
          <div className="da-list">
            {receipts.map((receipt) => {
              const meta = RECEIPT_OUTCOME_META[receipt.outcome];
              return (
                <div key={receipt.id} className="da-row">
                  <div className="da-row-top">
                    <div className="da-row-title-wrap">
                      <div className="da-actions-row">
                        <span className="da-badge" data-tone={meta.tone}>{meta.label}</span>
                        <span className="da-badge" data-tone="muted">
                          {TRIGGER_KIND_LABELS[receipt.trigger_kind]}
                        </span>
                        <strong style={{ fontSize: 13 }}>{receipt.rule_name_snapshot}</strong>
                        {receipt.manual_override_seq > 0 && (
                          <span className="da-badge" data-tone="accent">
                            放行序号 #{receipt.manual_override_seq}
                          </span>
                        )}
                      </div>
                      <div className="da-row-meta">
                        <span>{formatShortTimestamp(receipt.created_at)}</span>
                        {receipt.delivery_batch && <span className="da-mono">批次 {receipt.delivery_batch}</span>}
                        {receipt.object_key && <span className="da-mono">对象 {receipt.object_key}</span>}
                        {receipt.target_version && <span className="da-mono">版本 {receipt.target_version}</span>}
                        {receipt.check_item_key && <span className="da-mono">核对项 {receipt.check_item_key}</span>}
                      </div>
                      {receipt.reason_detail && (
                        <span className="da-surface-subtitle">{receipt.reason_detail}</span>
                      )}
                      {receipt.manual_override_reason && (
                        <span className="da-surface-subtitle">放行说明：{receipt.manual_override_reason}</span>
                      )}
                    </div>
                    {receipt.canvas_id && (
                      <Link
                        to={`/projects/${receipt.project_id}/tasks/${receipt.canvas_id}`}
                        className="da-link-btn"
                      >
                        {receipt.outcome === "deduplicated" ? "查看复用任务" : "查看已建任务"}
                        <ArrowRight size={14} trigger="auto" />
                      </Link>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
