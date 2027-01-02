/** 围栏起行 → 结束行（含）。未闭合时保留到文末。 */
export function markdownFences(lines: readonly string[]): Map<number, number> {
  const fences = new Map<number, number>();
  let open: { line: number; marker: string } | undefined;
  for (const [line, text] of lines.entries()) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
    if (!match) continue;
    const [, marker, info] = match;
    if (!open) {
      if (marker[0] === "`" && info.includes("`")) continue;
      open = { line, marker };
    } else if (marker.startsWith(open.marker) && !info.trim()) {
      fences.set(open.line, line);
      open = undefined;
    }
  }
  if (open) fences.set(open.line, lines.length);
  return fences;
}
