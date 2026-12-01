import { useEffect, useState } from "react";
import { api } from "../api.js";

/** #1320：读取项目默认目标环境，供创建任务的环境输入框显示"沿用"。 */
export function useProjectDefault(projectId: string | undefined) {
  const [value, setValue] = useState<{ software?: string; version?: string } | null>(null);
  useEffect(() => {
    setValue(null);
    if (!projectId) return;
    let active = true;
    api.project(projectId)
      .then((project) => { if (active) setValue(project.target_environment ?? null); })
      .catch(() => { if (active) setValue(null); });
    return () => { active = false; };
  }, [projectId]);
  return value;
}
