import { existsSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";

export type PullProgress = {
  stage: "downloading" | "extracting" | "verifying";
  downloaded_bytes: number | null;
  total_bytes: number | null;
};
type Layer = { current?: number; total?: number; cached?: boolean; finished?: boolean };
type Event = { status?: string; id?: string; progressDetail?: { current?: number; total?: number }; error?: string; message?: string };

// Docker reports cumulative counters per layer. Extraction uses a different
// (uncompressed) byte stream and must never inflate the download numerator.
export function createPullProgress() {
  const layers = new Map<string, Layer>();
  let extracting = false;
  return ({ status, id, progressDetail }: Event): PullProgress | null => {
    if (!id || !status) return null;
    const layer: Layer = layers.get(id) ?? {};
    switch (status) {
      case "Pulling fs layer": case "Waiting": break;
      case "Already exists": layer.cached = true; break;
      case "Downloading": {
        const { current, total } = progressDetail ?? {};
        if (typeof current === "number" && Number.isSafeInteger(current) && current >= 0)
          layer.current = Math.max(layer.current ?? 0, current);
        if (typeof total === "number" && Number.isSafeInteger(total) && total > 0) layer.total = total;
        break;
      }
      case "Extracting": extracting = true; layer.finished = true; break;
      case "Verifying Checksum": case "Download complete": case "Pull complete":
        if (layer.total) layer.current = layer.total;
        layer.finished = true;
        break;
      default: return null;
    }
    layers.set(id, layer);
    const pending = [...layers.values()].filter(item => !item.cached);
    const sum = (field: "current" | "total") => pending.reduce((n, item) => n + (item[field] ?? 0), 0);
    const downloaded = pending.some(item => item.current !== undefined) ? sum("current") : null;
    const total = pending.length && pending.every(item => item.total && item.total >= (item.current ?? 0)) ? sum("total") : null;
    return {
      stage: pending.some(item => !item.finished) ? "downloading" : extracting ? "extracting" : "verifying",
      downloaded_bytes: downloaded, total_bytes: total,
    };
  };
}

// The deployment's unauthenticated local Docker socket provides structured
// layer counters. Leave explicit contexts, credentials and remote hosts to
// the existing CLI. Never replay a failed request via another transport.
export function localProgressSocket(): string | null {
  const socket = "/var/run/docker.sock";
  const env = process.env;
  if (process.platform !== "linux" || env.DOCKER_CONTEXT || env.DOCKER_CONFIG || env.DOCKER_AUTH_CONFIG ||
      env.DOCKER_API_VERSION || env.DOCKER_DEFAULT_PLATFORM || env.DOCKER_TLS_VERIFY ||
      (env.DOCKER_HOST && env.DOCKER_HOST !== `unix://${socket}`) ||
      existsSync(join(homedir(), ".docker", "config.json")) || !existsSync(socket)) return null;
  return socket;
}

export async function pullWithProgress(
  socketPath: string, imageRef: string, timeoutMs: number, report: (progress: PullProgress) => void,
): Promise<void> {
  const at = imageRef.lastIndexOf("@");
  const query = new URLSearchParams({ fromImage: imageRef.slice(0, at), tag: imageRef.slice(at + 1) });
  const consume = createPullProgress();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      request({ socketPath, path: `/images/create?${query}`, method: "POST", signal: controller.signal }, resolve)
        .once("error", reject).end();
    });
    response.setEncoding("utf8");
    let buffer = "";
    const parse = (line: string) => {
      if (!line.trim()) return;
      const event: Event = JSON.parse(line);
      if (event.error || event.message) throw new Error(event.error || event.message);
      const progress = consume(event);
      if (progress) report(progress);
    };
    for await (const chunk of response) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      if (buffer.length > 65536) throw new Error("Docker progress frame too large");
      for (const line of lines) parse(line);
    }
    parse(buffer);
    if (response.statusCode !== 200) throw new Error(`Docker pull HTTP ${response.statusCode}`);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("docker pull 超时");
    throw error;
  } finally { clearTimeout(timer); }
}
