import { useEffect, useRef, useState } from "react";
import type { FindingInconclusiveBody, FindingVerificationControl } from "@deepsonar/shared-types";
import { api } from "./api";
import { createClientUuid } from "./client-uuid";
import { canAccessAnyScope } from "./permissions";
import { ApiRequestError } from "./login-error";
import { useConfirmDialog } from "./components/ConfirmDialog";

export type VerificationDraft = {
  scope: string;
  reason: string;
  pending?: FindingInconclusiveBody;
  request?: Promise<Error | null>;
};

type CloseProps = {
  findingId: string;
  control: FindingVerificationControl | null;
  onChanged: () => Promise<unknown>;
  draft: VerificationDraft | undefined;
  onDraftChange: (draft: VerificationDraft | undefined) => void;
};

export function FindingVerificationClose({ findingId, control, draft, onDraftChange, onChanged }: CloseProps) {
  const scope = control && JSON.stringify([findingId, control.verify_status, control.subject_revision, control.latest_round_id]);
  useEffect(() => {
    if (draft && draft.scope !== scope) onDraftChange(undefined);
  }, [scope, draft, onDraftChange]);
  if (!control || !scope) return null;
  return <ScopedVerificationClose key={scope} findingId={findingId} control={control} onChanged={onChanged}
    draft={draft?.scope === scope ? draft : { scope, reason: "" }} onDraftChange={onDraftChange} />;
}

function ScopedVerificationClose({ findingId, control, draft, onDraftChange, onChanged }: CloseProps & {
  control: FindingVerificationControl;
  draft: VerificationDraft;
}) {
  const confirm = useConfirmDialog();
  const [allowed, setAllowed] = useState(false);
  const { reason, pending, request } = draft;
  const [confirming, setConfirming] = useState(false);
  const busy = confirming || Boolean(request);
  const [error, setError] = useState<string | null>(null);
  const active = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => {
    let alive = true;
    active.current = true;
    setAllowed(false);
    api.authMe().then((me) => alive && setAllowed(canAccessAnyScope(me, ["findings:write"]))).catch(() => {});
    return () => { alive = false; active.current = false; };
  }, [findingId]);
  useEffect(() => {
    if (!request || !allowed) return;
    let live = true;
    void request.then(async failure => {
      if (!live) return;
      const conflict = failure instanceof ApiRequestError && failure.status === 409;
      if (!failure || conflict) await onChanged();
      if (!live) return;
      onDraftChange(failure ? { ...draft, request: undefined, pending: conflict ? undefined : pending } : undefined);
      setError(failure?.message ?? null);
    });
    return () => { live = false; };
  }, [allowed, draft, request, pending, onChanged, onDraftChange]);
  if (!allowed || control.verify_status !== "needs_human") return null;

  const close = async () => {
    if (!reason.trim() || busy || inFlight.current || !active.current) return;
    inFlight.current = true;
    setConfirming(true);
    setError(null);
    try {
      // getRandomValues 也可用于普通 HTTP。生成失败仍由 finally 释放按钮。
      let body = pending;
      if (!body) {
        const mutationId = createClientUuid();
        // 传输失败后保留同一编号和原始决定，先核对原请求结果。
        body = { verify_status: "inconclusive", reason: reason.trim(), expected: control, mutation_id: mutationId };
      }
      const confirmed = await confirm({
        title: "以无定论结束技术验证？",
        description: "这会记录你的原因并新增一条无定论验证记录，结束本次证据不足的技术验证。",
        confirmLabel: "以无定论结束",
      });
      if (!confirmed || !active.current) return;
      const request = api.closeFindingInconclusive(findingId, body).then(
        () => null, (failure: unknown) => failure instanceof Error ? failure : new Error(String(failure)),
      );
      onDraftChange({ ...draft, pending: body, request });
    } catch (failure) {
      if (active.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      inFlight.current = false;
      if (active.current) setConfirming(false);
    }
  };
  return <section className="mt-3 space-y-2" aria-label="人工结束技术验证">
    <label className="block text-[12px] text-zinc-400">
      无定论原因（必填）
      <textarea value={reason} maxLength={2000} rows={3} disabled={busy || Boolean(pending)}
        onChange={event => onDraftChange({ ...draft, reason: event.target.value })}
        className="theme-input-surface mt-1 w-full rounded-lg border px-2.5 py-1.5" />
    </label>
    <button type="button" disabled={busy || !reason.trim()} onClick={() => void close()}
      className="theme-surface w-full rounded-lg px-3 py-2 text-[12px] text-amber-300 ring-1 disabled:opacity-40">
      {busy ? "保存中…" : "以无定论结束"}
    </button>
    {error && <p role="alert" className="text-[12px] text-red-300">{error}</p>}
  </section>;
}
