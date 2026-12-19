import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createGroupDraftRecipientLock,
  evaluateGroupDraftRecipientGuard,
  reconcileGroupDraftRecipientLock,
  type GroupChatMember,
  type GroupChatMentionResolution,
  type GroupDraftRecipientGuard,
  type GroupDraftRecipientLock,
} from "./task-group-chat-model";

/**
 * 锁定群聊草稿的不可变接收者身份（jobId），防止分页加载旧轮次或成员刷新重编号导致草稿静默改投另一条 Job。
 */
export function useGroupDraftRecipientGuard(input: {
  canvasId: string;
  mention: GroupChatMentionResolution;
  members: readonly GroupChatMember[];
}) {
  const { canvasId, mention, members } = input;
  const [lockState, setLockState] = useState<{
    canvasId: string;
    lock: GroupDraftRecipientLock | null;
  }>({ canvasId, lock: null });

  const rawLock = lockState.canvasId === canvasId ? lockState.lock : null;
  const effectiveLock = useMemo(
    () => reconcileGroupDraftRecipientLock({ current: rawLock, mention }),
    [mention, rawLock],
  );

  useEffect(() => {
    if (effectiveLock !== rawLock) {
      setLockState({ canvasId, lock: effectiveLock });
    }
  }, [canvasId, effectiveLock, rawLock]);

  const guard = useMemo(
    () => evaluateGroupDraftRecipientGuard({ lock: effectiveLock, mention, members }),
    [effectiveLock, mention, members],
  );

  const lockMember = useCallback((member: GroupChatMember, mentionToken?: string) => {
    setLockState({ canvasId, lock: createGroupDraftRecipientLock(member, mentionToken) });
  }, [canvasId]);

  const reset = useCallback(() => {
    setLockState({ canvasId, lock: null });
  }, [canvasId]);

  return { guard, lockMember, reset };
}

/** 群聊草稿不可变接收者身份换绑护栏：编号变化或出现歧义时阻断发送并要求人工显式确认。 */
export function GroupDraftRecipientBanner({
  guard,
  busy,
  onSwitchBackToOriginal,
  onConfirmResolved,
}: {
  guard: GroupDraftRecipientGuard;
  busy: boolean;
  onSwitchBackToOriginal: () => void;
  onConfirmResolved: () => void;
}) {
  if (!guard.blocked) return null;
  return (
    <div role="alert" className="ds-pi-composer-feedback is-error flex flex-wrap items-center justify-between gap-2">
      <span>{guard.reason}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {guard.canSwitchBackToOriginal && guard.originalMember && (
          <button
            type="button"
            disabled={busy}
            onClick={onSwitchBackToOriginal}
            className="rounded border border-amber-400/50 bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
          >
            切回原目标 {guard.originalMember.label}（{guard.originalMember.jobId.slice(0, 8)}）
          </button>
        )}
        {guard.canConfirmResolved && guard.resolvedMember && (
          <button
            type="button"
            disabled={busy}
            onClick={onConfirmResolved}
            className="rounded border border-amber-400/40 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
          >
            确认改发给 {guard.resolvedMember.label}（{guard.resolvedMember.jobId.slice(0, 8)}）
          </button>
        )}
      </div>
    </div>
  );
}
