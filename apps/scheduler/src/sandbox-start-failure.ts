/**
 * #1473：从 provision 失败文本里派生稳定的失败码。
 *
 * - `egress_port_conflict`：有 `SANDBOX_START_FAILED` 之类的起沙箱失败，并且文本里
 *   带着端口绑定被拒的证据（`bind:` / `ports are not available` / forbidden）；
 * - `sandbox_start_failed`：只有起沙箱失败，没有端口证据（细节可能只在 server 日志里）。
 *
 * 认不出来就返回 null，交给调用方的通用 `exception`，不猜。
 */
export function classifySandboxStartFailure(message: string): "egress_port_conflict" | "sandbox_start_failed" | null {
  const text = String(message ?? "");
  const startFailed = /SANDBOX_START_FAILED|egress sidecar container failed to start/iu.test(text);
  if (!startFailed) return null;
  const portEvidence = /ports are not available|bind:.*(?:forbidden|access permissions)|address already in use/iu.test(text);
  return portEvidence ? "egress_port_conflict" : "sandbox_start_failed";
}

