import { Broadcast, CaretDown, CaretUp, ChatCircleIcon } from "@phosphor-icons/react";
import type { CanvasBroadcastPage, CanvasHumanMessagePage, CanvasNode } from "../api";
import { BROADCAST_STATUS_COLOR, broadcastStatusLabel } from "../canvas-broadcasts";
import {
  broadcastLedgerCountLabel,
  broadcastLedgerHeading,
  shouldMountBroadcastLedger,
} from "../canvas-process-chrome";
import { humanMessageStatusLabel } from "../human-messages";

export function CanvasLedgerStack({
  nodes,
  broadcastPage,
  broadcastError,
  broadcastLedgerOpen,
  onToggleBroadcastLedger,
  messagePage,
  messageError,
  messagePanelCollapsed,
  onToggleMessagePanel,
  onSelectNode,
}: {
  nodes: readonly CanvasNode[];
  broadcastPage: CanvasBroadcastPage | null;
  broadcastError: string | null;
  broadcastLedgerOpen: boolean;
  onToggleBroadcastLedger: () => void;
  messagePage: CanvasHumanMessagePage | null;
  messageError: string | null;
  messagePanelCollapsed: boolean;
  onToggleMessagePanel: () => void;
  onSelectNode: (node: CanvasNode) => void;
}) {
  const showBroadcast = shouldMountBroadcastLedger(broadcastPage) && broadcastPage;
  const showMessages = Boolean(messagePage && messagePage.total > 0);
  if (!broadcastError && !messageError && !showMessages && !showBroadcast) return null;

  return (
    <div className="canvas-ledger-stack">
      {broadcastError && (
        <div className="broadcast-sync-error">广播账本同步失败：{broadcastError}</div>
      )}
      {messageError && <div className="human-message-sync-error">消息账本同步失败：{messageError}</div>}
      {showMessages && messagePage && (
        <section className={`human-message-status-panel${messagePanelCollapsed ? " is-collapsed" : " is-open"}`} aria-label="最近人工消息">
          <button
            type="button"
            className="human-message-status-heading"
            aria-expanded={!messagePanelCollapsed}
            aria-controls="canvas-human-ledger"
            onClick={onToggleMessagePanel}
          >
            <ChatCircleIcon size={17} aria-hidden="true" />
            <strong>人工消息</strong>
            <span>{messagePage.total}{messagePage.truncated ? "+" : ""} 条</span>
            {messagePanelCollapsed ? <CaretDown size={12} /> : <CaretUp size={12} />}
          </button>
          {!messagePanelCollapsed && (
            <div id="canvas-human-ledger" className="human-message-status-body">
              <ol>{messagePage.items.slice(0, 5).map((message) => {
                const node = nodes.find((item) => item.id === message.human_node_id);
                const target = message.target_kind === "hub" ? "Hub" : nodes.find((item) => item.id === message.target_node_id)?.title ?? "运行节点";
                const row = (
                  <>
                    <span className={`is-${message.status}`} aria-hidden="true" />
                    <span className="ledger-row-copy"><strong>{target}</strong><small>{message.body}</small></span>
                    <em className={`is-${message.status}`}>{humanMessageStatusLabel(message.status)}</em>
                  </>
                );
                return (
                  <li key={message.id}>
                    {node ? <button type="button" className="ledger-row" onClick={() => onSelectNode(node)}>{row}</button> : <div className="ledger-row">{row}</div>}
                  </li>
                );
              })}</ol>
              <p>“已注入会话”只代表传输完成；只有显式 ACK 才是“Agent 已确认”。</p>
            </div>
          )}
        </section>
      )}
      {showBroadcast && (
        <section
          className={`broadcast-status-panel${broadcastLedgerOpen ? " is-open" : " is-collapsed"}${broadcastPage.total === 0 ? " is-empty" : ""}`}
          aria-label={broadcastLedgerHeading(broadcastPage.total, broadcastPage.truncated)}
        >
          <button
            type="button"
            className="broadcast-status-panel-heading"
            onClick={onToggleBroadcastLedger}
            aria-expanded={broadcastLedgerOpen}
            aria-controls="canvas-broadcast-ledger"
          >
            <Broadcast size={17} aria-hidden="true" />
            <span className="broadcast-status-panel-kicker">广播账本</span>
            <span className="broadcast-status-panel-count">
              {broadcastLedgerCountLabel(broadcastPage.total, broadcastPage.truncated)}
              {broadcastPage.items.some((item) => item.delivery_status === "failed") && (
                <em className="broadcast-status-panel-alert">有失败</em>
              )}
            </span>
            {broadcastLedgerOpen ? <CaretUp size={12} /> : <CaretDown size={12} />}
          </button>
          {broadcastLedgerOpen && (
            <div id="canvas-broadcast-ledger">
              {broadcastPage.total === 0 ? (
                <p className="broadcast-status-empty">当前画布没有广播投递记录。新的 Fact / Finding 投递会出现在这里。</p>
              ) : (
                <ol>
                  {broadcastPage.items.slice(0, 5).map((item) => (
                    <li key={item.id} className={`broadcast-status-row is-${item.delivery_status}`}>
                      <span className="broadcast-status-rail" aria-hidden="true" />
                      <div className="broadcast-status-copy">
                        <strong>{item.title}</strong>
                        <small>{item.target_node_title ?? item.target_role ?? "目标节点暂不可见"}</small>
                      </div>
                      <div className="broadcast-status-meta">
                        <em className="broadcast-status-state" style={{ color: BROADCAST_STATUS_COLOR[item.delivery_status] }}>
                          {broadcastStatusLabel(item.delivery_status)}
                        </em>
                        {item.attempt > 1 && <small>尝试 {item.attempt} 次</small>}
                      </div>
                    </li>
                  ))}
                </ol>
              )}
              <p>“已注入”仅表示内容进入 Agent 会话，不表示已阅读或处理。</p>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
