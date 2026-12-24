import { warnSwallowedError } from "./safe-error-log.js";

export async function withProvisionTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  onTimeout: () => Promise<unknown>,
  onLateResolve: (value: T) => Promise<unknown>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    promise.then(
      (value) => ({ kind: "resolved" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    ),
    new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "timeout" }), ms);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (outcome.kind === "resolved") return outcome.value;
  if (outcome.kind === "rejected") throw outcome.error;

  await onTimeout().catch((err) => warnSwallowedError("dispatcher-provision-timeout", "on_timeout", err));
  const settled = await promise.then(
    (value) => ({ kind: "resolved" as const, value }),
    () => ({ kind: "rejected" as const }),
  );
  if (settled.kind === "resolved") await onLateResolve(settled.value).catch((err) => warnSwallowedError("dispatcher-provision-timeout", "on_late_resolve", err));
  throw new Error(message);
}
