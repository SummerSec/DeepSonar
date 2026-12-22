import { useCallback, useState } from "react";
import { HelpTip } from "../ui";

export function parseGlobalTrafficRetentionInput(
  raw: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: true, value: null };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
    return {
      ok: false,
      error: "流量审计默认保留天数须为 1–3650 的整数，或留空恢复默认 30 天",
    };
  }
  return { ok: true, value: parsed };
}

export interface GlobalTrafficRetentionState {
  input: string;
  setInput: (next: string) => void;
  effectiveDays: number;
  syncFromGlobalSettings: (globalSettings: {
    rules?: Record<string, unknown>;
    effective_traffic_audit_retention_days?: number;
    default_traffic_audit_retention_days?: number;
  }) => void;
  applyToRuleBody: (ruleBody: Record<string, unknown>) => string | null;
}

export function useGlobalTrafficRetention(): GlobalTrafficRetentionState {
  const [input, setInput] = useState("");
  const [stored, setStored] = useState<number | null>(null);
  const [effectiveDays, setEffectiveDays] = useState(30);

  const syncFromGlobalSettings = useCallback((globalSettings: {
    rules?: Record<string, unknown>;
    effective_traffic_audit_retention_days?: number;
    default_traffic_audit_retention_days?: number;
  }) => {
    const nextStored = typeof globalSettings.rules?.traffic_audit_retention_days === "number"
      ? globalSettings.rules.traffic_audit_retention_days
      : null;
    const nextEffective = typeof globalSettings.effective_traffic_audit_retention_days === "number"
      ? globalSettings.effective_traffic_audit_retention_days
      : (nextStored ?? globalSettings.default_traffic_audit_retention_days ?? 30);
    setStored(nextStored);
    setInput(nextStored !== null ? String(nextStored) : "");
    setEffectiveDays(nextEffective);
  }, []);

  const applyToRuleBody = useCallback((ruleBody: Record<string, unknown>): string | null => {
    const parsed = parseGlobalTrafficRetentionInput(input);
    if (!parsed.ok) return parsed.error;
    if (parsed.value !== stored) {
      ruleBody.traffic_audit_retention_days = parsed.value;
    }
    return null;
  }, [input, stored]);

  return { input, setInput, effectiveDays, syncFromGlobalSettings, applyToRuleBody };
}

export function GlobalTrafficRetentionRow({
  state,
  inputClassName,
}: {
  state: GlobalTrafficRetentionState;
  inputClassName: string;
}) {
  return (
    <section className="ds-setting-row">
      <div className="ds-setting-row-copy">
        <label htmlFor="global-traffic-retention-days" className="ds-field-label">
          流量审计默认保留天数
          <HelpTip>
            保留期内无论大小全量保存，到期后自动物理清理。留空恢复默认 30 天，各项目可在流量审计页单独覆盖；仅影响新采集记录。
          </HelpTip>
        </label>
        <span className="ds-field-hint">
          当前生效：{state.effectiveDays} 天（保留期内不限流量大小）
        </span>
      </div>
      <div className="ds-setting-row-control">
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="global-traffic-retention-days"
            type="number"
            min={1}
            max={3650}
            placeholder="默认 30 天"
            value={state.input}
            onChange={(e) => state.setInput(e.target.value)}
            className={`${inputClassName} max-w-[180px]`}
          />
          {state.input.trim() !== "" && (
            <button
              type="button"
              onClick={() => state.setInput("")}
              className="ds-chip-btn"
            >
              恢复默认 30 天
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
