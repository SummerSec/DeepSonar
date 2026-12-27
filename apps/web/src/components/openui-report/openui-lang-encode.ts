/**
 * OpenUI Lang 确定性序列化辅助函数。
 * 统一转义引号、反斜杠与换行，避免长列表或特殊字符破坏 OpenUI 解析。
 */

export function escapeOpenUIString(raw: unknown): string {
  const s = String(raw ?? "");
  return s
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\r\n", "\\n")
    .replaceAll("\r", "\\n")
    .replaceAll("\n", "\\n");
}

export function openuiQuote(raw: unknown): string {
  return `"${escapeOpenUIString(raw)}"`;
}

export function truncateOpenUIText(raw: unknown, max: number): string {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function serializeOpenUIObject(fields: ReadonlyArray<readonly [string, string | undefined]>): string {
  const entries = fields.filter((pair): pair is readonly [string, string] => pair[1] !== undefined);
  return `{${entries.map(([key, value]) => `${key}: ${value}`).join(", ")}}`;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
