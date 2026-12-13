import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import { trafficAuditApi, type TrafficAuditPolicyDto } from "../traffic-audit-api";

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
      setPolicyMsg("策略已保存（仅对新 Job 生效）");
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
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[16px] font-medium text-zinc-100">项目网络流量证据</h1>
          <p className="mt-0.5 text-[12px] text-zinc-500">
            汇总本项目下全部任务的授权可见流量；无策略行默认关闭，仅在显式授权开启且任务允许出网时生效，可按项目随时关闭。
          </p>
        </div>
        {policy && (
          <div className="theme-surface flex flex-wrap items-center gap-3 rounded-xl px-3 py-2 text-[11px] ring-1 ring-white/[.08]">
            <label className="flex items-center gap-1.5 text-zinc-300">
              <input
                type="checkbox"
                disabled={saving}
                checked={policy.enabled}
                onChange={(e) => void savePolicy({ enabled: e.target.checked })}
              />
              启用流量审计
            </label>
            <label className="flex items-center gap-1.5 text-zinc-300">
              <input
                type="checkbox"
                disabled={saving || !policy.enabled}
                checked={policy.allow_tls_decryption}
                onChange={(e) => void savePolicy({ allow_tls_decryption: e.target.checked })}
              />
              显式授权 TLS 解密
            </label>
            <span className="font-mono text-zinc-500">保留 {policy.retention_days} 天</span>
            <button
              type="button"
              onClick={() => setPolicyExpanded((v) => !v)}
              className="rounded-md bg-white/[.05] px-2 py-0.5 text-zinc-300 hover:bg-white/[.1]"
            >
              {policyExpanded ? "收起配额与范围" : "配额与范围"}
            </button>
            {policyMsg && <span className="text-acc-300">{policyMsg}</span>}
          </div>
        )}
      </div>

      {allowEgress === false && (
        <div
          role="status"
          className="mb-4 rounded-xl bg-amber-500/10 px-4 py-2.5 text-[12px] text-amber-200 ring-1 ring-amber-500/30"
        >
          当前项目默认关闭出网：即使开启流量审计与 TLS 解密，关闭出网的运行也不会接入采集；仅当项目允许出网或单任务显式覆盖允许出网时生效。
        </div>
      )}

      {policy && policyExpanded && (
        <div className="theme-surface mb-4 grid gap-3 rounded-xl p-3.5 text-[12px] ring-1 ring-white/[.08] sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-zinc-500">受管环境标签</span>
            <input value={envLabel} onChange={(e) => setEnvLabel(e.target.value)} placeholder="如 lab-isolated" className="theme-input-surface h-8 rounded-md px-2.5 text-[12px] text-zinc-200" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-zinc-500">登记目标（逗号分隔）</span>
            <input value={targetsText} onChange={(e) => setTargetsText(e.target.value)} placeholder="127.0.0.1, app.internal" className="theme-input-surface h-8 rounded-md px-2.5 text-[12px] text-zinc-200" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-zinc-500">保留天数（1–3650）</span>
            <input value={retentionDays} onChange={(e) => setRetentionDays(e.target.value)} className="theme-input-surface h-8 rounded-md px-2.5 font-mono text-[12px] text-zinc-200" />
          </label>
          <div className="flex items-end gap-2">
            <label className="flex flex-1 flex-col gap-1">
              <span className="text-[11px] text-zinc-500">单 Attempt 上限 (MiB)</span>
              <input value={maxAttemptMiB} onChange={(e) => setMaxAttemptMiB(e.target.value)} className="theme-input-surface h-8 rounded-md px-2.5 font-mono text-[12px] text-zinc-200" />
            </label>
            <button
              type="button"
              disabled={saving}
              onClick={() => void saveFullPolicy()}
              className="h-8 rounded-md bg-white/[.08] px-3 text-[11px] text-zinc-100 hover:bg-white/[.14] disabled:opacity-50"
            >
              保存策略
            </button>
          </div>
        </div>
      )}

      <TrafficAuditExplorer
        scope="project"
        projectId={projectId}
        initialEvidenceId={searchParams.get("evidence")}
      />
    </div>
  );
}
