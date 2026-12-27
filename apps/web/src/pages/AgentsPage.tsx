import { SettingsPanel } from "../SettingsPanel";
import { PageHeader } from "../ui";

/** Agent 能力定义：单屏主从工作台（角色目录 / 平台工具 / 指令 / 模块 / 权限矩阵）。 */
export function AgentsPage() {
  return (
    <div className="agents-page flex h-full min-h-0 flex-col overflow-hidden">
      <div className="agents-page-header ds-settings-page-head shrink-0">
        <PageHeader title="Agent 管理" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden [&_.settings-content]:flex [&_.settings-content]:min-h-0 [&_.settings-content]:flex-1 [&_.settings-content]:flex-col [&_.settings-content]:overflow-hidden [&_.settings-content]:py-0 [&_.settings-panel]:h-full [&_.settings-panel]:min-h-0">
        <SettingsPanel projectId={null} variant="page" globalSection="agents" />
      </div>
    </div>
  );
}
