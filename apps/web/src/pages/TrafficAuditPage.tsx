import { useSearchParams } from "react-router-dom";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import { PageHeader } from "../ui";

export function TrafficAuditPage() {
  const [searchParams] = useSearchParams();
  return (
    <div className="traffic-page">
      <div className="traffic-shell">
        <PageHeader title="流量审计" />
        <TrafficAuditExplorer
          scope="global"
          initialEvidenceId={searchParams.get("evidence")}
        />
      </div>
    </div>
  );
}
