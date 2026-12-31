import type { MigrationConnection } from "./migration-runner.js";

// 读新基线的真实外键，复制排序和回填校验使用同一份定义。
export async function readForeignKeys(db: MigrationConnection) {
  return db<{ from: string; to: string; recheck: string }>`
    SELECT child.relname AS "from", parent.relname AS "to",
      format('ALTER TABLE public.%1$I DROP CONSTRAINT %2$I, ADD CONSTRAINT %2$I %3$s;',
        child.relname, k.conname, pg_get_constraintdef(k.oid)) AS recheck
    FROM pg_constraint k
    JOIN pg_class child ON child.oid = k.conrelid
    JOIN pg_class parent ON parent.oid = k.confrelid
    WHERE k.contype = 'f' AND child.relnamespace = 'public'::regnamespace
    ORDER BY k.oid`;
}

export function topologicalCopyOrder(tables: string[], foreignKeys: Array<{ from: string; to: string }>): string[] {
  const tableSet = new Set(tables);
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const table of tables) {
    incoming.set(table, 0);
    outgoing.set(table, []);
  }
  for (const { from, to } of foreignKeys) {
    if (from === to || !tableSet.has(from) || !tableSet.has(to)) continue;
    outgoing.get(to)?.push(from);
    incoming.set(from, (incoming.get(from) ?? 0) + 1);
  }
  const ready = tables.filter((table) => (incoming.get(table) ?? 0) === 0).sort((left, right) => left.localeCompare(right));
  const ordered: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift();
    if (!current) break;
    ordered.push(current);
    for (const next of outgoing.get(current) ?? []) {
      const remaining = (incoming.get(next) ?? 0) - 1;
      incoming.set(next, remaining);
      if (remaining === 0) ready.push(next);
      ready.sort((left, right) => left.localeCompare(right));
    }
  }
  for (const table of tables) {
    if (!ordered.includes(table)) ordered.push(table);
  }
  return ordered;
}
