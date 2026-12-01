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
}

const inputCls =
  "mt-1 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-500 focus:outline-none";
const labelCls = "text-xs font-medium text-zinc-400";

export function TaskEnvironmentFields({ software, version, onSoftware, onVersion, projectDefault }: TaskEnvironmentFieldsProps) {
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className={labelCls}>目标软件（可选）</span>
          <input
            value={software}
            onChange={(e) => onSoftware(e.target.value)}
            className={inputCls}
            placeholder="例如：openharmony"
            maxLength={80}
          />
        </label>
        <label className="block">
          <span className={labelCls}>目标版本（可选）</span>
          <input
            value={version}
            onChange={(e) => onVersion(e.target.value)}
            className={inputCls}
            placeholder="例如：16.0"
            maxLength={80}
          />
        </label>
      </div>
      <p className="text-xs text-zinc-500">
        {software.trim() || version.trim()
          ? "本次任务会把该软件版本冻结进快照，并按它检索与判定适用知识。"
          : projectDefault?.state === "default"
            ? `沿用：项目默认 ${[projectDefault.value.software, projectDefault.value.version].filter(Boolean).join(" ")}（留空即使用，填写可覆盖）`
            : projectDefault?.state === "loading"
              ? "正在读取项目默认环境…"
              : projectDefault?.state === "unavailable"
                ? "暂时无法读取项目默认环境：此时留空提交会被服务端拒绝（不会按「未声明」创建任务），请稍后重试或直接填写软件与版本。"
                : "留空即不声明：本次任务按「未证实」处理适用知识；之后要按版本检索，需要再声明一次。"}
      </p>
    </>
  );
}
