import { createHash } from "node:crypto";
import { controlInputDigest } from "../event-ingestion/control-receipt.js";
import { PtyCheckpointManifest, type readPtyCheckpointMaterial } from "./pty-checkpoint.js";

/** In-memory material only, never an authorization or a destination writer. */
export type RestoredCheckpointSession = {
  cli: "pi" | "claude-code";
  version: string;
  sessionId: string;
  content: string;
};

export type RestoredCheckpointFile = {
  path: string;
  mode: 0o600 | 0o700;
  bytes: Buffer;
};

export type RestoredPtyCheckpoint = {
  checkpointId: string;
  manifestSha256: string;
  session: RestoredCheckpointSession;
  files: readonly RestoredCheckpointFile[];
};

// Use the complete producer contract, not a structural subset with a second
// allowlist and different size limits. The reader still owns provenance and
// old-owner/cleanup validation; this function does not create a new reader.
export type CheckpointSource = NonNullable<Awaited<ReturnType<typeof readPtyCheckpointMaterial>>>;
export type SourceManifestFile = CheckpointSource["manifest"]["files"][number];

function pathConflict(paths: ReadonlySet<string>): boolean {
  for (const path of paths) {
    for (let separator = path.indexOf("/"); separator !== -1; separator = path.indexOf("/", separator + 1)) {
      if (paths.has(path.slice(0, separator))) return true;
    }
  }
  return false;
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Validate and copy already verified producer material; no partial success. */
export async function materializePtyCheckpoint(source: CheckpointSource | null): Promise<RestoredPtyCheckpoint | null> {
  if (!source) return null;
  try {
    // Zod copies the parsed manifest, so awaited reads cannot mutate the
    // identity or file list that the returned canonical digest represents.
    const parsed = PtyCheckpointManifest.safeParse(source.manifest);
    if (!parsed.success) return null;
    const manifest = parsed.data;
    if (pathConflict(new Set(manifest.files.map(file => file.path)))) return null;
    const session = source.nativeSession;
    if (session.cli !== manifest.cli || session.version !== manifest.adapter_version ||
        session.sessionId !== manifest.session_id || typeof session.content !== "string") return null;
    const content = session.content;
    const sessionBytes = Buffer.from(content, "utf8");
    if (sessionBytes.length !== manifest.session.bytes || digest(sessionBytes) !== manifest.session.sha256) return null;

    const files: RestoredCheckpointFile[] = [];
    for (const file of manifest.files) {
      const input = await source.readFile({ ...file });
      if (!Buffer.isBuffer(input) || input.length !== file.bytes) return null;
      // Own the returned bytes: a later read/caller mutation cannot change a
      // previously validated file buffer.
      const bytes = Buffer.from(input);
      if (digest(bytes) !== file.sha256) return null;
      files.push({ path: file.path, mode: file.mode, bytes });
    }

    return {
      checkpointId: manifest.checkpoint_id,
      manifestSha256: controlInputDigest(manifest),
      session: { cli: manifest.cli, version: manifest.adapter_version, sessionId: manifest.session_id, content },
      files,
    };
  } catch {
    return null;
  }
}
