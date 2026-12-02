import { useEffect, useState } from "react";
import { api } from "../api.js";

export type ProjectDefaultState =
  | { state: "loading" }
  | { state: "default"; value: { software?: string; version?: string } }
  | { state: "absent" }
  | { state: "unavailable" };

/**
 * #1320：读取项目默认目标环境。
 * 三态分开：读取中 / 有默认 / 确实没配置 / 读取失败——不能把"没读回来"说成"没有默认"。
 * 切换项目时立即作废旧值，不让 B 页短暂显示 A 的默认。
 */
export function useProjectDefault(projectId: string | undefined): ProjectDefaultState {
  const [loaded, setLoaded] = useState<{ projectId?: string; result: ProjectDefaultState }>({ result: { state: "loading" } });
  useEffect(() => {
    if (!projectId) { setLoaded({ result: { state: "absent" } }); return; }
    let active = true;
    setLoaded({ projectId, result: { state: "loading" } });
    api.project(projectId)
      .then((project) => {
        const raw = project?.target_environment ?? null;
        const software = typeof raw?.software === "string" ? raw.software.trim() : "";
        const version = typeof raw?.version === "string" ? raw.version.trim() : "";
        if (!active) return;
        const value = software || version
          ? { ...(software ? { software } : {}), ...(version ? { version } : {}) }
          : null;
        setLoaded({ projectId, result: value ? { state: "default", value } : { state: "absent" } });
      })
      .catch(() => { if (active) setLoaded({ projectId, result: { state: "unavailable" } }); });
    return () => { active = false; };
  }, [projectId]);
  // 渲染期就校验 id：切换后的第一帧不会沿用上一个项目的结论。
  return loaded.projectId === projectId ? loaded.result : { state: projectId ? "loading" : "absent" };
}
