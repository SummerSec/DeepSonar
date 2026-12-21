import { KnowledgeWorkbench } from "../components/knowledge/KnowledgeWorkbench";

/**
 * 全局跨项目知识视角（/knowledge）：复用共享 KnowledgeWorkbench，与项目知识页保持同套布局、排序与维护能力。
 */
export function GlobalKnowledgePage() {
  return <KnowledgeWorkbench scope="global" />;
}
