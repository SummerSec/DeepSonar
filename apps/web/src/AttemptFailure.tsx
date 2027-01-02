import { AttemptFailureCode, type AttemptRecovery } from "@deepsonar/shared-types";
import type { AttemptDiagnostic, JobAttemptSummary } from "./api";

const reasons: Record<AttemptFailureCode, string> = {
  egress_port_conflict: "出站端口冲突",
  sandbox_start_failed: "沙箱启动失败",
  provision_retry: "运行环境准备失败",
  provision_timeout: "沙箱准备超时",
  provision_admission_deferred: "沙箱创建暂缓",
  runtime_image_not_ready: "运行镜像尚未就绪",
  device_not_authorized: "设备未授权",
  device_not_available: "设备暂不可用",
  platform_completion_blocked: "未通过完成检查",
  platform_handler_failed: "平台处理失败",
  credential_in_business_data: "业务数据含凭据",
  context_window_exceeded: "模型上下文超出上限",
  pi_stream_truncated: "模型响应中断",
  event_payload_control_characters: "事件含无效控制字符",
  reaper_timeout: "执行超时",
  reaper_stall: "执行长时间没有进展",
  lease_expired: "执行租约过期",
  scheduler_restart: "调度器重启，执行中断",
  exception: "执行异常",
  timeout: "执行超时",
  orphan: "执行失联",
  other: "现有记录未确认具体原因",
};

const recoveryLabels: Record<AttemptRecovery, string> = {
  auto_provision_retry: "自动重试",
  manual_rerun: "人工重跑",
  unknown: "恢复方式未确认",
  none: "尚未记录到后续执行",
};

export function failureReasonLabel(code: string | null) {
  const parsed = AttemptFailureCode.safeParse(code);
  return parsed.success ? reasons[parsed.data] : reasons.other;
}

export function AttemptFailureList({ attempts }: { attempts: JobAttemptSummary[] }) {
  const failures = attempts.filter(attempt => attempt.recovery);
  if (!failures.length) return null;
  return (
    <ol aria-label="失败执行记录" className="space-y-1.5 text-[12px]">
      {failures.map(attempt => (
        <li key={attempt.id} className="flex flex-wrap gap-x-2 text-[var(--muted)]">
          <strong>第 {attempt.attempt_no} 次执行</strong>
          <AttemptFailure attempt={attempt} />
        </li>
      ))}
    </ol>
  );
}

export function AttemptFailure({ attempt }: { attempt: AttemptDiagnostic }) {
  if (!attempt.recovery) return null;
  return <span className="text-[var(--text)]">失败原因：{failureReasonLabel(attempt.failure_reason)} · {recoveryLabels[attempt.recovery]}</span>;
}
