import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import { trafficAuditApi, type TrafficAuditPolicyDto } from "../traffic-audit-api";
import { PageHeader } from "../ui";

export function ProjectTrafficPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  const [policy, setPolicy] = useState<TrafficAuditPolicyDto | null>(null);
  const [allowEgress, setAllowEgress] = useState<boolean | null>(null);
  const [envLabel, setEnvLabel] = useState("");
  const [targetsText, setTargetsText] = useState("");
  const [retentionDays, setRetentionDays] = useState("30");
  const [maxAttemptMiB, setMaxAttemptMiB] = useState("64");
  const [policyExpanded, setPolicyExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [policyMsg, setPolicyMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    trafficAuditApi
      .getPolicy(projectId)
      .then((p) => {
        if (cancelled) return;
        setPolicy(p);
        setEnvLabel(p.authorized_scope?.environment_label ?? "");
        setTargetsText((p.authorized_scope?.targets ?? []).join(", "));
        setRetentionDays(String(p.retention_days));
        setMaxAttemptMiB(String(Math.max(1, Math.round(p.max_bytes_per_attempt / (1024 * 1024)))));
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

  const savePolicy = async (patch: Partial<TrafficAuditPolicyDto>) => {
    setSaving(true);
    setPolicyMsg(null);
    try {
      const next = await trafficAuditApi.updatePolicy(projectId, patch);
      setPolicy(next);
      setPolicyMsg("已保存，下一 Job 生效");
    } catch (err) {
      setPolicyMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveFullPolicy = async () => {
    const days = Math.max(1, Math.min(3650, Number(retentionDays) || 30));
    const attemptBytes = Math.max(1024, (Number(maxAttemptMiB) || 64) * 1024 * 1024);
    const targets = targetsText.split(",").map((s) => s.trim()).filter(Boolean);
    await savePolicy({
      retention_days: days,
      max_bytes_per_attempt: attemptBytes,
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
                <span className="ds-pill">保留 {policy.retention_days} 天</span>
                {policyMsg && <span className="ds-surface-meta text-[var(--accent)]">{policyMsg}</span>}
              </div>
              <button
                type="button"
                onClick={() => setPolicyExpanded((v) => !v)}
                className="traffic-btn is-compact"
              >
                {policyExpanded ? "收起配额与范围" : "配额与范围"}
              </button>
            </div>

            {policyExpanded && (
              <div className="ds-surface-body">
                <div className="ds-grid-4">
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
                    <span className="ds-field-label">保留天数</span>
                    <input
                      type="number"
                      min={1}
                      max={3650}
                      value={retentionDays}
                      onChange={(e) => setRetentionDays(e.target.value)}
                      className="theme-input-surface ds-input ds-input-mono"
                    />
                  </label>
                  <label className="ds-field">
                    <span className="ds-field-label">单 Attempt 上限 (MiB)</span>
                    <input
                      type="number"
                      min={1}
                      value={maxAttemptMiB}
                      onChange={(e) => setMaxAttemptMiB(e.target.value)}
                      className="theme-input-surface ds-input ds-input-mono"
                    />
                  </label>
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void saveFullPolicy()}
                    className="ds-primary-btn"
                  >
                    保存策略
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
