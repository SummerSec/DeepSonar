import type { CSSProperties } from "react";
import { CircleCheck, Clipboard, ShieldAlert, ShieldCheck, TriangleAlert } from "kubai-icons-react";
import type { ControlCheckDiagnosis, ControlCheckDiagnosisStatus, FindingDetail } from "./api";
import {
  CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL,
  CONTROL_CHECK_OUTCOME_LABELS,
  CONTROL_CHECK_STATUS_META,
  controlCheckErrorLabel,
  extractFindingControlCheckEntries,
  formatControlCheckCheckState,
} from "./control-check-diagnosis";

function badgeStyle(tone: "success" | "danger" | "warn" | "neutral"): CSSProperties {
  const token =
    tone === "success"
      ? "var(--badge-success)"
      : tone === "danger"
        ? "var(--badge-failed)"
        : tone === "warn"
          ? "var(--badge-warn)"
          : "var(--badge-pending)";
  return {
    color: token,
    backgroundColor: `color-mix(in srgb, ${token} 14%, transparent)`,
    borderColor: `color-mix(in srgb, ${token} 32%, transparent)`,
  };
}

function StatusIcon({ status }: { status: ControlCheckDiagnosisStatus }) {
  if (status === "control_supports") return <CircleCheck size={14} trigger="none" />;
  if (status === "control_refutes") return <ShieldAlert size={14} trigger="none" />;
  if (status === "insufficient_evidence") return <TriangleAlert size={14} trigger="none" />;
  return <Clipboard size={14} trigger="none" />;
}

function IntegrityRow({
  label,
  value,
  negative,
}: {
  label: string;
  value: string;
  negative?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-2 text-[12px] leading-5">
      <dt className="theme-muted shrink-0">{label}</dt>
      <dd
        className="text-right font-medium break-words"
        style={{ color: negative ? "var(--badge-failed)" : "var(--text)" }}
      >
        {value}
      </dd>
    </div>
  );
}

function ControlCheckThreeDimensionGrid({ diagnosis }: { diagnosis: ControlCheckDiagnosis }) {
  const meta = CONTROL_CHECK_STATUS_META[diagnosis.status];
  const claim = diagnosis.material_claim;
  const integrity = diagnosis.retained_integrity;

  return (
    <div
      className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3"
      data-control-check-status={diagnosis.status}
      data-execution-assurance={diagnosis.execution_assurance}
    >
      {/* 维度 1：材料声明 */}
      <div className="theme-input-surface min-w-0 rounded-lg border px-3 py-3" style={{ borderColor: "var(--line)" }}>
        <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: "var(--text)" }}>
          <Clipboard size={14} trigger="none" />
          <h3>材料声明</h3>
        </div>
        {claim.recorded ? (
          <dl className="mt-2 space-y-1.5 text-[12px] leading-5">
            <div>
              <dt className="theme-muted text-[11px]">声称结论</dt>
              <dd className="mt-0.5 break-words" style={{ color: "var(--text)" }}>
                {claim.claimed_outcome ? (CONTROL_CHECK_OUTCOME_LABELS[claim.claimed_outcome] ?? claim.claimed_outcome) : "未声明"}
              </dd>
            </div>
            <div>
              <dt className="theme-muted text-[11px]">声明版本</dt>
              <dd className="mt-0.5 break-all font-mono text-[11px]" style={{ color: "var(--text)" }}>
                {claim.subject_revision ?? "—"}
              </dd>
            </div>
            <div>
              <dt className="theme-muted text-[11px]">步骤数 / 退出码</dt>
              <dd className="mt-0.5 font-mono text-[11px] tabular-nums" style={{ color: "var(--text)" }}>
                {claim.steps.length} 步
                {claim.exit_code !== null ? ` · exit_code=${claim.exit_code}` : " · 未提供退出码"}
                {claim.expected_exit_code !== null ? `（预期 ${claim.expected_exit_code}）` : ""}
              </dd>
            </div>
            <div>
              <dt className="theme-muted text-[11px]">预期</dt>
              <dd className="mt-0.5 break-words" style={{ color: "var(--text)" }}>{claim.expected ?? "—"}</dd>
            </div>
            <div>
              <dt className="theme-muted text-[11px]">实际返回</dt>
              <dd className="mt-0.5 break-words" style={{ color: "var(--text)" }}>{claim.actual ?? "—"}</dd>
            </div>
            {claim.steps.length > 0 && (
              <details className="theme-divider border-t pt-1.5 text-[11px]">
                <summary className="theme-muted cursor-pointer select-none">
                  展开对照步骤与附件引用（{claim.steps.length} 步 · {claim.artifact_refs.length} 附件）
                </summary>
                <ol className="mt-1.5 list-decimal space-y-1 pl-4" style={{ color: "var(--text)" }}>
                  {claim.steps.map((step, index) => (
                    <li key={`${index}-${step.slice(0, 24)}`} className="break-words">{step}</li>
                  ))}
                </ol>
                {claim.artifact_refs.length > 0 && (
                  <ul className="mt-2 space-y-1 font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {claim.artifact_refs.map((ref) => (
                      <li key={ref.uri} className="break-all">
                        {ref.uri}
                        {ref.sha256 ? ` · sha256 ${ref.sha256.slice(0, 16)}…` : ""}
                      </li>
                    ))}
                  </ul>
                )}
              </details>
            )}
          </dl>
        ) : (
          <p className="theme-muted mt-2 text-[12px] leading-5">
            {diagnosis.status === "legacy_unrecorded"
              ? `历史契约（${diagnosis.legacy_contract_version ?? "旧版本"}）生成时无对照声明；历史 Fact 保持不改写。`
              : "未提交可选对照材料（control_check）。"}
          </p>
        )}
      </div>

      {/* 维度 2：留存附件完整性 */}
      <div className="theme-input-surface min-w-0 rounded-lg border px-3 py-3" style={{ borderColor: "var(--line)" }}>
        <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: "var(--text)" }}>
          <ShieldCheck size={14} trigger="none" />
          <h3>留存附件完整性</h3>
        </div>
        <dl className="mt-2 space-y-1.5">
          <IntegrityRow
            label="留存字节核验"
            value={integrity.retained_bytes_verified ? "已核验（SHA-256 匹配）" : "未核验"}
            negative={claim.recorded && !integrity.retained_bytes_verified}
          />
          <IntegrityRow
            label="目标修订匹配"
            value={formatControlCheckCheckState(integrity.revision_matched, "一致", "不一致")}
            negative={integrity.revision_matched === false}
          />
          <IntegrityRow
            label="引用记录独立性"
            value={
              integrity.distinct_from_primary === true
                ? "不同可信记录"
                : integrity.distinct_from_primary === false
                  ? "复用同一可信记录（已拦截）"
                  : (integrity.duplicate_declared_uris?.length ?? 0) > 0
                    ? "声明引用重复（记录关系未知）"
                    : "未核验"
            }
            negative={integrity.distinct_from_primary === false}
          />
          <IntegrityRow
            label="实测字节差异性"
            value={
              integrity.observed_content_distinct_from_primary === false
                ? "实测内容相同（不证明独立）"
                : integrity.observed_content_distinct_from_primary === true && integrity.observed_byte_coverage === "all"
                  ? "全部附件实测字节均不同"
                  : integrity.observed_byte_coverage === "partial"
                    ? "仅核验部分附件（未覆盖全部）"
                    : "未核验"
            }
            negative={integrity.observed_content_distinct_from_primary === false}
          />
          <IntegrityRow
            label="声明自洽性"
            value={formatControlCheckCheckState(integrity.claim_consistent, "一致", "存在矛盾")}
            negative={integrity.claim_consistent === false}
          />
        </dl>
        {integrity.error_codes.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {integrity.error_codes.map((code) => (
              <span
                key={code}
                className="rounded border px-2 py-0.5 text-[11px]"
                style={badgeStyle("warn")}
              >
                {controlCheckErrorLabel(code)}
              </span>
            ))}
          </div>
        )}
        {integrity.reasons.length > 0 && (
          <ul className="theme-muted mt-2 list-disc space-y-1 pl-4 text-[11px] leading-4">
            {integrity.reasons.map((reason, index) => (
              <li key={`${index}-${reason.slice(0, 24)}`} className="break-words">{reason}</li>
            ))}
          </ul>
        )}
      </div>

      {/* 维度 3：独立结论与执行保证 */}
      <div className="theme-input-surface min-w-0 rounded-lg border px-3 py-3" style={{ borderColor: "var(--line)" }}>
        <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: "var(--text)" }}>
          <StatusIcon status={diagnosis.status} />
          <h3>独立结论与执行保证</h3>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
            style={badgeStyle(meta.tone)}
          >
            {meta.label}
          </span>
          <span
            className="inline-flex items-center rounded-full border px-2 py-0.5 text-[10px]"
            style={badgeStyle("neutral")}
          >
            观察模式（不阻断确认）
          </span>
        </div>
        <p className="mt-2 text-[12px] leading-5" style={{ color: "var(--text)" }}>
          {diagnosis.summary}
        </p>
        <div
          className="mt-2.5 rounded-md border px-2.5 py-2 text-[11px] leading-4"
          style={badgeStyle("warn")}
        >
          <div className="font-medium">{CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL}</div>
          <div className="mt-1 opacity-90">{diagnosis.boundary_note}</div>
        </div>
      </div>
    </div>
  );
}

/** Fact 详情页的只读对照检查三维诊断面板。 */
export function ControlCheckDiagnosisPanel({
  diagnosis,
}: {
  diagnosis: ControlCheckDiagnosis | null | undefined;
}) {
  if (!diagnosis) return null;
  const meta = CONTROL_CHECK_STATUS_META[diagnosis.status];
  return (
    <section
      className="theme-surface mt-5 rounded-xl px-4 py-4 ring-1"
      aria-label="对照检查只读诊断"
      data-control-check-panel="fact"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck size={15} trigger="none" />
        <h2 className="text-[14px] font-medium" style={{ color: "var(--text)" }}>
          对照检查只读诊断
        </h2>
        <span
          className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium"
          style={badgeStyle(meta.tone)}
        >
          {meta.label}
        </span>
        <span className="theme-muted ml-auto font-mono text-[10px]">
          {CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL}
        </span>
      </div>
      <ControlCheckThreeDimensionGrid diagnosis={diagnosis} />
    </section>
  );
}

/** Finding 详情页的逐条 Fact 只读对照检查三维诊断面板。 */
export function FindingControlCheckPanel({
  detail,
}: {
  detail: Pick<FindingDetail, "fact_evidence_trace"> | null | undefined;
}) {
  const entries = extractFindingControlCheckEntries(detail);
  if (entries.length === 0) return null;

  return (
    <section
      className="theme-surface mt-4 rounded-xl px-4 py-4 ring-1"
      aria-label="对照检查只读诊断"
      data-control-check-panel="finding"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck size={15} trigger="none" />
        <h2 className="text-[14px] font-medium" style={{ color: "var(--text)" }}>
          对照检查只读诊断
        </h2>
        <span className="theme-muted font-mono text-[11px] tabular-nums">
          {entries.length} 条确认依据 Fact
        </span>
        <span className="theme-muted ml-auto font-mono text-[10px]">
          {CONTROL_CHECK_EXECUTION_ASSURANCE_LABEL}
        </span>
      </div>
      <div className="mt-3 space-y-4">
        {entries.map((entry) => {
          const meta = CONTROL_CHECK_STATUS_META[entry.diagnosis.status];
          return (
            <div
              key={entry.fact_id}
              className="theme-divider border-t pt-3 first:border-t-0 first:pt-0"
              data-control-check-fact={entry.fact_id}
            >
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <span className="font-mono text-[11px]" style={{ color: "var(--text)" }}>
                  Fact #{entry.fact_id.slice(0, 8)}
                </span>
                {entry.role && (
                  <span className="theme-chip rounded px-2 py-0.5 font-mono text-[10px]">
                    {entry.role}
                  </span>
                )}
                {entry.subject_revision && (
                  <span className="theme-muted font-mono text-[10px]">
                    版本 {entry.subject_revision}
                  </span>
                )}
                <span
                  className="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium"
                  style={badgeStyle(meta.tone)}
                >
                  {meta.label}
                </span>
              </div>
              <ControlCheckThreeDimensionGrid diagnosis={entry.diagnosis} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
