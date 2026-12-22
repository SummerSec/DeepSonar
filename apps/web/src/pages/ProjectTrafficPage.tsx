import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import {
  trafficAuditApi,
  type TrafficAuditPolicyDto,
  type TrafficAuditPolicyPatch,
} from "../traffic-audit-api";
import { PageHeader } from "../ui";

export function ProjectTrafficPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  const [policy, setPolicy] = useState<TrafficAuditPolicyDto | null>(null);
  const [allowEgress, setAllowEgress] = useState<boolean | null>(null);
  const [envLabel, setEnvLabel] = useState("");
  const [targetsText, setTargetsText] = useState("");
  const [retentionDaysInput, setRetentionDaysInput] = useState("");
  const [policyExpanded, setPolicyExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [policyMsg, setPolicyMsg] = useState<string | null>(null);
  const [policyErr, setPolicyErr] = useState<string | null>(null);

  const syncPolicyDraft = (p: TrafficAuditPolicyDto) => {
    setPolicy(p);
    setEnvLabel(p.authorized_scope?.environment_label ?? "");
    setTargetsText((p.authorized_scope?.targets ?? []).join(", "));
    setRetentionDaysInput(p.retention_days_override !== null ? String(p.retention_days_override) : "");
  };

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    trafficAuditApi
      .getPolicy(projectId)
      .then((p) => {
        if (cancelled) return;
        syncPolicyDraft(p);
      })
      .catch(() => {
        if (!cancelled) setPolicy(null);
      });
    api
      .settings(projectId)
      .then((settings) => {
        if (!cancelled) setAllowEgress(Boolean(settings.effective_rules.allowEgress));
      })
      .catch(() => {
        if (!cancelled) setAllowEgress(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (!projectId) return null;

  const savePolicy = async (patch: TrafficAuditPolicyPatch) => {
    setSaving(true);
    setPolicyMsg(null);
    setPolicyErr(null);
    try {
      const next = await trafficAuditApi.updatePolicy(projectId, patch);
      syncPolicyDraft(next);
      setPolicyMsg("已保存，新采集记录与下一 Job 生效");
    } catch (err) {
      setPolicyErr(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveFullPolicy = async () => {
    const trimmed = retentionDaysInput.trim();
    let parsedRetention: number | null = null;
    if (trimmed !== "") {
      const num = Number(trimmed);
      if (!Number.isInteger(num) || num < 1 || num > 3650) {
        setPolicyErr("项目保留天数须为 1–3650 的整数，或留空继承全局默认");
        return;
      }
      parsedRetention = num;
    }
    const targets = targetsText.split(",").map((s) => s.trim()).filter(Boolean);
    await savePolicy({
      retention_days: parsedRetention,
      authorized_scope: {
        ...(envLabel.trim() ? { environment_label: envLabel.trim() } : {}),
        targets,
      },
    });
  };

  return (
    <div className="traffic-page">
      <div className="traffic-shell">
        <PageHeader title="流量审计" />

        {allowEgress === false && (
          <div role="status" className="ds-inline-warn">
            当前项目默认关闭出网：关闭出网的运行不会接入采集，仅在项目允许出网或单任务覆盖允许出网时生效。
          </div>
        )}

        {policy && (
          <div className="ds-surface">
            <div className={policyExpanded ? "ds-surface-head" : "ds-surface-head border-b-0"}>
              <div className="traffic-policy-controls">
                <label className="ds-check-label text-[13px]">
                  <input
                    type="checkbox"
                    disabled={saving}
                    checked={policy.enabled}
                    onChange={(e) => void savePolicy({ enabled: e.target.checked })}
                  />
                  启用流量审计
                </label>
                <label className="ds-check-label text-[13px]">
                  <input
                    type="checkbox"
                    disabled={saving || !policy.enabled}
                    checked={policy.allow_tls_decryption}
                    onChange={(e) => void savePolicy({ allow_tls_decryption: e.target.checked })}
                  />
                  TLS 解密
                </label>
                <span className="ds-pill">
                  保留 {policy.retention_days} 天（{policy.retention_days_source === "project" ? "项目覆盖" : "继承全局"} · 不限大小）
                </span>
                {policyMsg && <span role="status" className="ds-surface-meta text-[var(--accent)]">{policyMsg}</span>}
                {policyErr && <span role="alert" className="ds-field-error">{policyErr}</span>}
              </div>
              <button
                type="button"
                onClick={() => setPolicyExpanded((v) => !v)}
                className="traffic-btn is-compact"
              >
                {policyExpanded ? "收起保留策略与范围" : "保留策略与范围"}
              </button>
            </div>

            {policyExpanded && (
              <div className="ds-surface-body">
                <div className="ds-grid-3">
                  <label className="ds-field">
                    <span className="ds-field-label">环境标签</span>
                    <input
                      value={envLabel}
                      onChange={(e) => setEnvLabel(e.target.value)}
                      placeholder="如 lab-isolated"
                      className="theme-input-surface ds-input"
                    />
                  </label>
                  <label className="ds-field">
                    <span className="ds-field-label">登记目标</span>
                    <input
                      value={targetsText}
                      onChange={(e) => setTargetsText(e.target.value)}
                      placeholder="127.0.0.1, app.internal"
                      className="theme-input-surface ds-input"
                    />
                  </label>
                  <label className="ds-field">
                    <span className="ds-field-label">项目保留天数（留空继承全局 {policy.global_retention_days} 天）</span>
                    <input
                      type="number"
                      min={1}
                      max={3650}
                      placeholder={`继承全局默认（${policy.global_retention_days} 天）`}
                      value={retentionDaysInput}
                      onChange={(e) => setRetentionDaysInput(e.target.value)}
                      className="theme-input-surface ds-input ds-input-mono"
                    />
                    <span className="ds-field-hint">
                      保留期内无论大小全量保存，到期后自动物理清理；仅影响新采集记录。
                    </span>
                  </label>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {policy.retention_days_source === "project" && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void savePolicy({ retention_days: null })}
                      className="traffic-btn"
                    >
                      恢复继承全局（{policy.global_retention_days} 天）
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void saveFullPolicy()}
                    className="ds-primary-btn"
                  >
                    {saving ? "保存中…" : "保存策略"}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <TrafficAuditExplorer
          scope="project"
          projectId={projectId}
          initialEvidenceId={searchParams.get("evidence")}
        />
      </div>
    </div>
  );
}
