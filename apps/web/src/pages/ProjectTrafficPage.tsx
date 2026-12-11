import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import { trafficAuditApi, type TrafficAuditPolicyDto } from "../traffic-audit-api";

export function ProjectTrafficPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  const [policy, setPolicy] = useState<TrafficAuditPolicyDto | null>(null);
  const [saving, setSaving] = useState(false);
  const [policyMsg, setPolicyMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!projectId) return;
    trafficAuditApi.getPolicy(projectId).then(setPolicy).catch(() => setPolicy(null));
  }, [projectId]);

  if (!projectId) return null;

  const updatePolicy = async (patch: Partial<TrafficAuditPolicyDto>) => {
    setSaving(true);
    setPolicyMsg(null);
    try {
      const next = await trafficAuditApi.updatePolicy(projectId, patch);
      setPolicy(next);
      setPolicyMsg("策略已更新（仅对新 Job 生效）");
    } catch (err) {
      setPolicyMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[16px] font-medium text-zinc-100">项目网络流量证据</h1>
          <p className="mt-0.5 text-[12px] text-zinc-500">
            汇总本项目下全部任务的授权可见流量；仅登记审计范围不会自动开启 TLS 解密。
          </p>
        </div>
        {policy && (
          <div className="flex flex-wrap items-center gap-3 rounded-xl bg-white/[.03] px-3 py-2 text-[11px] ring-1 ring-white/[.08]">
            <label className="flex items-center gap-1.5 text-zinc-300">
              <input
                type="checkbox"
                disabled={saving}
                checked={policy.enabled}
                onChange={(e) => void updatePolicy({ enabled: e.target.checked })}
              />
              启用流量审计
            </label>
            <label className="flex items-center gap-1.5 text-zinc-300">
              <input
                type="checkbox"
                disabled={saving || !policy.enabled}
                checked={policy.allow_tls_decryption}
                onChange={(e) => void updatePolicy({ allow_tls_decryption: e.target.checked })}
              />
              显式授权 TLS 解密
            </label>
            <span className="font-mono text-zinc-500">保留 {policy.retention_days} 天</span>
            {policyMsg && <span className="text-acc-300">{policyMsg}</span>}
          </div>
        )}
      </div>
      <TrafficAuditExplorer
        scope="project"
        projectId={projectId}
        initialEvidenceId={searchParams.get("evidence")}
      />
    </div>
  );
}
