import { CaretDown, CaretLeft } from "@phosphor-icons/react";
import { AtSign, Bot, MessagesSquare, Users } from "kubai-icons-react";
import { useCallback, useState } from "react";
import {
  SemanticChip,
  SlidingTabPill,
  SmoothCollapse,
  type SemanticTone,
} from "../components/interactions/ActionPrimitives";
import { STATUS_COLOR } from "../semantics";
import { STATUS_LABEL } from "../ui";
import {
  formatRoundStatusSummary,
  type GroupChatMember,
  type GroupChatRound,
  type GroupChatRoundPartition,
} from "./task-group-chat-model";

export function memberStatusTone(status: string): SemanticTone {
  if (status === "running" || status === "claimed" || status === "provisioning") return "running";
  if (status === "waiting_human") return "warn";
  if (status === "succeeded") return "success";
  if (status === "failed" || status === "timeout" || status === "orphan") return "danger";
  return "neutral";
}

/** 管理成员栏历史轮次与单轮折叠覆盖状态，切换任务时自动归零。 */
export function useGroupChatRailFoldState(
  canvasId: string,
  members: readonly GroupChatMember[],
  rounds: GroupChatRoundPartition,
) {
  const [foldState, setFoldState] = useState<{
    canvasId: string;
    showEndedRounds: boolean;
    roundOpenOverrides: Record<string, boolean>;
  }>({ canvasId, showEndedRounds: false, roundOpenOverrides: {} });

  const showEndedRounds = foldState.canvasId === canvasId ? foldState.showEndedRounds : false;
  const roundOpenOverrides = foldState.canvasId === canvasId ? foldState.roundOpenOverrides : {};

  const toggleShowEndedRounds = useCallback(() => {
    setFoldState((prev) => {
      const base = prev.canvasId === canvasId
        ? prev
        : { canvasId, showEndedRounds: false, roundOpenOverrides: {} };
      return { ...base, showEndedRounds: !base.showEndedRounds };
    });
  }, [canvasId]);

  const toggleRoundOpen = useCallback((roundKey: string, nextOpen: boolean) => {
    setFoldState((prev) => {
      const base = prev.canvasId === canvasId
        ? prev
        : { canvasId, showEndedRounds: false, roundOpenOverrides: {} };
      return { ...base, roundOpenOverrides: { ...base.roundOpenOverrides, [roundKey]: nextOpen } };
    });
  }, [canvasId]);

  const revealMember = useCallback((jobId: string) => {
    const target = members.find((member) => member.jobId === jobId);
    if (!target) return;
    const isEndedRound = rounds.endedRounds.some((round) => round.members.some((member) => member.jobId === jobId));
    const isUngroupedEnded = rounds.ungroupedEnded.some((member) => member.jobId === jobId);
    if (!isEndedRound && !isUngroupedEnded && !target.roundHubJobId) return;
    setFoldState((prev) => {
      const base = prev.canvasId === canvasId
        ? prev
        : { canvasId, showEndedRounds: false, roundOpenOverrides: {} };
      if (isEndedRound) {
        return {
          ...base,
          showEndedRounds: true,
          roundOpenOverrides: target.roundHubJobId
            ? { ...base.roundOpenOverrides, [`round:${target.roundHubJobId}`]: true }
            : base.roundOpenOverrides,
        };
      }
      if (isUngroupedEnded) {
        return {
          ...base,
          showEndedRounds: true,
          roundOpenOverrides: { ...base.roundOpenOverrides, "ungrouped-ended": true },
        };
      }
      return base.roundOpenOverrides[`round:${target.roundHubJobId}`] === false
        ? { ...base, roundOpenOverrides: { ...base.roundOpenOverrides, [`round:${target.roundHubJobId}`]: true } }
        : base;
    });
  }, [canvasId, members, rounds.endedRounds, rounds.ungroupedEnded]);

  return { showEndedRounds, roundOpenOverrides, toggleShowEndedRounds, toggleRoundOpen, revealMember };
}

export interface TaskGroupChatRailProps {
  railLayoutId: string;
  selectedChannel: "group" | string;
  members: readonly GroupChatMember[];
  rounds: GroupChatRoundPartition;
  activeMemberCount: number;
  pendingInterventions: number;
  showEndedRounds: boolean;
  roundOpenOverrides: Readonly<Record<string, boolean>>;
  hasMoreJobs?: boolean;
  loadingMoreJobs?: boolean;
  loadMoreJobsError?: string | null;
  onLoadMoreJobs?: () => void;
  onToggleRailCollapsed: () => void;
  onSelectChannel: (channel: "group" | string) => void;
  onToggleShowEndedRounds: () => void;
  onToggleRoundOpen: (roundKey: string, nextOpen: boolean) => void;
  onMentionMember: (member: GroupChatMember) => void;
}

/**
 * 群聊左侧成员栏：
 * - 按 Hub 决策轮次将每轮 Hub 与该轮派生的全部 Agent 折叠在一起，并按时间顺序编号（第 1 轮 / Hub #1 / @explore-1）
 * - 活跃轮次默认展开，全部成员已结束的历史轮次默认折叠收起，避免长任务产生超长列表
 */
export function TaskGroupChatRail({
  railLayoutId,
  selectedChannel,
  members,
  rounds,
  activeMemberCount,
  pendingInterventions,
  showEndedRounds,
  roundOpenOverrides,
  hasMoreJobs = false,
  loadingMoreJobs = false,
  loadMoreJobsError = null,
  onLoadMoreJobs,
  onToggleRailCollapsed,
  onSelectChannel,
  onToggleShowEndedRounds,
  onToggleRoundOpen,
  onMentionMember,
}: TaskGroupChatRailProps) {
  const { activeRounds, endedRounds, ungroupedActive, ungroupedEnded } = rounds;
  const endedMemberCount = endedRounds.reduce((sum, round) => sum + round.members.length, 0) + ungroupedEnded.length;
  const hasEndedSection = endedRounds.length > 0 || ungroupedEnded.length > 0;
  const singleEndedRoundOnly = endedRounds.length === 1 && ungroupedEnded.length === 0;
  const hasSelectedInEnded = selectedChannel !== "group" && (
    endedRounds.some((round) => round.members.some((member) => member.jobId === selectedChannel))
    || ungroupedEnded.some((member) => member.jobId === selectedChannel)
  );
  const ungroupedEndedOpen = roundOpenOverrides["ungrouped-ended"] ?? false;
  const hasSelectedInUngroupedEnded = selectedChannel !== "group"
    && ungroupedEnded.some((member) => member.jobId === selectedChannel);

  const renderMemberRow = (member: GroupChatMember) => {
    const selected = selectedChannel === member.jobId;
    const dotColor = STATUS_COLOR[member.status] ?? "#71717a";
    const statusTone = memberStatusTone(member.status);
    return (
      <div
        key={member.jobId}
        className={`ds-chat-member${member.isHub ? " is-hub" : ""}${selected ? " is-selected" : ""}`}
      >
        {selected && <SlidingTabPill layoutId={`chat-rail-${railLayoutId}`} className="ds-chat-rail-selection" />}
        <button
          type="button"
          onClick={() => onSelectChannel(member.jobId)}
          className="ds-chat-member-main"
          aria-pressed={selected}
        >
          <span
            className={`inline-block size-2 shrink-0 rounded-full ${member.active ? "deepsonar-live-dot" : ""}`}
            style={{ background: dotColor }}
          />
          <span className="min-w-0 flex-1 text-left">
            <span className="flex items-center gap-1.5">
              <strong className="truncate font-mono text-[12px] text-[var(--text)]">
                {member.label}
              </strong>
              <span className="ds-chat-member-status" data-tone={statusTone}>
                {STATUS_LABEL[member.status] ?? member.status}
              </span>
            </span>
            <span className="block truncate font-mono text-[10px] text-[var(--muted)]">
              {member.lastAction || member.model || member.role}
            </span>
          </span>
        </button>
        {member.active && (
          <button
            type="button"
            title={member.isHub && !member.waitingHuman ? "在群聊中 @hub（发给当前活跃 Hub）" : `在群聊中 @${member.handle}`}
            aria-label={member.isHub && !member.waitingHuman ? "在群聊中 @hub" : `在群聊中 @${member.handle}`}
            onClick={() => onMentionMember(member)}
            className="ds-chat-member-at"
          >
            <AtSign size={12} trigger="none" />
          </button>
        )}
      </div>
    );
  };

  const renderRoundGroup = (round: GroupChatRound, defaultOpen: boolean) => {
    const open = roundOpenOverrides[round.key] ?? defaultOpen;
    const summary = formatRoundStatusSummary(round);
    const containsSelected = selectedChannel !== "group"
      && round.members.some((member) => member.jobId === selectedChannel);
    return (
      <div
        key={round.key}
        className={`ds-chat-round${round.active ? " is-active" : " is-ended"}${!open && containsSelected ? " has-selected" : ""}`}
      >
        <button
          type="button"
          onClick={() => onToggleRoundOpen(round.key, !open)}
          aria-expanded={open}
          aria-label={`第 ${round.roundNumber} 轮，共 ${round.members.length} 个成员，${summary.text}`}
          className="ds-chat-round-toggle"
        >
          <CaretDown size={11} className={`ds-chat-round-caret shrink-0${open ? "" : " is-collapsed"}`} />
          {round.active && (
            <span
              className="inline-block size-1.5 shrink-0 rounded-full deepsonar-live-dot"
              style={{ background: round.waitingHumanCount > 0 ? "var(--badge-warn)" : "var(--badge-running)" }}
            />
          )}
          <span className="ds-chat-round-label truncate">第 {round.roundNumber} 轮</span>
          <span className="ds-chat-round-count">{round.members.length}</span>
          <span className="ds-chat-member-status ml-auto" data-tone={summary.tone}>
            {summary.text}
          </span>
        </button>
        <SmoothCollapse open={open}>
          <div className="ds-chat-round-members">
            {round.members.map(renderMemberRow)}
          </div>
        </SmoothCollapse>
      </div>
    );
  };

  return (
    <aside className="ds-chat-rail" aria-label="群聊成员栏">
      <div className="ds-chat-rail-head">
        <span className="ds-chat-rail-title px-0.5">成员频道</span>
        <button
          type="button"
          onClick={onToggleRailCollapsed}
          aria-expanded={true}
          aria-label="收起成员栏"
          title="收起成员栏，扩大对话阅读区域"
          className="ds-chat-rail-toggle"
        >
          <CaretLeft size={11} />
          <span>收起</span>
        </button>
      </div>
      <button
        type="button"
        onClick={() => onSelectChannel("group")}
        aria-pressed={selectedChannel === "group"}
        className={`ds-chat-room-btn${selectedChannel === "group" ? " is-selected" : ""}`}
      >
        {selectedChannel === "group" && (
          <SlidingTabPill layoutId={`chat-rail-${railLayoutId}`} className="ds-chat-rail-selection" />
        )}
        <MessagesSquare size={15} trigger="auto" />
        <span className="min-w-0 flex-1 text-left">
          <strong className="block text-[12px] text-[var(--text)]"># 任务群聊</strong>
          <span className="block font-mono text-[10px] text-[var(--muted)]">
            {activeMemberCount} 活跃 · {hasMoreJobs ? `已加载 ${members.length}+` : `${members.length} 成员`}
          </span>
        </span>
        {pendingInterventions > 0 && (
          <SemanticChip tone="warn" dot live compact value={pendingInterventions} />
        )}
      </button>

      <div className="ds-chat-rail-scroll">
        <div className="ds-chat-rail-section">
          <div className="ds-chat-rail-title">
            <Bot size={12} trigger="none" />
            <span>进行中轮次 ({activeRounds.length})</span>
          </div>
          {activeRounds.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {activeRounds.map((round) => renderRoundGroup(round, true))}
            </div>
          ) : ungroupedActive.length === 0 ? (
            <div className="px-2 py-1.5 font-mono text-[10px] text-[var(--muted)]">
              暂无活跃轮次；发消息可唤醒新 Hub
            </div>
          ) : null}
        </div>

        {ungroupedActive.length > 0 && (
          <div className="ds-chat-rail-section">
            <div className="ds-chat-rail-title">
              <Users size={12} trigger="none" />
              <span>其他活跃成员 ({ungroupedActive.length})</span>
            </div>
            <div className="flex flex-col gap-1">
              {ungroupedActive.map(renderMemberRow)}
            </div>
          </div>
        )}

        {hasEndedSection && (
          <div className="ds-chat-rail-section">
            <button
              type="button"
              onClick={onToggleShowEndedRounds}
              className={`ds-chat-rail-title ds-chat-history-toggle w-full cursor-pointer hover:text-[var(--text)]${!showEndedRounds && hasSelectedInEnded ? " has-selected" : ""}`}
              aria-expanded={showEndedRounds}
            >
              <CaretDown size={11} className={`ds-chat-round-caret shrink-0${showEndedRounds ? "" : " is-collapsed"}`} />
              <span className="truncate">
                {endedRounds.length > 0
                  ? `历史轮次 (${endedRounds.length} 轮 · ${endedMemberCount} 成员)`
                  : `已结束成员 (${ungroupedEnded.length})`}
              </span>
            </button>
            <SmoothCollapse open={showEndedRounds}>
              <div className="flex flex-col gap-1.5 pt-0.5">
                {endedRounds.map((round) => renderRoundGroup(round, singleEndedRoundOnly))}
                {ungroupedEnded.length > 0 && (
                  endedRounds.length === 0 ? (
                    <div className="flex flex-col gap-1">
                      {ungroupedEnded.map(renderMemberRow)}
                    </div>
                  ) : (
                    <div className={`ds-chat-round is-ended${!ungroupedEndedOpen && hasSelectedInUngroupedEnded ? " has-selected" : ""}`}>
                      <button
                        type="button"
                        onClick={() => onToggleRoundOpen("ungrouped-ended", !ungroupedEndedOpen)}
                        aria-expanded={ungroupedEndedOpen}
                        className="ds-chat-round-toggle"
                      >
                        <CaretDown size={11} className={`ds-chat-round-caret shrink-0${ungroupedEndedOpen ? "" : " is-collapsed"}`} />
                        <span className="ds-chat-round-label truncate">其他已结束成员</span>
                        <span className="ds-chat-round-count">{ungroupedEnded.length}</span>
                      </button>
                      <SmoothCollapse open={ungroupedEndedOpen}>
                        <div className="ds-chat-round-members">
                          {ungroupedEnded.map(renderMemberRow)}
                        </div>
                      </SmoothCollapse>
                    </div>
                  )
                )}
              </div>
            </SmoothCollapse>
          </div>
        )}

        {hasMoreJobs && onLoadMoreJobs && (
          <div className="ds-chat-rail-more">
            <button
              type="button"
              disabled={loadingMoreJobs}
              onClick={onLoadMoreJobs}
              className="ds-chat-rail-more-btn"
            >
              {loadingMoreJobs ? "正在加载更早轮次…" : "加载更早轮次"}
            </button>
            {loadMoreJobsError && (
              <div role="alert" className="mt-1 font-mono text-[10px] text-red-400">
                加载失败：{loadMoreJobsError}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
