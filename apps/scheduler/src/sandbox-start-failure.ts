/**
 * #1473：从 provision 失败文本里派生稳定的失败码。
 *
 * - `egress_port_conflict`：起沙箱失败，**同时**有出站侧车/端口暴露的上下文与端口绑定被拒的证据
 *   （`exposing port`、`egress sidecar` + `bind:` / `ports are not available` / `address already in use`）；
 * - `sandbox_start_failed`：只有起沙箱失败，没有出站端口证据（细节可能只在 server 日志里）。
 *
 * 只凭 `address already in use` 不判端口冲突：业务容器自己的监听冲突也会出现同样的文本，
 * 把它算成 egress 端口问题会指向错误的恢复方式。
 * 认不出来就返回 null，交给调用方的通用 `exception`，不猜。
 */
export function classifySandboxStartFailure(message: string): "egress_port_conflict" | "sandbox_start_failed" | null {
  const text = String(message ?? "");
  const startFailed = /SANDBOX_START_FAILED|egress sidecar container failed to start/iu.test(text);
  if (!startFailed) return null;
  const egressContext = /egress|sidecar|exposing port|port_range|port range/iu.test(text);
  const portEvidence = /ports are not available|exposing port|bind:.*(?:forbidden|access permissions)|address already in use/iu.test(text);
  return egressContext && portEvidence ? "egress_port_conflict" : "sandbox_start_failed";
}
