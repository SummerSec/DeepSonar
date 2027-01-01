import { z } from "zod";

export const VerificationEscalationRule = z.object({
  v: z.literal(1).optional(),
  policy_gap_promote_threshold: z.number().int().min(1).max(1000),
}).strict();
