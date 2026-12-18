import assert from "node:assert/strict";
import test from "node:test";
import type { ModelTokenBudget } from "@deepsonar/shared-types";
import { config } from "./config.js";
import {
  admitGatewayRepair,
  assertRepairTokenBudget,
  boundRepairOutput,
  composeRepairTokenBudget,
  computeRepairReservationBound,
  configuredRepairTokenLimit,
  isTrustedAcceptedCompletionReceipt,
  repairEffectIntent,
  type RepairTokenBudget,
} from "./domains/event-ingestion/repair-token-budget.js";
import { completionReceiptId, controlInputDigest } from "./domains/event-ingestion/control-receipt.js";

const budget = (overrides: Partial<RepairTokenBudget> = {}): RepairTokenBudget => ({
  receipt_ref: "fixture", attempt_id: "fixture", limit_tokens: 0,
  known_tokens: 4_000_002, remaining_tokens: null, usage_status: "known", ...overrides,
});

const frozenModelBudget = (
  overrides: Partial<ModelTokenBudget["context_window_tokens"]> = {},
): ModelTokenBudget => ({
  context_window_tokens: {
    configured: null,
    declared: 200_000,
    effective: 200_000,
    source: "provider_declared",
    ...overrides,
  },
  max_output_tokens: {
    configured: null,
    declared: 8_192,
    effective: 8_192,
    source: "provider_declared",
  },
  catalog_revision: "2026-12-09T00:00:00Z",
});

test("repair freezes zero as unlimited and does not reinterpret historical closed policy", () => {
  const original = config.gateway.repairMaxTokens;
  try {
    for (const value of [0, 17]) {
      Object.assign(config.gateway, { repairMaxTokens: value });
      assert.equal(configuredRepairTokenLimit(), value);
    }
    for (const value of [-1, NaN, Infinity, 0.5]) {
      Object.assign(config.gateway, { repairMaxTokens: value });
      assert.equal(configuredRepairTokenLimit(), null);
    }
  } finally { Object.assign(config.gateway, { repairMaxTokens: original }); }
  assert.doesNotThrow(() => assertRepairTokenBudget(budget(), true));
  assert.throws(() => assertRepairTokenBudget(budget({ limit_tokens: null }), true), /frozen repair policy/);
  assert.doesNotThrow(() => assertRepairTokenBudget(budget({ limit_tokens: null }), false));
  assert.throws(() => assertRepairTokenBudget(budget({ limit_tokens: 10, remaining_tokens: 0 }), true), /exhausted/);
  for (const usage_status of ["pending", "unknown"] as const) {
    assert.throws(() => assertRepairTokenBudget(budget({ usage_status }), true), /not settled/);
  }
});

test("完成例外保留原用量状态、调用准入、已耗尽额度和截止时间", () => {
  const unverified = budget({ usage_status: "unknown", known_tokens: 6, limit_tokens: 10 });
  assert.doesNotThrow(() => assertRepairTokenBudget(unverified, false, true));
  assert.equal(unverified.usage_status, "unknown");
  assert.throws(() => assertRepairTokenBudget(unverified, false), { code: "REPAIR_USAGE_UNKNOWN" });
  assert.throws(() => assertRepairTokenBudget(unverified, true, true), { code: "REPAIR_USAGE_UNKNOWN" });
  assert.throws(() => assertRepairTokenBudget({ ...unverified, usage_status: "pending" }, false, true), { code: "REPAIR_USAGE_PENDING" });
  assert.throws(() => assertRepairTokenBudget({ ...unverified, known_tokens: 10 }, false, true), { code: "REPAIR_TOKEN_EXHAUSTED" });
  assert.throws(() => assertRepairTokenBudget({ ...unverified, deadline: "2000-01-01T00:00:00Z" }, false, true), { code: "REPAIR_DEADLINE_EXHAUSTED" });
});

test("ADR 0027 Option A: conservative reservation bound requires verified endpoint/model/protocol upper bound, explicit output cap and no server amplification", () => {
  const verifiedContract = (overrides: Record<string, unknown> = {}) => ({
    schema: "deepsonar.verified-billing-upper-bound/v1",
    verification_source: "platform_verified_endpoint_contract",
    provider: "anthropic",
    model: "claude",
    protocol: "messages",
    endpoint_origin: "http://127.0.0.1:4100",
    max_input_and_cache_tokens: 200_000,
    ...overrides,
  });
  const binding = { provider: "anthropic", model: "claude", upstreamOrigin: "http://127.0.0.1:4100" };
  const snapshot = {
    provider_model: { passthrough: false, health_status: "verified" },
    model_budget: frozenModelBudget(),
    repair_billing_upper_bound: verifiedContract(),
  };
  assert.deepEqual(
    computeRepairReservationBound({ model: "claude", max_tokens: 4096, tools: [{ name: "read", input_schema: {} }, { type: "custom", name: "edit", input_schema: {} }], mcp_servers: [] }, "v1/messages", snapshot, binding),
    {
      boundTokens: 204_096,
      basis: {
        schema: "deepsonar.repair-reservation-bound/v1",
        protocol: "messages",
        provider: "anthropic",
        model: "claude",
        endpoint_origin: "http://127.0.0.1:4100",
        max_input_and_cache_tokens: 200_000,
        upper_bound_source: "platform_verified_endpoint_contract",
        output_cap_tokens: 4096,
      },
    },
  );
  const chatSnapshot = { ...snapshot, repair_billing_upper_bound: verifiedContract({ protocol: "chat/completions" }) };
  assert.equal(computeRepairReservationBound({ max_completion_tokens: 1024, tools: [{ type: "function", function: { name: "f" } }] }, "v1/chat/completions", chatSnapshot, binding)?.boundTokens, 201_024);
  assert.equal(computeRepairReservationBound({ max_tokens: 512, max_completion_tokens: 1024 }, "chat/completions", chatSnapshot, binding)?.boundTokens, 200_512);
  const compSnapshot = { ...snapshot, repair_billing_upper_bound: verifiedContract({ protocol: "completions" }) };
  assert.equal(computeRepairReservationBound({ max_tokens: 512, prompt: "hi" }, "v1/completions", compSnapshot, binding)?.boundTokens, 200_512);
  const respSnapshot = { ...snapshot, repair_billing_upper_bound: verifiedContract({ protocol: "responses" }) };
  assert.equal(computeRepairReservationBound({ max_output_tokens: 2048 }, "v1/responses", respSnapshot, binding)?.boundTokens, 202_048);

  // Conservative rule: a smaller configured hint never under-reserves below verified upper bound or declared window.
  const configuredSmaller = {
    ...snapshot,
    model_budget: frozenModelBudget({ configured: 16_384, declared: 200_000, effective: 16_384, source: "role_config" }),
  };
  assert.equal(computeRepairReservationBound({ max_tokens: 1000 }, "v1/messages", configuredSmaller, binding)?.boundTokens, 201_000);

  // Fail closed when ONLY /models catalog declaration is present (even non-passthrough!), or client-only, or passthrough, or binding/source mismatches.
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {}, binding), null);
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {
    provider_model: { passthrough: false, health_status: "verified" },
    model_budget: frozenModelBudget(),
  }, binding), null, "non-passthrough /models declaration without verified endpoint contract must fail closed");
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {
    ...snapshot,
    repair_billing_upper_bound: verifiedContract({ verification_source: "models_endpoint" }),
  }, binding), null);
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", snapshot), null, "missing runtime binding fails closed");
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", snapshot, { ...binding, provider: "openai" }), null);
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", snapshot, { ...binding, model: "other-model" }), null);
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", snapshot, { ...binding, upstreamOrigin: "http://127.0.0.1:4101" }), null);
  assert.equal(computeRepairReservationBound({ max_completion_tokens: 100 }, "v1/chat/completions", snapshot, binding), null, "protocol mismatch fails closed");
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {
    model_budget: frozenModelBudget({ configured: null, declared: null, effective: null, source: "cli_default" }),
  }, binding), null);
  for (const clientSource of ["job", "role_config", "credential_settings"] as const) {
    assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {
      model_budget: frozenModelBudget({ configured: 16_384, declared: null, effective: 16_384, source: clientSource }),
    }, binding), null, `pure client-configured ${clientSource} without verified contract must fail closed`);
  }
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {
    ...snapshot, provider_model: { passthrough: true },
  }, binding), null);
  assert.equal(computeRepairReservationBound({ max_tokens: 100 }, "v1/messages", {
    ...snapshot, provider_model: { passthrough: false, health_status: "passthrough_allowed" },
  }, binding), null);

  // Fail closed when output cap is missing/invalid, amplification is present, or server-side tools/state exist.
  for (const [path, body, snap] of [
    ["v1/messages", { model: "claude" }, snapshot],
    ["v1/chat/completions", { messages: [] }, chatSnapshot],
    ["v1/responses", { input: "hi" }, respSnapshot],
    ["v1/completions", { max_tokens: 100, prompt: ["a", "b"] }, compSnapshot],
    ["v1/messages", { max_tokens: 0 }, snapshot],
    ["v1/chat/completions", { max_completion_tokens: 100, n: 2 }, chatSnapshot],
    ["v1/chat/completions", { max_completion_tokens: 100, best_of: 2 }, chatSnapshot],
    ["v1/messages", { max_tokens: 100, tools: [{ type: "web_search_20250305", name: "web_search" }] }, snapshot],
    ["v1/responses", { max_output_tokens: 100, tools: [{ type: "web_search" }] }, respSnapshot],
    ["v1/messages", { max_tokens: 100, mcp_servers: [{ name: "remote", url: "https://example.invalid" }] }, snapshot],
    ["v1/responses", { max_output_tokens: 100, previous_response_id: "resp_123" }, respSnapshot],
    ["v1/responses", { max_output_tokens: 100, conversation: "conv_123" }, respSnapshot],
    ["v1/messages", { max_tokens: 100, container: "cntr_123" }, snapshot],
    ["v1/unknown", { max_tokens: 100 }, snapshot],
  ] as const) {
    assert.equal(computeRepairReservationBound(body, path, snap, binding), null, `expected fail-closed null for ${path} ${JSON.stringify(body)}`);
  }

  const intent = repairEffectIntent(budget({ limit_tokens: 500_000, remaining_tokens: 400_000 }), { max_tokens: 4096 }, "v1/messages", snapshot, binding);
  assert.equal(intent.repair_receipt_ref, "fixture");
  assert.equal(intent.repair_reserved_tokens, 400_000);
  assert.equal(intent.repair_reservation_bound_tokens, 204_096);
  assert.ok(intent.repair_reservation_basis);

  // Pre-flight admission check on finite cap + unknown usage: remaining < bound fails closed, remaining === bound succeeds, unbounded fails closed.
  assert.throws(
    () => repairEffectIntent(budget({ limit_tokens: 500_000, remaining_tokens: 204_095, usage_status: "unknown" }), { max_tokens: 4096 }, "v1/messages", snapshot, binding),
    { code: "REPAIR_TOKEN_EXHAUSTED" },
  );
  assert.equal(
    repairEffectIntent(budget({ limit_tokens: 500_000, remaining_tokens: 204_096, usage_status: "unknown" }), { max_tokens: 4096 }, "v1/messages", snapshot, binding).repair_reservation_bound_tokens,
    204_096,
  );
  assert.throws(
    () => repairEffectIntent(budget({ limit_tokens: 500_000, remaining_tokens: 400_000, usage_status: "unknown" }), { max_tokens: 4096, tools: [{ type: "web_search_20250305", name: "web_search" }] }, "v1/messages", snapshot, binding),
    { code: "REPAIR_USAGE_UNKNOWN" },
  );
  assert.throws(
    () => repairEffectIntent(budget({ limit_tokens: 500_000, remaining_tokens: 400_000, usage_status: "unknown" }), { max_tokens: 4096 }, "v1/messages", {
      provider_model: { passthrough: false, health_status: "verified" },
      model_budget: frozenModelBudget(),
    }, binding),
    { code: "REPAIR_USAGE_UNKNOWN" },
  );
});

test("ADR 0027 Option A: three admission buckets (finite bounded, unbounded/message_start, explicit 0 vs historical null)", () => {
  const receipt = (limit: number | null | undefined) => ({
    event_id: "receipt-1",
    payload_json: limit === undefined ? { attempt_id: "att-1" } : { attempt_id: "att-1", repair_token_limit: limit },
  });
  const owner = { attempt_id: "att-1", generation_ref: null, deadline: null };

  // Bucket 1: finite cap + trustworthy frozen bound -> stays unknown, reserves conservatively, admits while remaining > 0.
  const bounded = composeRepairTokenBudget(receipt(10_000), [
    { status: "settled", settlement_status: "settled", total_tokens: "500" },
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: "2000" },
  ], owner);
  assert.equal(bounded.budget.usage_status, "unknown");
  assert.equal(bounded.budget.known_tokens, 500);
  assert.equal(bounded.budget.reserved_tokens, 2000);
  assert.equal(bounded.budget.remaining_tokens, 7500);
  assert.equal(bounded.onlyAccountingPending, true);
  assert.equal(bounded.allUnknownBounded, true);
  assert.equal(bounded.reservedTokens, 2000);
  assert.doesNotThrow(() => assertRepairTokenBudget(bounded.budget, true, bounded.onlyAccountingPending, {
    reservedTokens: bounded.reservedTokens, allUnknownBounded: bounded.allUnknownBounded,
  }));

  // Subsequent bounded reservations exhaust the finite cap -> REPAIR_TOKEN_EXHAUSTED for new requests, completion still allowed while settled known < limit.
  const exhausted = composeRepairTokenBudget(receipt(10_000), [
    { status: "settled", settlement_status: "settled", total_tokens: "500" },
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: "5000" },
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: "4500" },
  ], owner);
  assert.equal(exhausted.budget.usage_status, "unknown");
  assert.equal(exhausted.budget.reserved_tokens, 9500);
  assert.equal(exhausted.budget.remaining_tokens, 0);
  assert.throws(() => assertRepairTokenBudget(exhausted.budget, true, exhausted.onlyAccountingPending, {
    reservedTokens: exhausted.reservedTokens, allUnknownBounded: exhausted.allUnknownBounded,
  }), { code: "REPAIR_TOKEN_EXHAUSTED" });
  assert.doesNotThrow(() => assertRepairTokenBudget(exhausted.budget, false, exhausted.onlyAccountingPending));

  // Authoritative late / out-of-order backfill replaces reservation with actual settled usage without double-counting.
  const backfilled = composeRepairTokenBudget(receipt(10_000), [
    { status: "settled", settlement_status: "settled", total_tokens: "500" },
    { status: "settled", settlement_status: "settled", total_tokens: "120", accounting_pending: false, reservation_bound_tokens: "2000" },
  ], owner);
  assert.equal(backfilled.budget.usage_status, "known");
  assert.equal(backfilled.budget.known_tokens, 620);
  assert.equal(backfilled.budget.reserved_tokens, undefined);
  assert.equal(backfilled.budget.remaining_tokens, 9380);

  // Bucket 2: missing or invalid upper bound fails closed with REPAIR_USAGE_UNKNOWN; never fabricates settled.
  const unbounded = composeRepairTokenBudget(receipt(10_000), [
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: "2000" },
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: null },
  ], owner);
  assert.equal(unbounded.budget.usage_status, "unknown");
  assert.equal(unbounded.budget.remaining_tokens, null);
  assert.equal(unbounded.budget.reserved_tokens, undefined);
  assert.equal(unbounded.allUnknownBounded, false);
  assert.throws(() => assertRepairTokenBudget(unbounded.budget, true, unbounded.onlyAccountingPending, {
    reservedTokens: unbounded.reservedTokens, allUnknownBounded: unbounded.allUnknownBounded,
  }), { code: "REPAIR_USAGE_UNKNOWN" });

  // Counterexample (gateway-repair-usage.test.ts:189-194): partial message_start (10+4+3=17) with remaining 28 & max_tokens 8
  // MUST NOT be treated as a trustworthy upper bound (25 < 28): either null (REPAIR_USAGE_UNKNOWN) or >= 1032 (REPAIR_TOKEN_EXHAUSTED).
  const msgBinding = { provider: "anthropic", model: "claude", upstreamOrigin: "http://127.0.0.1:4100" };
  assert.equal(computeRepairReservationBound({ max_tokens: 8 }, "v1/messages", {}, msgBinding), null);
  assert.equal(computeRepairReservationBound({ max_tokens: 8 }, "v1/messages", {
    provider_model: { passthrough: false, health_status: "verified" },
    model_budget: frozenModelBudget({ declared: 1024, effective: 1024 }),
  }, msgBinding), null);
  const minCtxBound = computeRepairReservationBound({ max_tokens: 8 }, "v1/messages", {
    provider_model: { passthrough: false, health_status: "verified" },
    model_budget: frozenModelBudget({ declared: 1024, effective: 1024 }),
    repair_billing_upper_bound: {
      schema: "deepsonar.verified-billing-upper-bound/v1",
      verification_source: "platform_verified_endpoint_contract",
      provider: "anthropic",
      model: "claude",
      protocol: "messages",
      endpoint_origin: "http://127.0.0.1:4100",
      max_input_and_cache_tokens: 1024,
    },
  }, msgBinding);
  assert.equal(minCtxBound?.boundTokens, 1032);
  const messageStartBlocked = composeRepairTokenBudget(receipt(28), [
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: String(minCtxBound!.boundTokens) },
  ], owner);
  assert.throws(() => assertRepairTokenBudget(messageStartBlocked.budget, true, messageStartBlocked.onlyAccountingPending, {
    reservedTokens: messageStartBlocked.reservedTokens, allUnknownBounded: messageStartBlocked.allUnknownBounded,
  }), { code: "REPAIR_TOKEN_EXHAUSTED" });

  // Concurrent in-flight request still blocks with REPAIR_USAGE_PENDING even when prior unknown rows are bounded.
  const pendingMixed = composeRepairTokenBudget(receipt(10_000), [
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: "2000" },
    { status: "effect_pending", settlement_status: null, total_tokens: null },
  ], owner);
  assert.equal(pendingMixed.budget.usage_status, "unknown");
  assert.equal(pendingMixed.hasPending, true);
  assert.equal(pendingMixed.onlyAccountingPending, false);
  assert.throws(() => assertRepairTokenBudget(pendingMixed.budget, true, pendingMixed.onlyAccountingPending, {
    reservedTokens: pendingMixed.reservedTokens, allUnknownBounded: pendingMixed.allUnknownBounded, hasPending: pendingMixed.hasPending,
  }), { code: "REPAIR_USAGE_PENDING" });
  assert.throws(() => assertRepairTokenBudget(pendingMixed.budget, false, pendingMixed.onlyAccountingPending, {
    hasPending: pendingMixed.hasPending,
  }), { code: "REPAIR_USAGE_PENDING" });

  // Bucket 3: explicit 0 (unlimited) allows new requests on accounting-pending unknown while staying unknown,
  // whereas non-accounting unknown stays REPAIR_USAGE_UNKNOWN and historical null/missing stays REPAIR_TOKEN_LIMIT_UNCONFIGURED.
  const unlimitedAccounting = composeRepairTokenBudget(receipt(0), [
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: null },
  ], owner);
  assert.equal(unlimitedAccounting.budget.usage_status, "unknown");
  assert.equal(unlimitedAccounting.budget.limit_tokens, 0);
  assert.doesNotThrow(() => assertRepairTokenBudget(unlimitedAccounting.budget, true, unlimitedAccounting.onlyAccountingPending));
  assert.throws(() => assertRepairTokenBudget({ ...unlimitedAccounting.budget, deadline: "2000-01-01T00:00:00Z" }, true, true), {
    code: "REPAIR_DEADLINE_EXHAUSTED",
  });

  const unlimitedNonAccounting = composeRepairTokenBudget(receipt(0), [
    { status: "settled", settlement_status: "not_reported", total_tokens: "0", accounting_pending: false },
  ], owner);
  assert.throws(() => assertRepairTokenBudget(unlimitedNonAccounting.budget, true, unlimitedNonAccounting.onlyAccountingPending), {
    code: "REPAIR_USAGE_UNKNOWN",
  });

  for (const missingLimit of [null, undefined] as const) {
    const historical = composeRepairTokenBudget(receipt(missingLimit), [
      { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: "2000" },
    ], owner);
    assert.throws(() => assertRepairTokenBudget(historical.budget, true, historical.onlyAccountingPending, {
      reservedTokens: historical.reservedTokens, allUnknownBounded: historical.allUnknownBounded,
    }), { code: "REPAIR_TOKEN_LIMIT_UNCONFIGURED" });
  }
});

test("unlimited output keeps caller caps and requests authoritative streaming usage", () => {
  const input = { messages: [], stream: true };
  assert.deepEqual(boundRepairOutput(input, "v1/chat/completions", null), {
    ...input, stream_options: { include_usage: true },
  });
  assert.deepEqual(input, { messages: [], stream: true }, "caller input is not mutated");
  for (const [path, field] of [["v1/messages", "max_tokens"], ["v1/responses", "max_output_tokens"], ["v1/chat/completions", "max_completion_tokens"]]) {
    assert.deepEqual(boundRepairOutput({}, path, null), {});
    assert.deepEqual(boundRepairOutput({ [field]: 500 }, path, null), { [field]: 500 });
    assert.deepEqual(boundRepairOutput({ [field]: 500 }, path, 7), { [field]: 7 });
    assert.deepEqual(boundRepairOutput({}, path, 7), { [field]: 7 });
  }
  assert.deepEqual(boundRepairOutput({ max_tokens: 500 }, "chat/completions", null), { max_tokens: 500 });
  assert.deepEqual(boundRepairOutput({ max_tokens: 500, max_completion_tokens: 20 }, "chat/completions", null), { max_tokens: 20 });
  assert.deepEqual(boundRepairOutput({ prompt: "fixture" }, "completions", null), { prompt: "fixture" });
  for (const extra of [{ n: 8 }, { best_of: 8 }, { max_tokens: -1 }, { max_completion_tokens: 0 }]) {
    assert.throws(() => boundRepairOutput(extra, "chat/completions", null), /Repair/);
  }
  assert.throws(() => boundRepairOutput({}, "unsupported", null), /unsupported/);
});

test("#1519 repair_token_limit === 0 with in-flight effect_pending still fails closed with REPAIR_USAGE_PENDING", () => {
  const receipt = (limit: number | null | undefined) => ({
    event_id: "receipt-1519",
    payload_json: limit === undefined ? { attempt_id: "att-1" } : { attempt_id: "att-1", repair_token_limit: limit },
  });
  const owner = { attempt_id: "att-1", generation_ref: null, deadline: null };

  // Explicit unlimited (0) + in-flight effect_pending MUST NOT bypass REPAIR_USAGE_PENDING.
  const unlimitedPending = composeRepairTokenBudget(receipt(0), [
    { status: "settled", settlement_status: "settled", total_tokens: "120" },
    { status: "effect_pending", settlement_status: null, total_tokens: null },
  ], owner);
  assert.equal(unlimitedPending.budget.usage_status, "pending");
  assert.equal(unlimitedPending.hasPending, true);
  assert.throws(() => assertRepairTokenBudget(unlimitedPending.budget, true, unlimitedPending.onlyAccountingPending, {
    hasPending: unlimitedPending.hasPending,
  }), { code: "REPAIR_USAGE_PENDING" });
  assert.throws(() => assertRepairTokenBudget(unlimitedPending.budget, false, unlimitedPending.onlyAccountingPending, {
    hasPending: unlimitedPending.hasPending,
  }), { code: "REPAIR_USAGE_PENDING" });

  // Explicit unlimited (0) + effect_pending + accounting_pending unknown MUST still reject REPAIR_USAGE_PENDING.
  const unlimitedPendingAndAccounting = composeRepairTokenBudget(receipt(0), [
    { status: "effect_pending", settlement_status: null, total_tokens: null },
    { status: "unknown", settlement_status: "unknown", total_tokens: "0", accounting_pending: true, reservation_bound_tokens: null },
  ], owner);
  assert.equal(unlimitedPendingAndAccounting.budget.usage_status, "unknown");
  assert.equal(unlimitedPendingAndAccounting.hasPending, true);
  assert.throws(() => assertRepairTokenBudget(
    unlimitedPendingAndAccounting.budget, true, unlimitedPendingAndAccounting.onlyAccountingPending,
    { hasPending: unlimitedPendingAndAccounting.hasPending },
  ), { code: "REPAIR_USAGE_PENDING" });
});

test("#1674 isTrustedAcceptedCompletionReceipt requires exact job/attempt/snapshot/eventId and accepted=true", () => {
  const jobId = "00000000-0000-4000-8000-000000001674";
  const attemptId = "00000000-0000-4000-8000-000000000001";
  const otherAttemptId = "00000000-0000-4000-8000-000000000002";
  const key = "00000000-0000-4000-8000-000000000099";
  const snapshotDigest = "sha256-fixture";
  const eventId = completionReceiptId(jobId, key);
  const validPayload = {
    v: 1,
    operation: "mark_job_done",
    idempotency_key: key,
    attempt_id: attemptId,
    snapshot_digest: snapshotDigest,
    status: "persisted_deferred",
    result: { statusCode: 200, body: { accepted: true } },
  };
  assert.equal(isTrustedAcceptedCompletionReceipt({ jobId, attemptId, snapshotDigest, eventId, payload: validPayload }), true);
  assert.equal(isTrustedAcceptedCompletionReceipt({ jobId, attemptId: otherAttemptId, snapshotDigest, eventId, payload: validPayload }), false, "historical attempt receipt must not match current attempt");
  assert.equal(isTrustedAcceptedCompletionReceipt({ jobId, attemptId, snapshotDigest: "other-snapshot", eventId, payload: validPayload }), false, "mismatched snapshot must not match");
  assert.equal(isTrustedAcceptedCompletionReceipt({ jobId, attemptId, snapshotDigest, eventId: "00000000-0000-4000-8000-000000000000", payload: validPayload }), false, "forged event_id must not match");
  assert.equal(isTrustedAcceptedCompletionReceipt({ jobId, attemptId, snapshotDigest, eventId, payload: { ...validPayload, status: "rejected" } }), false);
  assert.equal(isTrustedAcceptedCompletionReceipt({ jobId, attemptId, snapshotDigest, eventId, payload: { ...validPayload, result: { statusCode: 200, body: { accepted: false } } } }), false);
});

test("#1674 admitGatewayRepair 已有修复预算分支保持同 Job 保守拒绝，跨 Attempt 与 repair_generation 仍返回 COMPLETION_ALREADY_ACCEPTED", async () => {
  const jobId = "00000000-0000-4000-8000-000000001674";
  const attempt1 = "00000000-0000-4000-8000-000000000001";
  const attempt2 = "00000000-0000-4000-8000-000000000002";
  const key = "00000000-0000-4000-8000-000000000099";
  const snapshot = { agent_cli: "pi", model: "fixture" };
  const snapshotDigest = controlInputDigest(snapshot);
  const acceptedEventId = completionReceiptId(jobId, key);

  const makeMockDb = (opts: {
    hasRejectedBudget: boolean;
    generationOwnerAttemptId?: string;
    acceptedAttemptId: string;
  }) => ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/gu, " ").trim();
    if (query.startsWith("SELECT status,lease_expires_at")) {
      return Promise.resolve([{ status: "running", leased: true, within_time: true, agent_snapshot_json: snapshot }]);
    }
    if (query === "SELECT COALESCE(budget_owner_job_id,id) AS root FROM jobs WHERE id=?") {
      return Promise.resolve([{ root: jobId }]);
    }
    if (query === "SELECT id FROM jobs WHERE id=? OR budget_owner_job_id=? ORDER BY created_at,id") {
      return Promise.resolve([{ id: jobId }]);
    }
    if (query.includes("payload_json->>'status'='rejected'")) {
      return Promise.resolve(opts.hasRejectedBudget ? [{
        event_id: "00000000-0000-4000-8000-000000000010",
        payload_json: { attempt_id: attempt1, repair_token_limit: 1000, execution_deadline: new Date(Date.now() + 60_000).toISOString() },
      }] : []);
    }
    if (query.startsWith("COALESCE(e.status='unknown'")) {
      return query;
    }
    if (query.includes("FROM job_attempt_effects e")) {
      return Promise.resolve([]);
    }
    if (query.includes("subtype'='repair_generation'")) {
      return Promise.resolve(opts.generationOwnerAttemptId ? [{
        event_id: "00000000-0000-4000-8000-000000000020",
        payload_json: { deadline: new Date(Date.now() + 60_000).toISOString() },
        owner: opts.generationOwnerAttemptId,
      }] : []);
    }
    if (query.startsWith("SELECT id FROM job_attempts")) {
      return Promise.resolve([{ id: values[0] }]);
    }
    if (query.includes("AND attempt_id=?") && query.includes("payload_json->>'status'='persisted_deferred'")) {
      return Promise.resolve(values[1] === opts.acceptedAttemptId ? [{
        event_id: acceptedEventId,
        payload_json: {
          v: 1, operation: "mark_job_done", idempotency_key: key,
          attempt_id: opts.acceptedAttemptId, snapshot_digest: snapshotDigest,
          status: "persisted_deferred", result: { statusCode: 200, body: { accepted: true } },
        },
      }] : []);
    }
    if (query.startsWith("SELECT event_id FROM events WHERE job_id=?") && query.includes("payload_json->>'status'='persisted_deferred'")) {
      return Promise.resolve([{ event_id: acceptedEventId }]);
    }
    throw new Error(`Unexpected query in #1674 unit test: ${query}`);
  }) as unknown as Parameters<typeof admitGatewayRepair>[0];

  for (const lock of [true, false]) {
    // 1. 已有修复预算 + repair_generation 移交到 attempt2，但 Job 已有 attempt1 的 persisted_deferred 回执：仍保守拒绝
    await assert.rejects(
      admitGatewayRepair(makeMockDb({ hasRejectedBudget: true, generationOwnerAttemptId: attempt2, acceptedAttemptId: attempt1 }), jobId, attempt2, { lock }),
      { code: "COMPLETION_ALREADY_ACCEPTED" },
    );

    // 2. 已有修复预算 + 未移交 repair_generation，attempt 变化：在预算归属检查即拒绝
    await assert.rejects(
      admitGatewayRepair(makeMockDb({ hasRejectedBudget: true, acceptedAttemptId: attempt1 }), jobId, attempt2, { lock }),
      { code: "REPAIR_ATTEMPT_CHANGED" },
    );

    // 3. 无修复预算 + 当前 attempt1 有可信 accepted 回执：拒绝；历史 attempt1 回执不匹配 attempt2
    await assert.rejects(
      admitGatewayRepair(makeMockDb({ hasRejectedBudget: false, acceptedAttemptId: attempt1 }), jobId, attempt1, { lock }),
      { code: "COMPLETION_ALREADY_ACCEPTED" },
    );
    assert.equal(
      await admitGatewayRepair(makeMockDb({ hasRejectedBudget: false, acceptedAttemptId: attempt1 }), jobId, attempt2, { lock }),
      null,
    );
  }
});
