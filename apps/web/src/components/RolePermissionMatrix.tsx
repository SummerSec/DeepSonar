import {
  ALL_PLATFORM_TOOLS,
  allowedPlatformTools,
  requiredPlatformTools,
  resolvePlatformTools,
  type PlatformToolName,
} from "@deepsonar/shared-types";
import { Ban, CircleCheck, Lock, Search } from "kubai-icons-react";
import { useMemo, useState } from "react";
import type { ProjectRole, RoleConfigView } from "../api";
import { PLATFORM_TOOL_GROUPS, PLATFORM_TOOL_META } from "../platform-tool-groups";

type MatrixCellState = "required" | "enabled" | "disabled" | "unavailable";

function cellStateFor(
  role: ProjectRole,
  tool: PlatformToolName,
  cfg: RoleConfigView | null,
): MatrixCellState {
  const allowed = new Set(allowedPlatformTools(role.name, role.kind));
  if (!allowed.has(tool)) return "unavailable";
  const required = new Set(requiredPlatformTools(role.kind));
  if (required.has(tool)) return "required";
  const enabled = new Set(resolvePlatformTools(role.name, role.kind, cfg?.platform_tools_json ?? {}));
  return enabled.has(tool) ? "enabled" : "disabled";
}

export interface RolePermissionMatrixProps {
  roles: ProjectRole[];
  getConfig: (roleId: string) => RoleConfigView | null;
  onSelectRole: (roleId: string) => void;
}

export function RolePermissionMatrix({
  roles,
  getConfig,
  onSelectRole,
}: RolePermissionMatrixProps) {
  const [matrixQuery, setMatrixQuery] = useState("");
  const [matrixOnlyDiff, setMatrixOnlyDiff] = useState(false);

  const matrixGroups = useMemo(() => {
    const needle = matrixQuery.trim().toLowerCase();
    const groups = [];
    for (const group of PLATFORM_TOOL_GROUPS) {
      const tools = ALL_PLATFORM_TOOLS.filter((tool) => {
        if (PLATFORM_TOOL_META[tool].group !== group.id) return false;
        if (needle) {
          const meta = PLATFORM_TOOL_META[tool];
          if (!`${tool} ${meta.title} ${meta.summary} ${group.label}`.toLowerCase().includes(needle)) return false;
        }
        if (matrixOnlyDiff && roles.length > 1) {
          const states = new Set(roles.map((role) => cellStateFor(role, tool, getConfig(role.id))));
          if (states.size <= 1) return false;
        }
        return true;
      });
      if (tools.length > 0) groups.push({ group, tools });
    }
    return groups;
  }, [matrixQuery, matrixOnlyDiff, roles, getConfig]);

  return (
    <div className="rw-matrix-pane" aria-label="跨角色权限矩阵">
      <div className="rw-matrix-toolbar">
        <div className="rw-search-box">
          <Search size={14} trigger="none" />
          <input
            type="search"
            value={matrixQuery}
            onChange={(event) => setMatrixQuery(event.target.value)}
            placeholder="筛选工具名、中文名或能力域"
            aria-label="筛选权限矩阵工具"
          />
        </div>
        <label className="rw-check-pill">
          <input
            type="checkbox"
            checked={matrixOnlyDiff}
            onChange={(event) => setMatrixOnlyDiff(event.target.checked)}
          />
          <span>仅看存在差异</span>
        </label>
        <div className="rw-matrix-legend" aria-label="图例">
          <span><CircleCheck size={13} trigger="none" /> 启用</span>
          <span><Lock size={12} trigger="none" /> 必需</span>
          <span><Ban size={12} trigger="none" /> 关闭</span>
          <span>— 不可用</span>
        </div>
      </div>

      <div className="rw-matrix-scroll">
        <table className="rw-matrix-table">
          <thead>
            <tr>
              <th className="rw-matrix-sticky-col">平台工具</th>
              {roles.map((role) => (
                <th key={role.id}>
                  <button
                    type="button"
                    className={`rw-matrix-role-btn is-kind-${role.kind}`}
                    onClick={() => onSelectRole(role.id)}
                  >
                    <span>{role.title || role.name}</span>
                    <code>{role.name}</code>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrixGroups.map(({ group, tools }) => (
              <MatrixGroupRows
                key={group.id}
                groupLabel={group.label}
                tools={tools}
                roles={roles}
                getConfig={getConfig}
              />
            ))}
            {matrixGroups.length === 0 && (
              <tr>
                <td colSpan={roles.length + 1} className="rw-matrix-empty">
                  没有匹配的平台工具。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MatrixGroupRows({
  groupLabel,
  tools,
  roles,
  getConfig,
}: {
  groupLabel: string;
  tools: PlatformToolName[];
  roles: ProjectRole[];
  getConfig: (roleId: string) => RoleConfigView | null;
}) {
  return (
    <>
      <tr className="rw-matrix-group-row">
        <td colSpan={roles.length + 1}>{groupLabel}</td>
      </tr>
      {tools.map((tool) => {
        const meta = PLATFORM_TOOL_META[tool];
        return (
          <tr key={tool}>
            <th scope="row" className="rw-matrix-sticky-col" title={tool}>
              <div className="rw-matrix-tool-name">{meta.title}</div>
            </th>
            {roles.map((role) => {
              const state = cellStateFor(role, tool, getConfig(role.id));
              return (
                <td key={role.id} className={`rw-matrix-cell is-${state}`}>
                  {state === "required" ? (
                    <span className="rw-matrix-state" title="终态必需">
                      <Lock size={13} trigger="none" />
                    </span>
                  ) : state === "enabled" ? (
                    <span className="rw-matrix-state" title="已启用">
                      <CircleCheck size={14} trigger="none" />
                    </span>
                  ) : state === "disabled" ? (
                    <span className="rw-matrix-state" title="已关闭">
                      <Ban size={13} trigger="none" />
                    </span>
                  ) : (
                    <span className="rw-matrix-state" title="角色不可用">—</span>
                  )}
                </td>
              );
            })}
          </tr>
        );
      })}
    </>
  );
}
