import { Prohibit, SealCheck } from "@phosphor-icons/react";
import { useState } from "react";
import { api, type CanvasNode } from "./api";
import { ActionButton } from "./components/interactions/ActionPrimitives";
import { MarkdownView } from "./MarkdownView";

/** Fact 的人工证据判定动作。 */
export function HumanFactCard({ canvasId, node, onDone }: { canvasId: string; node: CanvasNode; onDone: (msg: string) => void }) {
  const [busy, setBusy] = useState<"verified" | "rejected" | null>(null);
  const act = async (status: "verified" | "rejected") => {
    setBusy(status);
    try {
      await api.setFactVerification(canvasId, node.id, status);
      onDone(status === "verified" ? "已标记为已验证" : "已排除该事实");
    } catch {
      // 失败由下一轮轮询呈现
    } finally {
      setBusy(null);
    }
  };
  const desc = (node.body_json?.description as string) ?? "";
  return (
    <div className="flex flex-col gap-3 rounded-2xl border-l-[3px] border-l-[var(--badge-warn)] bg-amber-400/[.05] px-4 py-3 ring-1 ring-amber-300/20 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-medium text-[var(--text-strong)]">{node.title}</div>
        {desc && <MarkdownView markdown={desc} className="mt-2" />}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <ActionButton
          variant="success"
          size="xs"
          busy={busy === "verified"}
          busyLabel="处理中…"
          disabled={busy !== null}
          onClick={() => void act("verified")}
          icon={<SealCheck size={12} />}
        >
          标记已验证
        </ActionButton>
        <ActionButton
          variant="danger"
          size="xs"
          busy={busy === "rejected"}
          busyLabel="处理中…"
          disabled={busy !== null}
          onClick={() => void act("rejected")}
          icon={<Prohibit size={12} />}
        >
          排除
        </ActionButton>
      </div>
    </div>
  );
}
