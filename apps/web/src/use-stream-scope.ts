import { useOptionalAuth } from "./auth";
import { getAuthGeneration } from "./auth-session";
import { humanInterventionUiPrefUserKey } from "./human-messages";

/** 读取任务详情和人工消息的组件必须和实时流一起换代，不能把上个身份的缓存交给新连接。 */
export function useStreamScope(): string {
  const userKey = humanInterventionUiPrefUserKey(useOptionalAuth()?.me);
  return JSON.stringify([userKey, getAuthGeneration()]);
}
