import type { AdapterRuntimeState } from "./runtime-adapters.js";
import {
  COMPLETION_ALREADY_ACCEPTED_CODE,
  isPiStructuredCompletionRefusal,
  type StructuredRunnerErrorCode,
} from "./completion-refusal.js";

/**
 * Resolve the error represented by one terminal CLI result. Completion-gate
 * retries replace this value, so a later successful result clears an earlier
 * transient Provider error and a final failed result remains authoritative.
 */
export function resolveTerminalRunError(
  outcome: { isError?: boolean; errorDetail?: string },
): string | undefined {
  return outcome.isError ? outcome.errorDetail ?? "agent 执行失败" : undefined;
}

/** CLI 同会话恢复只允许有限、明确的上游瞬态错误。 */
export const CLI_SESSION_RESUME_MAX_ATTEMPTS = 3;
export const CLI_SESSION_RESUME_BASE_DELAY_MS = 1_000;
export const CLI_SESSION_RESUME_MAX_DELAY_MS = 4_000;

/** 计算第 N 次同会话恢复前的固定指数退避（1s、2s、4s）。 */
export function cliSessionResumeDelayMs(attempt: number): number {
  const normalizedAttempt = Number.isFinite(attempt) ? Math.floor(attempt) : 1;
  const exponent = Math.max(0, Math.min(2, normalizedAttempt - 1));
  return Math.min(CLI_SESSION_RESUME_MAX_DELAY_MS, CLI_SESSION_RESUME_BASE_DELAY_MS * 2 ** exponent);
}

export async function waitForCliSessionResume(attempt: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, cliSessionResumeDelayMs(attempt)));
}

export type TerminalAttemptCloseReason = "initial_input" | "terminal_result";

export interface TerminalProcessAttempt {
  /** Diagnostic text from this process; never used to infer success. */
  finalText?: string;
  exitCode?: number;
  terminalResult?: {
    isError?: boolean;
    errorDetail?: string;
    runnerErrorSource?: AdapterRuntimeState["runnerErrorSource"];
    runnerErrorCode?: StructuredRunnerErrorCode;
  };
  closeReason?: TerminalAttemptCloseReason;
  stderrTail?: string;
}

export interface TerminalProcessOutcome {
  /** Whether this attempt produced an authoritative terminal observation. */
  observed: boolean;
  error?: string;
  terminalOutcome?: "success" | "failure";
  runnerErrorSource?: AdapterRuntimeState["runnerErrorSource"];
  runnerErrorCode?: StructuredRunnerErrorCode;
}

/**
 * Resolve one CLI process attempt without consulting text from an earlier
 * attempt.  A terminal success followed by the intentional stdin close is a
 * valid completion even if the SDK reports a non-zero close code; a later
 * process exit without a terminal result is always a runner failure.
 */
export function resolveTerminalProcessOutcome(
  input: TerminalProcessAttempt,
): TerminalProcessOutcome {
  const exitCode = input.exitCode ?? 0;
  const terminalResult = input.terminalResult;
  const stderr = input.stderrTail?.trim();
  const exitError = `agent CLI 退出码 ${exitCode}${stderr ? `: ${stderr.slice(-300)}` : ""}`;
  if (terminalResult) {
    if (exitCode !== 0 && (terminalResult.isError || input.closeReason !== "terminal_result")) {
      let error = exitError;
      let runnerErrorCode: StructuredRunnerErrorCode | undefined;
      // Retain the structured rejection for bounded session recovery, without turning
      // the non-zero process exit into a structured-terminal success/override source.
      if (terminalResult.isError) {
        const detail = resolveTerminalRunError(terminalResult);
        if (detail) error += `: ${detail}`;
        // #1045/#1393/#1740：仅在 Pi 结构化完成拒绝后出现无 stderr 污染的普通非零退出（1..127）时
        // 保留结构化拒绝码；DSH、信号退出（>=128）、stderr 污染或 process 来源错误一律丢弃。
        if (
          exitCode > 0 && exitCode < 128 && !stderr
          && terminalResult.runnerErrorSource !== "process"
          && terminalResult.runnerErrorCode === COMPLETION_ALREADY_ACCEPTED_CODE
          && detail
          && isPiStructuredCompletionRefusal(detail)
        ) {
          runnerErrorCode = COMPLETION_ALREADY_ACCEPTED_CODE;
        }
      }
      return {
        observed: true,
        error,
        terminalOutcome: "failure",
        runnerErrorSource: "process",
        ...(runnerErrorCode ? { runnerErrorCode } : {}),
      };
    }
    if (terminalResult.isError) {
      const runnerErrorSource = terminalResult.runnerErrorSource ?? "structured_terminal";
      return {
        observed: true,
        error: resolveTerminalRunError(terminalResult),
        terminalOutcome: "failure",
        runnerErrorSource,
        ...(runnerErrorSource === "structured_terminal" && terminalResult.runnerErrorCode
          ? { runnerErrorCode: terminalResult.runnerErrorCode }
          : {}),
      };
    }
    return { observed: true, terminalOutcome: "success" };
  }
  if (exitCode !== 0) {
    return { observed: true, error: exitError, terminalOutcome: "failure", runnerErrorSource: "process" };
  }
  return {
    observed: true,
    error: `agent CLI exited without a structured terminal result${stderr ? `: ${stderr.slice(-300)}` : ""}`,
    terminalOutcome: "failure",
    runnerErrorSource: "process",
  };
}

export const PLAIN_FINAL_MAX_BYTES = 1024 * 1024;

export interface PlainFinalOutputResult {
  text: string;
  stderr: string;
  events: Array<Record<string, unknown>>;
  error?: string;
  terminalOutcome?: "success" | "failure";
}

export interface PlainFinalOutputOptions {
  adapterId?: string;
  completionGate?: boolean;
}

/** Normalize a one-shot CLI's plain stdout without interpreting prose as control events. */
export function normalizePlainFinalOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  options: PlainFinalOutputOptions = {},
): PlainFinalOutputResult {
  if (Buffer.byteLength(stdout, "utf8") > PLAIN_FINAL_MAX_BYTES) {
    throw new Error("AGENT_CLI_PLAIN_OUTPUT_TOO_LARGE");
  }
  const text = stdout.trim();
  const adapterId = options.adapterId ?? "dsh";
  const error = exitCode !== 0
    ? (stderr.trim() || `agent CLI exited with code ${exitCode}`)
    : !text
      ? `AGENT_CLI_PLAIN_OUTPUT_EMPTY: ${adapterId}`
      : options.completionGate === false
        ? `AGENT_CLI_COMPLETION_GATE_UNSATISFIED: ${adapterId}`
        : undefined;
  const events = !error
    ? [
        { type: "run.started" },
        { type: "run.completed", text },
        { type: "run.settled" },
      ]
    : [
        { type: "run.started" },
        { type: "run.failed", error },
      ];
  return {
    text,
    stderr,
    events,
    ...(error ? { error, terminalOutcome: "failure" as const } : { terminalOutcome: "success" as const }),
  };
}
