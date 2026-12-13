import { useSearchParams } from "react-router-dom";
import { TrafficAuditExplorer } from "../components/TrafficAuditExplorer";
import { PageHeader } from "../ui";

export function TrafficAuditPage() {
  const [searchParams] = useSearchParams();
  return (
    <div className="page-scroll">
      <PageHeader title="审计" />
      <TrafficAuditExplorer
        scope="global"
        initialEvidenceId={searchParams.get("evidence")}
      />
    </div>
  );
}
