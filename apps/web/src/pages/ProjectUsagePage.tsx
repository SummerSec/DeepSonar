import { useParams, useSearchParams } from "react-router-dom";
import { UsageLedgerBoard } from "../UsageLedgerBoard";

/** 项目账本：复用看板，不再作为任务工作台顶部的独立区块。 */
export function ProjectUsagePage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams] = useSearchParams();
  if (!projectId) return null;
  const defaultView = searchParams.get("view") === "summary-audit" ? "summary-audit" : "usage";
  return (
    <div className="page-scroll">
      <UsageLedgerBoard scope="project" projectId={projectId} defaultView={defaultView} />
    </div>
  );
}
