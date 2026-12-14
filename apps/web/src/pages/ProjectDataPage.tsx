import { useParams } from "react-router-dom";
import { TransferPanel } from "../TransferPanel";
import { PageHeader } from "../ui";

/**
 * 项目数据模块：本项目的 .deepsonarpack 导入/导出。
 * 平台级配置请到「配置中心与调度」。
 */
export function ProjectDataPage() {
  const { projectId } = useParams<{ projectId: string }>();
  if (!projectId) return null;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="ds-settings-page-head">
        <PageHeader title="项目数据" />
      </div>
      <div className="ds-settings-page-body min-h-0 flex-1 overflow-y-auto pb-10">
        <TransferPanel projectId={projectId} scope="project" />
      </div>
    </div>
  );
}
