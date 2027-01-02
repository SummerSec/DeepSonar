import assert from "node:assert/strict";
import test from "node:test";
import { config } from "../../config.js";
import { selectModelsForRequirements } from "../provider-adapter/descriptors.js";
import {
  applyProjectAgentAllowlistPatch,
  assertAgentCliAllowlisted,
  assertCredentialAllowlisted,
  parseProjectAgentAllowlist,
  toHubAgentCliCatalog,
  compatibleAgentClisForProvider,
  toHubProviderCatalogEntry,
} from "./policy.js";

test("parse: 缺键视为未配置，CLI 全集，凭据空", () => {
  const allowlist = parseProjectAgentAllowlist({});
  assert.equal(allowlist.configured, false);
  assert.deepEqual(allowlist.enabled_agent_clis, ["pi", "dsh"]);
  assert.deepEqual(allowlist.enabled_credential_ids, []);
});

test("patch: 缺省必须 ∈ 白名单；至少一种 CLI", () => {
  const cfg: Record<string, unknown> = {};
  assert.throws(
    () => applyProjectAgentAllowlistPatch(cfg, { enabled_agent_clis: [] }),
    /至少启用一种 Agent CLI/,
  );
  const allowlist = applyProjectAgentAllowlistPatch(cfg, {
    enabled_agent_clis: ["pi"],
    enabled_credential_ids: ["11111111-1111-4111-8111-111111111111"],
    default_agent_cli: "pi",
    default_credential_id: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(allowlist.default_agent_cli, "pi");
  assert.throws(
    () => applyProjectAgentAllowlistPatch(cfg, { default_agent_cli: "dsh" }),
    /必须属于已启用白名单/,
  );
});

test("model defaults and fallback refs stay paired with the selected Provider", () => {
  const cred = "11111111-1111-4111-8111-111111111111";
  const cfg: Record<string, unknown> = {};
  const allowlist = applyProjectAgentAllowlistPatch(cfg, {
    enabled_agent_clis: ["pi"],
    enabled_credential_ids: [cred],
    default_agent_cli: "pi",
    default_credential_id: cred,
    default_model_ref: "gpt-5",
    fallback_model_refs: ["o4-mini", "gpt-5"],
    allow_model_catalog_passthrough: true,
  });
  assert.equal(allowlist.default_model_ref, "gpt-5");
  assert.deepEqual(allowlist.fallback_model_refs, ["o4-mini", "gpt-5"]);
  assert.equal(allowlist.allow_model_catalog_passthrough, true);
  const cleared = applyProjectAgentAllowlistPatch(cfg, { default_credential_id: null });
  assert.equal(cleared.default_model_ref, null);
  assert.deepEqual(cleared.fallback_model_refs, []);
  assert.equal(Object.hasOwn(cfg, "default_model_ref"), false);
  assert.equal(Object.hasOwn(cfg, "fallback_model_refs"), false);
});

test("patch: shrinking credential whitelist clears paired models but preserves the deny-all key", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const cfg: Record<string, unknown> = {
    enabled_credential_ids: [id], default_credential_id: id,
    default_model_ref: "model-a", fallback_model_refs: ["model-b"],
  };
  applyProjectAgentAllowlistPatch(cfg, { enabled_credential_ids: [] });
  assert.deepEqual(cfg, { enabled_credential_ids: [] });
});

test("patch: explicit model or fallback refs without a default credential are rejected", () => {
  for (const patch of [{ default_model_ref: "model-a" }, { fallback_model_refs: ["model-b"] }]) {
    assert.throws(() => applyProjectAgentAllowlistPatch({}, patch), /必须绑定缺省 Provider/);
  }
});

test("assert: 未配置不阻断；配置后 fail-closed", () => {
  const open = parseProjectAgentAllowlist({});
  assert.doesNotThrow(() => assertAgentCliAllowlisted(open, "pi"));
  assert.doesNotThrow(() => assertCredentialAllowlisted(open, "11111111-1111-4111-8111-111111111111"));

  const closed = parseProjectAgentAllowlist({
    enabled_agent_clis: ["dsh"],
    enabled_credential_ids: ["11111111-1111-4111-8111-111111111111"],
  });
  assert.throws(() => assertAgentCliAllowlisted(closed, "pi"), /不在本项目已启用白名单/);
  assert.throws(
    () => assertCredentialAllowlisted(closed, "22222222-2222-4222-8222-222222222222"),
    /不在本项目已启用 Provider/,
  );
  assert.doesNotThrow(() => assertAgentCliAllowlisted(closed, "dsh"));
  assert.doesNotThrow(() => assertCredentialAllowlisted(closed, "11111111-1111-4111-8111-111111111111"));
});

test("Hub catalog: CLI 与 Provider 条目含缺省标记与并发摘要", () => {
  const cred = "11111111-1111-4111-8111-111111111111";
  const allowlist = parseProjectAgentAllowlist({
    enabled_agent_clis: ["pi", "dsh"],
    enabled_credential_ids: [cred],
    default_agent_cli: "pi",
    default_credential_id: cred,
  });
  const clis = toHubAgentCliCatalog(allowlist);
  assert.equal(clis.find((c) => c.agent_cli === "pi")?.is_default, true);
  assert.equal(clis.find((c) => c.agent_cli === "dsh")?.is_default, false);

  const entry = toHubProviderCatalogEntry({
    id: cred,
    name: "main",
    provider: "anthropic",
    status: "active",
    agent_cli: "pi",
    public_metadata_json: { max_concurrent: 2, model_concurrency: { "claude-opus": 1 } },
    model_catalog_json: ["claude-opus"],
  }, allowlist);
  assert.ok(entry);
  assert.equal(entry!.is_default, true);
  assert.equal(entry!.max_concurrent, 2);
  assert.deepEqual(entry!.model_concurrency, { "claude-opus": 1 });
  assert.deepEqual(entry!.compatible_agent_clis, ["pi"]);
  assert.equal(entry!.models[0]?.model_id, "claude-opus");
  // anthropic provider catalog still supports multiple CLIs, but saved pin stays singleton.
  assert.deepEqual(
    toHubProviderCatalogEntry({
      id: cred,
      name: "dsh-only",
      provider: "anthropic",
      status: "active",
      agent_cli: "dsh",
    }, allowlist)!.compatible_agent_clis,
    ["dsh"],
  );
  // CLI-agnostic credentials (`agent_cli = null`) serve all enabled CLIs supported by their provider.
  assert.deepEqual(
    toHubProviderCatalogEntry({
      id: cred,
      name: "shared-anthropic",
      provider: "anthropic",
      status: "active",
      agent_cli: null,
    }, allowlist)!.compatible_agent_clis,
    ["pi", "dsh"],
  );
  assert.deepEqual(
    toHubProviderCatalogEntry({
      id: cred,
      name: "magpie-gateway",
      provider: "gateway",
      status: "active",
      agent_cli: null,
    }, allowlist)!.compatible_agent_clis,
    ["pi", "dsh"],
  );
  assert.equal(
    toHubProviderCatalogEntry({
      id: "22222222-2222-4222-8222-222222222222",
      name: "other",
      provider: "anthropic",
      status: "active",
      agent_cli: "pi",
    }, allowlist),
    null,
  );
});


test("#2199 目录在有效期边界降为 stale，连接成功不能续期", (t) => {
  const now = Date.parse("2026-12-31T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const boundary = now - config.modelCatalogTtlMs;
  const row = {
    id: "source", name: "合成账号", provider: "gateway", status: "active", health_status: "ok",
    model_catalog_json: ["group/sample"],
  };
  const policy = parseProjectAgentAllowlist({});
  const fresh = toHubProviderCatalogEntry({ ...row, model_catalog_fetched_at: new Date(boundary + 1) }, policy)!;
  assert.equal(fresh.models[0].health_status, "verified");
  const restricted = toHubProviderCatalogEntry({ ...row, model_catalog_fetched_at: new Date(now),
    public_metadata_json: { model_selection_mode: "allowlist", enabled_models: ["permitted"] },
    model_catalog_json: ["group/sample", "permitted"] }, policy);
  assert.deepEqual(restricted?.models.map(model => model.model_id), ["permitted"]);
  for (const stamp of [new Date(boundary), new Date(boundary - 1).toISOString(), null, "invalid"]) {
    const entry = toHubProviderCatalogEntry({ ...row, model_catalog_json: fresh.models, model_catalog_fetched_at: stamp }, policy)!;
    assert.equal(entry.models[0].health_status, "stale");
    assert.deepEqual(selectModelsForRequirements(entry.models, {}), []);
  }
  assert.equal(toHubProviderCatalogEntry({ ...row, health_status: "error", model_catalog_fetched_at: new Date(boundary) }, policy)?.models[0].health_status, "probe_failed");
});

test("#2199 目录容忍一分钟内的时钟领先，异常未来时间不得通过", (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const policy = parseProjectAgentAllowlist({});
  for (const [ahead, expected] of [[1, "verified"], [60_000, "verified"], [60_001, "stale"]] as const) {
    const entry = toHubProviderCatalogEntry({ id: "clock", name: "时钟", provider: "gateway", status: "active",
      health_status: "ok", model_catalog_json: ["test"], model_catalog_fetched_at: new Date(now + ahead) }, policy);
    assert.equal(entry?.models[0].health_status, expected, String(ahead));
  }
});

test("#2199 账号声明不随目录过期，仍服从启用子集、授权和连接健康", () => {
  const row = { id: "configured", name: "合成账号", provider: "gateway", agent_cli: "pi", status: "active",
    health_status: "ok", model_catalog_json: ["pinned", "discovered"], model_catalog_fetched_at: new Date(0) };
  const policy = parseProjectAgentAllowlist({});
  const enabled = { ...row, public_metadata_json: { model_selection_mode: "allowlist", enabled_models: ["pinned"] } };
  const mixed = { ...row, public_metadata_json: { model_selection_mode: "all_discovered", default_model: "pinned" } };
  const health = (account: typeof row, modelId: string) => toHubProviderCatalogEntry(account, policy)?.models
    .find(model => model.model_id === modelId)?.health_status;
  assert.equal(health(mixed, "pinned"), "verified");
  assert.equal(health(mixed, "discovered"), "stale");
  assert.deepEqual(toHubProviderCatalogEntry(enabled, policy)?.models.map(model => model.health_status), ["verified"]);
  assert.equal(toHubProviderCatalogEntry(enabled, parseProjectAgentAllowlist({ enabled_credential_ids: [] })), null);
  const native = { ...row, settings_config_json: { providers: { route: { models: [{ id: "pinned" }] } } } };
  assert.equal(health(native, "pinned"), "verified");
  for (const source of [enabled, mixed, native]) {
    assert.equal(health({ ...source, health_status: "error" }, "pinned"), "probe_failed");
  }
});

test("provider catalog keeps multi-CLI protocol capability without leaking onto credential pin", () => {
  assert.deepEqual(compatibleAgentClisForProvider("anthropic"), ["pi", "dsh"]);
  assert.ok(compatibleAgentClisForProvider("anthropic").includes("pi"));
  const allowlist = parseProjectAgentAllowlist({
    enabled_agent_clis: ["pi", "dsh"],
    enabled_credential_ids: ["11111111-1111-4111-8111-111111111111"],
  });
  const pinned = toHubProviderCatalogEntry({
    id: "11111111-1111-4111-8111-111111111111",
    name: "pi-account",
    provider: "anthropic",
    status: "active",
    agent_cli: "pi",
  }, allowlist);
  assert.deepEqual(pinned!.compatible_agent_clis, ["pi"]);
  assert.ok(!pinned!.compatible_agent_clis.includes("dsh"));
});

test("CLI-only restrictions and preference patches do not freeze credential authorization", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const cfg: Record<string, unknown> = {};
  const policy = applyProjectAgentAllowlistPatch(cfg, {
    enabled_agent_clis: ["pi"], default_agent_cli: "pi", default_credential_id: id,
  });
  assert.equal(policy.configured, true);
  assert.equal(policy.credential_ids_configured, false);
  assert.equal(Object.hasOwn(cfg, "enabled_credential_ids"), false);
  assert.equal(policy.default_credential_id, id);
  assert.doesNotThrow(() => assertCredentialAllowlisted(policy, id));
  assert.ok(toHubProviderCatalogEntry({ id, name: "fake", provider: "anthropic", status: "active", agent_cli: "pi" }, policy));
  assert.equal(toHubProviderCatalogEntry({ id, name: "fake", provider: "anthropic", status: "disabled", agent_cli: "pi" }, policy), null);
});

test("explicit empty or stale credential restrictions remain closed and unchanged", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  for (const ids of [[], [id]]) {
    const cfg = { enabled_credential_ids: ids };
    const policy = parseProjectAgentAllowlist(cfg);
    assert.equal(policy.credential_ids_configured, true);
    assert.throws(() => assertCredentialAllowlisted(policy, "22222222-2222-4222-8222-222222222222"));
    assert.deepEqual(cfg, { enabled_credential_ids: ids });
  }
});

test("catalog reads remain dynamic and never persist current credentials", async () => {
  const { listHubProviderCatalog, listHubAgentCliCatalog, loadProjectAgentAllowlist } = await import("./catalog.js");
  const cfg: Record<string, unknown> = {};
  let rows = [{ id: "11111111-1111-4111-8111-111111111111", name: "fake", provider: "anthropic", status: "active", agent_cli: "pi" }];
  const queries: string[] = [];
  const db = (async (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    queries.push(query);
    if (query.includes("FROM projects")) return [{ config_json: cfg }];
    if (query.includes("FROM credentials")) return rows;
    throw new Error(`unexpected query: ${query}`);
  }) as unknown as Parameters<typeof loadProjectAgentAllowlist>[0];
  assert.equal((await listHubProviderCatalog(db, "project"))[0]?.credential_id, rows[0].id);
  rows = [{ ...rows[0], id: "22222222-2222-4222-8222-222222222222" }];
  assert.equal((await listHubProviderCatalog(db, "project"))[0]?.credential_id, rows[0].id);
  rows = [];
  assert.deepEqual(await listHubProviderCatalog(db, "project"), []);
  assert.equal((await loadProjectAgentAllowlist(db, "project")).configured, false);
  assert.ok((await listHubAgentCliCatalog(db, "project")).every((entry) => !entry.is_default));
  assert.deepEqual(cfg, {});
  assert.ok(queries.every((query) => !/UPDATE|INSERT/.test(query)));
});
