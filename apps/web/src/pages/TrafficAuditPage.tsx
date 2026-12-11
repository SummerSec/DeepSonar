import { useSearchParams } from "react-router-dom";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";

export function TrafficAuditPage() {
  const [searchParams] = useSearchParams();
  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mb-4">
        <h1 className="text-[16px] font-medium text-zinc-100">全局流量审计</h1>
        <p className="mt-0.5 text-[12px] text-zinc-500">
          在已授权项目范围内跨项目与任务检索网络流量证据；列表、搜索、计数与详情沿用同一项目权限边界。
        </p>
      </div>
      <TrafficAuditExplorer
        scope="global"
        initialEvidenceId={searchParams.get("evidence")}
      />
    </div>
  );
}
