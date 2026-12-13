import ELK from "elkjs/lib/elk.bundled.js";
import type { CanvasNode } from "../api";
import {
  buildElkGraph,
  extractElkLayoutEntries,
  type ElkRawResult,
  type SerializedElkResult,
} from "./elk-graph";

export type ElkWorkerRequest = {
  id: number;
  nodes: Array<{ id: string; node_type: CanvasNode["node_type"] }>;
  edges: Array<{ id: string; from_node_id: string; to_node_id: string }>;
};

export type ElkWorkerResponse =
  | { id: number; ok: true; result: SerializedElkResult }
  | { id: number; ok: false; error: string };

const elk = new ELK();

self.onmessage = async (event: MessageEvent<ElkWorkerRequest>) => {
  const { id, nodes, edges } = event.data;
  try {
    const graph = buildElkGraph(nodes, edges);
    const laid = (await elk.layout(graph)) as ElkRawResult;
    const response: ElkWorkerResponse = {
      id,
      ok: true,
      result: extractElkLayoutEntries(laid),
    };
    self.postMessage(response);
  } catch (cause) {
    const response: ElkWorkerResponse = {
      id,
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause),
    };
    self.postMessage(response);
  }
};
