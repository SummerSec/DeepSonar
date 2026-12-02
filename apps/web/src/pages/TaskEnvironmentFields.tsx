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

const inputCls =
  "theme-input-surface w-full border px-3.5 py-2.5 text-[13px] leading-6 text-zinc-200 outline-none transition-colors placeholder:text-zinc-600 disabled:cursor-not-allowed disabled:opacity-50";
const labelCls = "mb-1.5 block font-mono text-[10px] uppercase tracking-[0.14em] text-zinc-500";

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
    return { text: "本次任务会把该软件版本冻结进快照，并按它检索与判定适用知识。", warn: false };
  }
  if (projectDefault?.state === "default") {
    const label = [projectDefault.value.software, projectDefault.value.version].filter(Boolean).join(" ");
    return { text: `沿用：项目默认 ${label}（留空即使用，填写可覆盖）`, warn: false };
  }
  if (projectDefault?.state === "loading") return { text: "正在读取项目默认环境…", warn: false };
  if (projectDefault?.state === "unavailable") {
    return { text: "暂时无法预览项目默认环境。留空时，提交会重新读取；也可以直接填写。", warn: false };
  }
  return { text: "留空即不声明：本次任务按「未证实」处理适用知识；之后要按版本检索，需要再声明一次。", warn: false };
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
    <div className="min-w-0 space-y-2">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block min-w-0">
          <span className={labelCls}>目标软件（可选）</span>
          <input
            value={software}
            onChange={(e) => onSoftware(e.target.value)}
            disabled={disabled}
            className={inputCls}
            placeholder="例如：openharmony"
            maxLength={80}
          />
        </label>
        <label className="block min-w-0">
          <span className={labelCls}>目标版本（可选）</span>
          <input
            value={version}
            onChange={(e) => onVersion(e.target.value)}
            disabled={disabled}
            className={inputCls}
            placeholder="例如：16.0"
            maxLength={80}
          />
        </label>
      </div>
      <p className={`text-xs ${hint.warn ? "text-amber-300" : "text-zinc-500"}`}>
        {hint.text}
      </p>
    </div>
  );
}
