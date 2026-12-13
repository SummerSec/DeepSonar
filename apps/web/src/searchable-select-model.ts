export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  keywords?: string[];
  disabled?: boolean;
}

export function optionTitle(option: Pick<SelectOption, "label" | "hint">): string {
  return option.hint ? `${option.label} · ${option.hint}` : option.label;
}

function searchableText(option: SelectOption): string {
  return [option.label, option.hint, option.value, ...(option.keywords ?? [])].join(" ").toLowerCase();
}

export function filterSelectOptions(options: readonly SelectOption[], query: string): SelectOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter((option) => searchableText(option).includes(needle));
}

export function selectKeyAction(
  key: string,
  options: readonly SelectOption[],
  activeIndex: number,
): { type: "move"; index: number } | { type: "choose"; value: string } | null {
  if (key === "ArrowDown") return { type: "move", index: options.length ? (activeIndex + 1) % options.length : 0 };
  if (key === "ArrowUp") return { type: "move", index: options.length ? (activeIndex - 1 + options.length) % options.length : 0 };
  if (key !== "Enter") return null;
  const option = options[activeIndex];
  if (!option || option.disabled) return null;
  return { type: "choose", value: option.value };
}

export function toggleMultiValue(values: readonly string[], value: string): string[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

export function selectAllVisibleValues(
  values: readonly string[],
  visible: readonly SelectOption[],
): string[] {
  const next = new Set(values);
  for (const option of visible) {
    if (!option.disabled) next.add(option.value);
  }
  return [...next];
}

export function invertVisibleValues(
  values: readonly string[],
  visible: readonly SelectOption[],
): string[] {
  const next = new Set(values);
  for (const option of visible) {
    if (option.disabled) continue;
    if (next.has(option.value)) next.delete(option.value);
    else next.add(option.value);
  }
  return [...next];
}

export function readMultiSearchParam(params: URLSearchParams, key: string): string[] {
  return [...new Set(params.getAll(key).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean))];
}

export function writeMultiSearchParam(params: URLSearchParams, key: string, values: readonly string[]): void {
  params.delete(key);
  const unique = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (unique.length) params.set(key, unique.join(","));
}
