export const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = typeof APPEARANCES[number];
const key = "deepsonar:appearance";

export function readAppearance(storage: Pick<Storage, "getItem"> = localStorage): Appearance {
  const saved = storage.getItem(key);
  return APPEARANCES.find(mode => mode === saved) ?? "system";
}

export function applyAppearance(mode: Appearance, dark: boolean) {
  document.documentElement.dataset.colorScheme = mode === "system" ? (dark ? "dark" : "light") : mode;
}

export function nextAppearance(mode: Appearance): Appearance {
  return APPEARANCES[(APPEARANCES.indexOf(mode) + 1) % APPEARANCES.length];
}

export function chooseAppearance(mode: Appearance) {
  localStorage.setItem(key, mode);
  applyAppearance(mode, matchMedia("(prefers-color-scheme: dark)").matches);
}
