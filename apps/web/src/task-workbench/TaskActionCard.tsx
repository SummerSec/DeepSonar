import {
  ActivityAlert,
  ChevronRight,
  Lock,
  LockOpen,
  RotateCw,
  TriangleAlert,
  UserAlert,
  Wrench,
  type KubaiIconComponent,
} from "kubai-icons-react";
import { Link } from "react-router-dom";
import { ActionButton, SemanticChip, type SemanticTone } from "../components/interactions/ActionPrimitives";
import { HumanRequestDetails } from "../HumanRequestDetails";
import { STATUS_LABEL } from "../ui";
import type { TaskAction } from "./types";

const NEXT_STATE_LABEL: Record<string, string> = {
  ...STATUS_LABEL,
  reporting: "生成报告",
  needs_confirmation: "待确认",
};

function formatEvidenceRef(ref: string): string {
  const match = /^(finding|job|fact):([0-9a-f-]{8,})$/i.exec(ref);
  if (!match) return ref;
  const prefix = match[1].toLowerCase() === "finding" ? "发现" : match[1].toLowerCase() === "job" ? "运行" : "事实";
  return `${prefix} #${match[2].slice(0, 8)}`;
}

const KIND_LABEL: Record<TaskAction["kind"], string> = {
  platform_blocker: "平台恢复待处理",
  human_decision: "需要你判断",
  model_repair: "交给模型修复",
  transient_retry: "检查恢复条件",
  unknown_effect: "未知效果",
};

const KIND_ICON: Record<TaskAction["kind"], KubaiIconComponent> = {
  platform_blocker: ActivityAlert,
  human_decision: UserAlert,
  model_repair: Wrench,
  transient_retry: RotateCw,
  unknown_effect: TriangleAlert,
};

const PRIORITY_LABEL: Record<TaskAction["priority"], string> = {
  critical: "紧急",
  high: "高",
  normal: "普通",
  low: "低",
};

export function actionCardTone(kind: TaskAction["kind"]): SemanticTone {
  if (kind === "human_decision") return "warn";
  if (kind === "platform_blocker" || kind === "unknown_effect") return "danger";
  if (kind === "model_repair" || kind === "transient_retry") return "running";
  return "neutral";
}

export function priorityChipTone(priority: TaskAction["priority"]): SemanticTone {
  if (priority === "critical") return "danger";
  if (priority === "high") return "warn";
  return "neutral";
}

export function TaskActionCard({
  action,
  onOpen,
}: {
  action: TaskAction;
  onOpen?: (action: TaskAction) => void;
}) {
  const KindIcon = KIND_ICON[action.kind];
  const tone = actionCardTone(action.kind);
  const priorityTone = priorityChipTone(action.priority);
  const isReply = action.recommended_action === "reply_to_agent";
  const card = (
    <article
      data-tone={tone}
      className="task-action-card flex min-w-0 flex-col gap-2 rounded-2xl px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <SemanticChip
          tone={tone}
          dot
          live={action.kind === "human_decision"}
          compact
          value={(
            <span className="inline-flex items-center gap-1">
              <KindIcon size={12} trigger="none" aria-hidden="true" />
              {action.human_request?.subjectLabel ?? KIND_LABEL[action.kind]}
            </span>
          )}
        />
        <span className="ds-inline-priority" data-tone={priorityTone}>
          {PRIORITY_LABEL[action.priority]}优先
        </span>
        {action.reversible ? (
          <span className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--text-muted)]">
            <LockOpen size={11} trigger="none" aria-hidden="true" />
            可撤销
          </span>
        ) : (
          <span className="ds-inline-priority inline-flex items-center gap-1" data-tone="warn">
            <Lock size={10} trigger="none" aria-hidden="true" />
            不可撤销
          </span>
        )}
      </div>
      <div className="flex min-w-0 items-start justify-between gap-2.5">
        <h3 className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[14px] font-semibold leading-5 text-[var(--text-strong)] [overflow-wrap:anywhere]">{action.title}</h3>
        {!onOpen && action.href && <ChevronRight size={15} trigger="auto" className="task-action-chevron mt-0.5 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />}
      </div>
      {!action.human_request && <p className="break-words text-[12px] leading-5 text-[var(--text-muted)] [overflow-wrap:anywhere]">{action.reason}</p>}
      {action.human_request && (
        <>
          <HumanRequestDetails {...action.human_request} />
          {isReply && <p className="break-words text-[11px] leading-5 text-[var(--text-muted)] [overflow-wrap:anywhere]">
            回复会进入消息投递；若运行正在等待此回复，平台核验当前权限和恢复条件后，才会重新排队。消息送达、Agent 确认和任务完成分别更新；回复本身不会批准授权。
          </p>}
        </>
      )}
      <p className="break-words text-[12px] leading-5 text-[var(--text)] [overflow-wrap:anywhere]">影响：{action.impact}</p>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-[var(--text-muted)]">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          {!action.human_request && <span>完成后 → {NEXT_STATE_LABEL[action.next_state] ?? action.next_state}</span>}
          {action.evidence_refs.length > 0 && (
            <span className="font-mono text-[11px]" title={action.evidence_refs.join(" · ")}>
              {action.evidence_refs.map(formatEvidenceRef).join(" · ")}
            </span>
          )}
        </div>
        {onOpen && (
          <ActionButton
            variant={isReply ? "warn" : tone === "danger" ? "danger" : "secondary"}
            size="xs"
            onClick={() => onOpen(action)}
            iconRight={<ChevronRight size={12} trigger="auto" />}
          >
            {isReply ? "去回复" : "查看"}
          </ActionButton>
        )}
      </div>
    </article>
  );
  if (!onOpen && action.href) {
    return <Link to={action.href} className="block min-w-0 no-underline">{card}</Link>;
  }
  return card;
}
