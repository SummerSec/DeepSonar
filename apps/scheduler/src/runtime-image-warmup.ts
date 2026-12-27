import { classifyRuntimeImagePullFailure, type RuntimeImagePullFailureClass } from "./runtime-image-pull-timeout.js";
import type { PullProgress } from "./runtime-image-progress.js";
import { config } from "./config.js";
import { RUNTIME_IMAGE_CHANNEL_TIMEOUT_FALLBACK_ERROR, RUNTIME_IMAGE_DIGEST_NOT_FOUND_ERROR, prepareRuntimeImage, resolveStartupRuntimeImages, sanitizeRuntimeImageError, withSharedAssetsHelperRef } from "./runtime-images.js";

type StartupRef = { image_ref: string; image_key?: string; image_version?: string | null };
type Report = (progress: PullProgress, attempt: number) => void;
type WarmupProgress = Omit<PullProgress, "stage"> & {
  stage: PullProgress["stage"] | "resolving" | "gateway";
  completed: number;
  image: string | null;
  version: string | null;
  pull_attempt: number;
  failure: RuntimeImagePullFailureClass | null;
};
function initialProgress(): WarmupProgress {
  return { stage: "resolving", completed: 0, image: null, version: null, pull_attempt: 0,
    downloaded_bytes: null, total_bytes: null, failure: null };
}
function label(value?: string | null) {
  return value && /^[a-zA-Z0-9._+-]{1,96}$/.test(value) ? value : null;
}

export interface RuntimeImageWarmupStatus {
  progress?: WarmupProgress;
  status: "idle" | "preparing" | "ready" | "failed";
  ready: boolean;
  attempt: number;
  required: number;
  error: string | null;
  retry_at: string | null;
  official_trust_warnings?: string[];
}

export const DISPATCHER_DISABLED_LOG_AFTER = 3;

interface WarmupDependencies {
  resolveRefs: () => Promise<StartupRef[]>;
  checkActive?: () => Promise<void>;
  prepare: (imageRef: string, report: Report) => Promise<unknown>;
  afterPrepare?: (refs: Array<{ image_ref: string; image_key?: string }>) => Promise<void>;
  onReady: () => void;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
  sanitize?: (error: unknown) => string;
  log?: (level: "warn" | "error", message: string) => void;
}

export function createRuntimeImageWarmupCoordinator(deps: WarmupDependencies) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  }));
  const delays = deps.retryDelaysMs ?? [1_000, 5_000, 15_000, 30_000];
  let stopped = false;
  let started = false;
  let state: RuntimeImageWarmupStatus = {
    status: "idle", ready: false, attempt: 0, required: 0, error: null, retry_at: null,
  };

  const run = async () => {
    while (!stopped) {
      const attempt = state.attempt + 1;
      const progress = initialProgress();
      state = { ...state, status: "preparing", attempt, required: 0, error: null, retry_at: null, progress };
      try {
        await deps.checkActive?.();
        if (stopped) return;
        const refs = await deps.resolveRefs();
        const unique = new Map(refs.map(item => [item.image_ref, item]));
        state = { ...state, required: unique.size };
        for (const [ref, item] of unique) {
          await deps.checkActive?.();
          if (stopped) return;
          const digest = ref.match(/sha256:([a-f0-9]{12})/i)?.[1];
          Object.assign(progress, initialProgress(), {
            stage: "verifying", completed: progress.completed, image: label(item.image_key),
            version: label(item.image_version) ?? (digest ? `sha256:${digest}` : null),
          });
          let observing = true;
          try {
            await deps.prepare(ref, (update, pull_attempt) => {
              if (observing && !stopped && pull_attempt >= progress.pull_attempt) {
                Object.assign(progress, update, { pull_attempt });
              }
            });
          } finally { observing = false; }
          progress.completed++;
        }
        await deps.checkActive?.();
        if (stopped) return;
        Object.assign(progress, initialProgress(), { stage: "gateway", completed: unique.size });
        if (deps.afterPrepare) await deps.afterPrepare(refs);
        await deps.checkActive?.();
        if (stopped) return;
        state = { ...state, status: "ready", ready: true, error: null, retry_at: null };
        deps.onReady();
        return;
      } catch (error) {
        progress.failure = classifyRuntimeImagePullFailure(error);
        const delay = delays[Math.min(attempt - 1, delays.length - 1)] ?? 30_000;
        const safeError = (deps.sanitize ?? sanitizeRuntimeImageError)(error) || "runtime image warmup failed";
        state = {
          ...state,
          status: "failed",
          ready: false,
          error: safeError.includes(RUNTIME_IMAGE_CHANNEL_TIMEOUT_FALLBACK_ERROR)
            ? RUNTIME_IMAGE_CHANNEL_TIMEOUT_FALLBACK_ERROR
            : progress.failure === "digest_missing" ? RUNTIME_IMAGE_DIGEST_NOT_FOUND_ERROR : progress.failure,
          retry_at: new Date(Date.now() + delay).toISOString(),
        };
        const log = deps.log ?? ((level, message) => (level === "error" ? console.error(message) : console.warn(message)));
        log("warn", `[runtime-images] startup warmup failed (attempt ${attempt}); retrying in ${delay}ms: ${safeError}`);
        if (attempt >= DISPATCHER_DISABLED_LOG_AFTER) {
          log(
            "error",
            `[runtime-images] dispatcher disabled because startup warmup is not ready (attempt ${attempt}): ${safeError}`,
          );
        }
        await sleep(delay);
      }
    }
  };

  return {
    start() {
      if (started) return;
      started = true;
      state = { ...state, status: "preparing" };
      void run();
    },
    stop() { stopped = true; },
    status: () => ({ ...state, ...(state.progress && { progress: { ...state.progress } }) }),
  };
}

let startupCoordinator: ReturnType<typeof createRuntimeImageWarmupCoordinator> | null = null;

export function runtimeImageWarmupStatus(): RuntimeImageWarmupStatus {
  return startupCoordinator?.status() ?? {
    status: "idle", ready: false, attempt: 0, required: 0, error: null, retry_at: null,
  };
}

export function startRuntimeImageWarmupOnBoot(
  onReady: () => void,
  extras: { checkActive?: () => Promise<void>; afterPrepare?: (refs: Array<{ image_ref: string; image_key?: string }>) => Promise<void> } = {},
): () => void {
  const hostPull = config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox";
  startupCoordinator = createRuntimeImageWarmupCoordinator({
    resolveRefs: hostPull
      ? async () => withSharedAssetsHelperRef(await resolveStartupRuntimeImages())
      : async () => [],
    prepare: hostPull ? (ref, report) => prepareRuntimeImage(ref, undefined, report) : async () => {},
    checkActive: extras.checkActive,
    afterPrepare: extras.afterPrepare,
    onReady,
  });
  startupCoordinator.start();
  return () => startupCoordinator?.stop();
}


/** Candidate boot validation: one awaited attempt, no retry timer or dispatcher. */
export async function prepareRuntimeImageWarmupForMaintenance(
  afterPrepare?: (refs: Array<{ image_ref: string; image_key?: string }>) => Promise<void>,
): Promise<void> {
  let state: RuntimeImageWarmupStatus = { status: "preparing", ready: false, attempt: 1, required: 0, error: null, retry_at: null };
  startupCoordinator = { start() {}, stop() {}, status: () => ({ ...state }) };
  try {
    const hostPull = config.runtime.agentMode === "real" && config.runtime.provider === "opensandbox";
    const refs = hostPull ? withSharedAssetsHelperRef(await resolveStartupRuntimeImages()) : [];
    state.required = new Set(refs.map((item) => item.image_ref)).size;
    for (const ref of new Set(refs.map((item) => item.image_ref))) await prepareRuntimeImage(ref);
    await afterPrepare?.(refs);
    state = { ...state, status: "ready", ready: true };
  } catch (error) {
    state = { ...state, status: "failed", error: sanitizeRuntimeImageError(error) };
    throw error;
  }
}
