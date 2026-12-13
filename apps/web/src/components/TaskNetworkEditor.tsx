const OPTIONS = [
  { value: "project" as const, label: "继承项目" },
  { value: "allow" as const, label: "允许出网" },
  { value: "deny" as const, label: "禁止出网" },
];

export function TaskNetworkEditor({
  value,
  onChange,
}: {
  value: "project" | "allow" | "deny";
  onChange: (value: "project" | "allow" | "deny") => void;
}) {
  return (
    <fieldset className="ds-field m-0 border-0 p-0">
      <legend className="ds-field-label px-0">外部网络</legend>
      <div className="ds-segmented is-block" role="radiogroup" aria-label="外部网络">
        {OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            onClick={() => onChange(option.value)}
            className="ds-segmented-btn"
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}
