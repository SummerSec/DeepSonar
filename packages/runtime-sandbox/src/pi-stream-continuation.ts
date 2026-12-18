import type { AdapterRuntimeState } from "./runtime-adapters.js";
import type { RealAgentSpec, SemanticToolState } from "./runtime-agent.js";
import type { PiRpcDriver } from "./pi-rpc-driver.js";

type RecoveryPermission = Awaited<ReturnType<NonNullable<RealAgentSpec["recoveryGuard"]>>>;
export const PI_STREAM_CONTINUATION = "上一次模型回复在传输途中中断，残缺内容不能作为完成依据。请在当前会话先核对已有进度、工具结果与控制回执，只继续未完成的步骤。不要重复原请求或已执行的操作，不要执行残缺的工具参数。结果未确认时先查询，不能确认就说明阻塞。原任务、权限、预算和完成条件保持不变。";
const failure = "Pi message ended: error: Error reading response: malformed server-sent event JSON.";

// A single new user turn after Pi's native retry lifecycle. Never restart the
// process, resend the failed prompt, or treat an incomplete answer as success.
export class PiStreamContinuation {
  private used = false;

  async tryContinue(spec: RealAgentSpec, driver: PiRpcDriver, state: AdapterRuntimeState,
    tools: SemanticToolState, event: Record<string, unknown>): Promise<boolean> {
    if (event !== state.piPendingMessageError || event.result !== failure || event.runnerErrorSource
      || state.failed || state.piLengthTruncated || spec.readOnlyConversation || !spec.completionGate
      || state.piMessageOutput?.streamedToolCall || state.piMessageOutput?.partialToolCall
      || tools.observedToolUses.size || tools.observedNonControlToolUseHashes.size
      || !driver.idle || spec.completionGate()) return false;
    const blocked = (reason: string) => {
      spec.onEvent?.({ type: "runtime.diagnostic", code: "PI_STREAM_CONTINUATION_BLOCKED", reason });
      return false;
    };
    if (this.used) return blocked("limit_reached");
    let permission: RecoveryPermission | undefined;
    try { permission = await spec.recoveryGuard?.("stream_interrupted"); }
    catch { return blocked("guard_failed"); }
    if (permission?.allowed !== true || permission.streamVerified !== true) return blocked("not_authorized");
    // A canvas message or terminal receipt may have arrived during the SQL read.
    if (!driver.idle || state.piPendingMessageError !== event || spec.completionGate()) return blocked("state_changed");
    this.used = true;
    await driver.send(PI_STREAM_CONTINUATION);
    spec.onEvent?.({ type: "runtime.diagnostic", code: "PI_STREAM_CONTINUATION_SENT" });
    return true;
  }
}
