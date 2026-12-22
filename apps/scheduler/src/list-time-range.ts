import { z } from "zod";
import { QueryParameterError } from "./pagination.js";

export type ListTimeRange = { from: string; before: string };

// The browser resolves both local midnights separately, including across DST.
const utcInstant = z.iso.datetime({ precision: 3 });

export function parseListTimeRange({ time_from, time_before }: Record<string, unknown>): ListTimeRange | undefined {
  if (time_from === undefined && time_before === undefined) return undefined;
  const from = utcInstant.safeParse(time_from);
  const before = utcInstant.safeParse(time_before);
  if (!from.success || from.data.startsWith("0000")) throw new QueryParameterError("time_from");
  if (!before.success || before.data <= from.data) throw new QueryParameterError("time_before");
  return { from: from.data, before: before.data };
}
