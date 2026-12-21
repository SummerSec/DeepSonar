import { useParams } from "react-router-dom";
import { KnowledgeWorkbench } from "../components/knowledge/KnowledgeWorkbench";

export function ProjectKnowledgePage() {
  const { projectId } = useParams<{ projectId: string }>();
  if (!projectId) return null;
  return <KnowledgeWorkbench scope="project" projectId={projectId} />;
}
