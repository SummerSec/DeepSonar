import type { ProjectDefaultState } from "./use-project-default.js";

/**
 * #1320：创建任务时的可选目标环境（软件 + 版本）。
 * 单独成文件是为了不把 TasksPage 撑过文件体量棘轮；语义上只是两个受控输入。
 */
export interface TaskEnvironmentFieldsProps {
  /** #1320：项目默认环境的三态；留空时创建任务会沿用它。 */
  projectDefault?: ProjectDefaultState;
  software: string;
  version: string;
  onSoftware: (value: string) => void;
  onVersion: (value: string) => void;
  disabled?: boolean;
}

function environmentHint(
  software: string,
  version: string,
  projectDefault?: ProjectDefaultState,
): { text: string; warn: boolean } {
  const s = software.trim();
  const v = version.trim();
  if (s || v) {
    if (projectDefault?.state === "default") {
      const defSoftware = projectDefault.value.software?.trim() ?? "";
      const defVersion = projectDefault.value.version?.trim() ?? "";
      const dropsSoftware = !s && Boolean(defSoftware);
      const dropsVersion = !v && Boolean(defVersion);
      if (dropsSoftware || dropsVersion) {
        const defaultLabel = [defSoftware, defVersion].filter(Boolean).join(" ");
        const missingField = dropsSoftware ? "目标软件" : "目标版本";
        return {
          text: `本次填写会整体替换项目默认环境（${defaultLabel}），留空的「${missingField}」不会自动沿用，并按当前填写冻结进快照。`,
          warn: true,
        };
      }
    }
    return { text: "提交后冻结进快照，并按此版本匹配知识。", warn: false };
  }
  if (projectDefault?.state === "default") {
    const label = [projectDefault.value.software, projectDefault.value.version].filter(Boolean).join(" ");
    return { text: `沿用：项目默认 ${label}，填写可覆盖`, warn: false };
  }
  if (projectDefault?.state === "loading") return { text: "正在读取项目默认环境…", warn: false };
  if (projectDefault?.state === "unavailable") {
    return { text: "暂时无法预览项目默认环境，留空时提交会重新读取。", warn: false };
  }
  return { text: "留空即不声明，适用知识按「未证实」处理。", warn: false };
}

export function TaskEnvironmentFields({
  software,
  version,
  onSoftware,
  onVersion,
  projectDefault,
  disabled = false,
}: TaskEnvironmentFieldsProps) {
  const hint = environmentHint(software, version, projectDefault);
  return (
    <div className="ds-field">
      <div className="ds-grid-2">
        <label className="ds-field">
          <span className="ds-field-label">目标软件</span>
          <input
            value={software}
            onChange={(e) => onSoftware(e.target.value)}
            disabled={disabled}
            className="theme-input-surface ds-input"
            placeholder="例如：openharmony"
            maxLength={80}
          />
        </label>
        <label className="ds-field">
          <span className="ds-field-label">目标版本</span>
          <input
            value={version}
            onChange={(e) => onVersion(e.target.value)}
            disabled={disabled}
            className="theme-input-surface ds-input"
            placeholder="例如：16.0"
            maxLength={80}
          />
        </label>
      </div>
      <p className={hint.warn ? "ds-field-warn" : "ds-field-hint"}>
        {hint.text}
      </p>
    </div>
  );
}
