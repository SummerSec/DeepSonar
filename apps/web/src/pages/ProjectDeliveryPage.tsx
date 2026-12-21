import { useParams, useSearchParams } from "react-router-dom";
import {
  PROJECT_DELIVERY_TITLE,
  readProjectDeliveryPanel,
  writeProjectDeliveryPanel,
  type ProjectDeliveryPanel,
} from "../findings-risk-desk";
import { PageHeader } from "../ui";
import { FindingsPage } from "./FindingsPage";
import { ProjectReportsPage } from "./ProjectReportsPage";
import { ProjectDeliverySummaryPanel } from "../components/delivery-automation/ProjectDeliverySummaryPanel";

const PANELS: { id: ProjectDeliveryPanel; label: string; caption: string }[] = [
  { id: "risk", label: "风险", caption: "发现列表与汇总" },
  { id: "reports", label: "报告", caption: "交付物与生成状态" },
  { id: "summary", label: "交付核对", caption: "基线版本核对、独立判据与共同阻塞" },
];

/** 项目级风险发现 + 报告聚合的统一交付台（#561）。 */
export function ProjectDeliveryPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const panel = readProjectDeliveryPanel(searchParams);

  if (!projectId) return null;

  const setPanel = (next: ProjectDeliveryPanel) => {
    setSearchParams(writeProjectDeliveryPanel(searchParams, next), { replace: true });
  };

  return (
    <div className="page-scroll">
      <PageHeader title={PROJECT_DELIVERY_TITLE} />
      <nav
        className="ds-segmented mb-5 max-w-full overflow-x-auto [scrollbar-width:none]"
        role="tablist"
        aria-label="报告分区"
      >
        {PANELS.map((item) => {
          const active = panel === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              title={item.caption}
              onClick={() => setPanel(item.id)}
              className="ds-segmented-btn"
            >
              {item.label}
            </button>
          );
        })}
      </nav>
      {panel === "reports" ? (
        <ProjectReportsPage embedded />
      ) : panel === "summary" ? (
        <ProjectDeliverySummaryPanel projectId={projectId} />
      ) : (
        <FindingsPage scope="project" hidePageChrome />
      )}
    </div>
  );
}
