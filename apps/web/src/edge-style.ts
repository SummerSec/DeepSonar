/** Edge type only controls stroke pattern and flow speed; color comes from source node. */
export const EDGE_STYLE: Record<string, { dash: string; speed: string }> = {
  child: { dash: "", speed: "4.8s" },
  produces: { dash: "8 4", speed: "2.8s" },
  verifies: { dash: "3 4", speed: "1.8s" },
  reviewed_by: { dash: "8 4", speed: "2.2s" },
  tested_by: { dash: "3 4", speed: "1.8s" },
  next: { dash: "10 4 3 4", speed: "2.2s" },
  from: { dash: "5 4", speed: "3.2s" },
  to: { dash: "3 4", speed: "2.5s" },
  depends_on: { dash: "6 3 2 3", speed: "2.8s" },
  derived_from: { dash: "4 3", speed: "2.6s" },
};

export type EdgeVisualFamily = "decision" | "execution" | "evidence";

export const EDGE_FAMILY_META: Record<
  EdgeVisualFamily,
  { label: string; strokePx: number; opacity: number }
> = {
  decision: { label: "决策主干", strokePx: 2.8, opacity: 1 },
  execution: { label: "执行验证", strokePx: 2.2, opacity: 0.88 },
  evidence: { label: "证据回边", strokePx: 1.6, opacity: 0.64 },
};

/**
 * 将 9 类机器边归入 3 个视觉家族：
 * - 决策主干：child / from / 非回边 to
 * - 执行验证：produces / verifies / next / depends_on
 * - 证据回边：reviewed_by / tested_by / 指向 root 的收敛回边
 */
export function edgeVisualFamily(
  edgeType: string,
  targetNodeType?: string,
): EdgeVisualFamily {
  if (targetNodeType === "root") return "evidence";
  if (edgeType === "reviewed_by" || edgeType === "tested_by" || edgeType === "derived_from") return "evidence";
  if (edgeType === "child" || edgeType === "from" || edgeType === "to") return "decision";
  return "execution";
}
