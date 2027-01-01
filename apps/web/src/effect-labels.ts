import type { EffectKind } from "@deepsonar/shared-types";

const labels = new Map<string, string>(Object.entries({
  provision: "沙箱准备",
  agent_run: "Agent 运行",
  agent_resume: "Agent 续跑",
  sandbox_destroy: "沙箱销毁",
  canvas_delivery: "画布投递",
  gateway_model_request: "模型网关请求",
  shared_asset_deliver: "共享资产投递",
} satisfies Record<EffectKind, string>));

export function effectKindLabel(kind: string): string {
  return labels.get(kind) ?? "其他外部操作";
}

export function effectStatusLabel(status: string): string {
  return status === "effect_pending" ? "执行中" : "结果未知";
}
