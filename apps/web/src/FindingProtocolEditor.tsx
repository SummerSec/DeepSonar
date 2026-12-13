import type { EffectiveFindingProtocol, FindingProtocolConfig } from "./api";
import { HelpTip } from "./ui";

const MODE_META: Record<
  EffectiveFindingProtocol["mode"],
  { label: string; help: string }
> = {
  fixed: {
    label: "固定",
    help: "所有 Finding 必须使用默认 profile。",
  },
  hybrid: {
    label: "混合",
    help: "默认 profile，Agent 可在允许列表内改选（推荐）。",
  },
};

export function FindingProtocolEditor({
  value,
  effective,
  onChange,
  allowInherit = false,
  embedded = false,
}: {
  value: FindingProtocolConfig | null;
  effective: EffectiveFindingProtocol;
  onChange: (value: FindingProtocolConfig | null) => void;
  allowInherit?: boolean;
  /** 嵌入统一设置卡片行时去掉独立顶边，与相邻设置行共用结构。 */
  embedded?: boolean;
}) {
  const current: FindingProtocolConfig = value ?? {};
  const inherited = allowInherit && value === null;
  const mode = current.mode ?? effective.mode;
  const summary = `${effective.display_name} · ${MODE_META[effective.mode]?.label ?? effective.mode} · ${effective.scoring.default_standard} ${effective.scoring.default_version}`;

  return (
    <section className={embedded ? "ds-setting-row" : "ds-field"} aria-label="Finding 协议">
      <div className={embedded ? "ds-setting-row-copy" : "flex flex-wrap items-center justify-between gap-2"}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="ds-field-label">
            Finding 协议
            <HelpTip label="Finding 协议说明">
              固定：仅用默认 profile（{effective.default_profile}）。混合：允许 Agent 在白名单内改选（推荐）。默认评分 {effective.scoring.default_standard} {effective.scoring.default_version}（接受 {effective.scoring.accepted_versions.join(" / ")}）。
            </HelpTip>
          </span>
          {!embedded && <span className="ds-field-meta">{summary}</span>}
        </div>
        {embedded && <span className="ds-field-hint">{summary}</span>}
        {!embedded && allowInherit && (
          <label className="ds-check-label text-[13px]">
            <input
              type="checkbox"
              checked={inherited}
              onChange={(event) => onChange(event.target.checked ? null : {})}
            />
            继承上级
          </label>
        )}
      </div>

      <div className={embedded ? "ds-setting-row-control" : "flex flex-wrap items-center gap-3"}>
        {embedded && allowInherit && (
          <label className="ds-check-label text-[13px]">
            <input
              type="checkbox"
              checked={inherited}
              onChange={(event) => onChange(event.target.checked ? null : {})}
            />
            继承上级
          </label>
        )}
        {!inherited && (
          <div className="ds-segmented" role="radiogroup" aria-label="Finding 协议模式">
            {(["hybrid", "fixed"] as const).map((next) => {
              const meta = MODE_META[next];
              const active = mode === next;
              return (
                <button
                  key={next}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={meta.help}
                  onClick={() => onChange({ ...current, mode: next })}
                  className="ds-segmented-btn"
                >
                  {meta.label}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
