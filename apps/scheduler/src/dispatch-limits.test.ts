import assert from "node:assert/strict";
import test from "node:test";
import { config } from "./config.js";
import {
  asConcurrencyLimit,
  effectiveProjectJobLimit,
  globalRules,
  mergeGlobalRulesPatch,
  rulesForProject,
  scrubLeftoverRulesJson,
  scrubLeftoverStoredRules,
  scrubRedundantConfigSurface,
  stripFindingProtocolFromRules,
} from "./core.js";
import {
  dispatchSkipReason,
  dispatchSlots,
  projectJobLimitForCandidate,
  provisionSlots,
  scanDispatchPages,
  type DispatchCounts,
} from "./dispatcher.js";
import { sql } from "./db.js";
import { armedUntilForTests, bindScheduleWake, clearScheduleWake, noteClaimContentionWake, noteCredentialCapacityWake, noteScheduleWakeAt, refreshScheduleWakeFromDb, setKnowledgeWakeProbeForTests, unbindScheduleWake } from "./schedule-wake.js";
import { parseConcurrencyRulesPatch } from "./domains/settings/routes.js";
import { GlobalRulesPatch, GlobalSettingsPatchBody } from "./settings-validation.js";
import { accumulateDispatchCounts } from "./dispatch-active-concurrency.js";
import { providerConcurrencyLimits } from "./credentials.js";

function emptyCounts(): DispatchCounts {
  return {
    project: new Map(),
    provider: new Map(),
    credential: new Map(),
    model: new Map(),
    cli: new Map(),
  };
}

test("已到期任务保留后续定时器，临近到期的任务按原时间唤起", t => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  let wakes = 0;
  bindScheduleWake(() => { wakes++; });
  try {
    noteScheduleWakeAt(now + 60_000);
    noteScheduleWakeAt(now);
    assert.equal(wakes, 1);
    assert.equal(armedUntilForTests(), now + 60_000);
    noteScheduleWakeAt(now + 10);
    assert.equal(wakes, 1);
    assert.equal(armedUntilForTests(), now + 10);
  } finally { unbindScheduleWake(); }
});

test("读取定时失败只重读数据库，成功或停机后停止退避", async t => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
  let reads = 0, wakes = 0;
  const db = (async () => {
    if (++reads < 3) throw new Error("测试读取中断");
    return [{ start_at: new Date(now - 1).toISOString() }];
  }) as unknown as typeof sql;
  bindScheduleWake(() => { wakes++; });
  setKnowledgeWakeProbeForTests(async () => null);
  try {
    await refreshScheduleWakeFromDb(undefined, db);
    assert.equal(wakes, 0);
    t.mock.timers.tick(1_000);
    await new Promise<void>(r => setImmediate(r));
    assert.equal(reads, 2);
    t.mock.timers.tick(2_000);
    await new Promise<void>(r => setImmediate(r));
    assert.deepEqual([reads, wakes], [3, 1]);
    t.mock.timers.tick(60_000);
    assert.equal(reads, 3);
    reads = 0;
    await refreshScheduleWakeFromDb(undefined, db);
    unbindScheduleWake();
    t.mock.timers.tick(60_000);
    assert.equal(reads, 1);
  } finally { unbindScheduleWake(); setKnowledgeWakeProbeForTests(null); }
});

test("换了 Dispatcher 后，旧查询无法覆盖新时钟", async () => {
  let resolveOld!: (rows: { start_at: string }[]) => void;
  const oldRead = new Promise<{ start_at: string }[]>(resolve => { resolveOld = resolve; });
  const later = Date.now() + 90_000;
  let wakes = 0;
  bindScheduleWake(() => {});
  setKnowledgeWakeProbeForTests(async () => null);
  try {
    const stale = refreshScheduleWakeFromDb(undefined, (() => oldRead) as unknown as typeof sql);
    unbindScheduleWake();
    bindScheduleWake(() => { wakes++; });
    await refreshScheduleWakeFromDb(undefined, fakeDb([{ start_at: new Date(later).toISOString() }]));
    resolveOld([{ start_at: new Date(0).toISOString() }]);
    await stale;
    assert.equal(armedUntilForTests(), later);
    assert.equal(wakes, 0);
  } finally { unbindScheduleWake(); setKnowledgeWakeProbeForTests(null); }
});

test("claim contention wake coalesces, stays separate from schedules and stops with Dispatcher", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wakes = 0;
  try {
    noteClaimContentionWake(); // No Dispatcher owns a timer before bind.
    bindScheduleWake(() => { wakes++; });
    t.mock.timers.tick(1_000);
    assert.equal(wakes, 0);
    noteScheduleWakeAt(Date.now() + 60_000);
    for (let index = 0; index < 100; index++) noteClaimContentionWake();
    clearScheduleWake(); // Refreshing task deadlines must not erase a lock retry.
    t.mock.timers.tick(1_000);
    assert.equal(wakes, 1);
    t.mock.timers.tick(60_000);
    assert.equal(wakes, 1, "an idle queue does not become a polling loop");
    noteClaimContentionWake();
    unbindScheduleWake();
    bindScheduleWake(() => { wakes++; });
    t.mock.timers.tick(1_000);
    assert.equal(wakes, 1, "stopped generation cannot wake a replacement Dispatcher");
    noteClaimContentionWake();
    t.mock.timers.tick(1_000);
    assert.equal(wakes, 2);
  } finally { unbindScheduleWake(); }
});

test("#1078 capacity wake coalesces at five seconds and stops with Dispatcher", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wakes = 0;
  try {
    bindScheduleWake(() => { wakes++; });
    for (let index = 0; index < 100; index++) noteCredentialCapacityWake();
    clearScheduleWake();
    t.mock.timers.tick(4_999);
    assert.equal(wakes, 0);
    t.mock.timers.tick(1);
    assert.equal(wakes, 1);
    t.mock.timers.tick(60_000);
    assert.equal(wakes, 1, "only a new observed capacity block rearms the timer");
    noteCredentialCapacityWake();
    unbindScheduleWake();
    bindScheduleWake(() => { wakes++; });
    t.mock.timers.tick(5_000);
    assert.equal(wakes, 1, "a stopped generation cannot wake its replacement");
  } finally { unbindScheduleWake(); }
});

function fakeDb(result: unknown, projectResult?: unknown) {
  return ((strings: TemplateStringsArray) => {
    const query = strings.join("");
    return Promise.resolve(query.includes("FROM projects") ? projectResult ?? [] : result);
  }) as unknown as typeof sql;
}

test("stored null overrides finite environment and omission preserves explicit environment", async () => {
  const previous = { ...config.limits };
  try {
    Object.assign(config.limits, { maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: 2 });
    const legacyEmpty = await globalRules(fakeDb([{ rules_json: {} }]));
    assert.deepEqual([legacyEmpty.maxGlobalJobs, legacyEmpty.maxJobsPerProject, legacyEmpty.maxConcurrentProvisioning], [null, null, 2]);
    const legacyConfigured = await globalRules(fakeDb([{ rules_json: { maxConcurrentProvisioning: 4 } }]));
    assert.deepEqual([legacyConfigured.maxGlobalJobs, legacyConfigured.maxJobsPerProject, legacyConfigured.maxConcurrentProvisioning], [null, null, 4]);
    const legacyUnlimited = await globalRules(fakeDb([{ rules_json: { maxConcurrentProvisioning: null } }]));
    assert.deepEqual([legacyUnlimited.maxGlobalJobs, legacyUnlimited.maxJobsPerProject, legacyUnlimited.maxConcurrentProvisioning], [null, null, null]);

    Object.assign(config.limits, { maxGlobalJobs: 20, maxJobsPerProject: 5, maxConcurrentProvisioning: 2 });
    const inherited = await globalRules(fakeDb([{ rules_json: {} }]));
    assert.deepEqual([inherited.maxGlobalJobs, inherited.maxJobsPerProject, inherited.maxConcurrentProvisioning], [20, 5, 2]);
    const unlimited = await globalRules(fakeDb([{ rules_json: { maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: null } }]));
    assert.deepEqual([unlimited.maxGlobalJobs, unlimited.maxJobsPerProject, unlimited.maxConcurrentProvisioning], [null, null, null]);
  } finally { Object.assign(config.limits, previous); }
});

test("null global caps preserve independent project, CLI, provider and account gates", async () => {
  const rules = await globalRules(fakeDb([{ rules_json: {
    maxGlobalJobs: null, maxJobsPerProject: null, maxConcurrentProvisioning: null,
    maxConcurrentByAgentCli: { pi: 1 }, maxConcurrentByProvider: { openai: 2 },
  } }]));
  assert.equal(rules.maxGlobalJobs, null);
  assert.equal(rules.maxJobsPerProject, null);
  assert.equal(rules.maxConcurrentProvisioning, null);
  assert.equal(dispatchSlots(null, 1001), Infinity);
  assert.equal(provisionSlots(null, 1001), Infinity);
  assert.deepEqual(effectiveProjectJobLimit(null, null), { limit: null, source: "global" });
  assert.deepEqual(effectiveProjectJobLimit(null, 3), { limit: 3, source: "project" });
  assert.deepEqual(effectiveProjectJobLimit(null, 0), { limit: 0, source: "project" });
  const candidate = { project_id: "p", agent_cli: "pi", credential_provider: "openai",
    credential_id: "c", model: "m", credential_metadata: { max_concurrent: 1 } };
  const counts = emptyCounts();
  assert.equal(dispatchSkipReason(candidate, counts, rules, null), null);
  assert.equal(dispatchSkipReason(candidate, counts, rules, 0), "project");
  counts.cli.set("pi", 1);
  assert.equal(dispatchSkipReason(candidate, counts, rules, null), "agent_cli");
  counts.credential.set("c", 1);
  assert.equal(dispatchSkipReason(candidate, counts, rules, null), "credential");
  counts.provider.set("openai", 2);
  assert.equal(dispatchSkipReason(candidate, counts, rules, null), "provider");
});

test("effective global caps allow four claude-code jobs when project cap is four", async () => {
  const rules = await globalRules(
    fakeDb([
      {
        rules_json: {
          maxGlobalJobs: 4,
          maxJobsPerProject: 8,
          maxConcurrentProvisioning: 4,
          maxConcurrentByAgentCli: { "claude-code": 4 },
        },
      },
    ]),
  );
  assert.equal(rules.maxGlobalJobs, 4);
  assert.equal(rules.maxJobsPerProject, 4);
  assert.equal(dispatchSlots(rules.maxGlobalJobs, 0), 4);
  assert.equal(provisionSlots(rules.maxConcurrentProvisioning, 0), 4);

  const counts = emptyCounts();
  const candidate = {
    project_id: "project-1",
    agent_cli: "claude-code",
    credential_provider: "",
    credential_id: "",
    model: "",
    credential_metadata: {},
  };
  for (let i = 0; i < 4; i += 1) {
    assert.equal(dispatchSkipReason(candidate, counts, rules, rules.maxJobsPerProject), null);
    counts.project.set("project-1", (counts.project.get("project-1") ?? 0) + 1);
    counts.cli.set("claude-code", (counts.cli.get("claude-code") ?? 0) + 1);
  }
  assert.equal(dispatchSkipReason(candidate, counts, rules, rules.maxJobsPerProject), "project");
});

test("CLI cap blocks the fifth job even when project cap is higher", async () => {
  const rules = await globalRules(
    fakeDb([
      {
        rules_json: {
          maxGlobalJobs: 8,
          maxJobsPerProject: 8,
          maxConcurrentProvisioning: 4,
          maxConcurrentByAgentCli: { pi: 4 },
        },
      },
    ]),
  );
  const counts = emptyCounts();
  counts.cli.set("pi", 4);
  assert.equal(
    dispatchSkipReason(
      {
        project_id: "project-1",
        agent_cli: "pi",
        credential_provider: "",
        credential_id: "",
        model: "",
        credential_metadata: {},
      },
      counts,
      rules,
      rules.maxJobsPerProject,
    ),
    "agent_cli",
  );
});

test("project cap of two blocks the third job", async () => {
  const rules = await globalRules(
    fakeDb([
      {
        rules_json: {
          maxGlobalJobs: 4,
          maxJobsPerProject: 2,
          maxConcurrentProvisioning: 4,
          maxConcurrentByAgentCli: {},
        },
      },
    ]),
  );
  const counts = emptyCounts();
  counts.project.set("project-1", 2);
  assert.equal(
    dispatchSkipReason(
      {
        project_id: "project-1",
        agent_cli: "claude-code",
        credential_provider: "",
        credential_id: "",
        model: "",
        credential_metadata: {},
      },
      counts,
      rules,
      rules.maxJobsPerProject,
    ),
    "project",
  );
});

test("model concurrency uses upstream model while preserving the CLI selector", () => {
  const counts = emptyCounts();
  counts.model.set("credential-1\u0000grok-4.5", 1);
  assert.equal(
    dispatchSkipReason(
      {
        project_id: "project-1",
        agent_cli: "claude-code",
        credential_provider: "anthropic",
        credential_id: "credential-1",
        model: "fable",
        upstream_model: "grok-4.5",
        credential_metadata: { model_concurrency: { "grok-4.5": 1 } },
      },
      counts,
      {
        maxConcurrentByProvider: {},
        maxConcurrentByAgentCli: {},
      },
      8,
    ),
    "model",
  );
});

test("paged scan continues past a 500-job ineligible head", () => {
  const head = Array.from({ length: 500 }, (_, index) => ({ eligible: false, index }));
  const tail = [{ eligible: true, index: 500 }];
  assert.deepEqual(
    scanDispatchPages([head, tail], 1, (candidate) => candidate.eligible),
    tail,
  );
});

test("globalRules reads changed settings on the next claim without a process restart", async () => {
  let rows: unknown[] = [{ rules_json: { maxGlobalJobs: 4, maxJobsPerProject: 4, maxConcurrentProvisioning: 3 } }];
  const db = ((strings: TemplateStringsArray) => {
    void strings;
    return Promise.resolve(rows);
  }) as unknown as typeof sql;
  assert.equal((await globalRules(db)).maxGlobalJobs, 4);
  assert.equal((await globalRules(db)).maxConcurrentProvisioning, 3);
  rows = [{ rules_json: { maxGlobalJobs: 6, maxJobsPerProject: 2, maxConcurrentProvisioning: 5 } }];
  const changed = await globalRules(db);
  assert.equal(changed.maxGlobalJobs, 6);
  assert.equal(changed.maxJobsPerProject, 2);
  assert.equal(changed.maxConcurrentProvisioning, 5);
});

test("missing caps inherit explicit env and invalid persisted caps reject dispatch", async () => {
  const global = await globalRules(fakeDb([{ rules_json: {} }]));
  assert.equal(global.maxGlobalJobs, config.limits.maxGlobalJobs);
  assert.equal(global.maxJobsPerProject, config.limits.maxJobsPerProject === null
    ? config.limits.maxGlobalJobs : config.limits.maxGlobalJobs === null
      ? config.limits.maxJobsPerProject : Math.min(config.limits.maxGlobalJobs, config.limits.maxJobsPerProject));
  assert.equal(global.maxConcurrentProvisioning, config.limits.maxConcurrentProvisioning);
  for (const invalid of [-1, 0, 1001, "4", true, {}]) {
    await assert.rejects(globalRules(fakeDb([{ rules_json: { maxGlobalJobs: invalid } }])), /Invalid concurrency limit/);
  }
  assert.equal(global.maxNoProgressRounds, 2);
  const noProgressOff = await globalRules(fakeDb([{ rules_json: { maxNoProgressRounds: 0 } }]));
  assert.equal(noProgressOff.maxNoProgressRounds, 0);
  assert.equal(global.maxHubRounds, config.hub.maxRounds, "unset persisted hub rounds inherit env/default");
  const unlimitedHub = await globalRules(fakeDb([{ rules_json: { maxHubRounds: "unlimited" } }]));
  assert.equal(unlimitedHub.maxHubRounds, 0);
  const finiteHub = await globalRules(fakeDb([{ rules_json: { maxHubRounds: 3 } }]));
  assert.equal(finiteHub.maxHubRounds, 3);
  await assert.rejects(globalRules(fakeDb([{ rules_json: { maxHubRounds: -1 } }])), /Invalid maxHubRounds/);
  assert.throws(() => asConcurrencyLimit("not-a-number", 6));

  const project = await rulesForProject(
    fakeDb(
      [{ rules_json: { maxGlobalJobs: 4, maxJobsPerProject: 3 } }],
      [{ config_json: { rules: { maxGlobalJobs: 999, maxJobsPerProject: 999 } } }],
    ),
    "project-1",
  );
  assert.equal(project.maxGlobalJobs, 4);
  assert.equal(project.maxJobsPerProject, 3);
  assert.equal(project.maxConcurrentJobs, 3);
  assert.equal(project.maxConcurrentJobsSource, "global");
  assert.equal(project.maxConcurrentProvisioning, config.limits.maxConcurrentProvisioning);
});

test("concurrency caps accept null and reject invalid finite values", () => {
  assert.throws(() => asConcurrencyLimit(true, 6));
  assert.throws(() => asConcurrencyLimit({}, 6));
  assert.equal(asConcurrencyLimit(null, 6), null);
  assert.throws(() => parseConcurrencyRulesPatch({ maxGlobalJobs: true }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxGlobalJobs: {} }));
  assert.deepEqual(parseConcurrencyRulesPatch({ maxGlobalJobs: null }), { maxGlobalJobs: null });
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentProvisioning: true }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentProvisioning: 0 }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentProvisioning: 1001 }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentByAgentCli: { "claude-code": true } }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentByAgentCli: { "claude-code": null } }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentByAgentCli: { "claude-code": {} } }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentByProvider: { anthropic: true } }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentByProvider: { anthropic: null } }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentByProvider: { anthropic: {} } }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentJobs: true }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentJobs: {} }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentJobs: -1 }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxConcurrentJobs: 1001 }));
  assert.throws(() => parseConcurrencyRulesPatch({ stallSec: -1 }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxNoProgressRounds: 9 }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxNoProgressRounds: -1 }));
  assert.deepEqual(parseConcurrencyRulesPatch({ maxNoProgressRounds: 0 }), { maxNoProgressRounds: 0 });
  assert.deepEqual(parseConcurrencyRulesPatch({ maxNoProgressRounds: 2 }), { maxNoProgressRounds: 2 });
  assert.throws(() => parseConcurrencyRulesPatch({ maxHubRounds: -1 }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxHubRounds: "abc" }));
  assert.throws(() => parseConcurrencyRulesPatch({ maxHubRounds: true }));
  assert.deepEqual(parseConcurrencyRulesPatch({ maxHubRounds: 0 }), { maxHubRounds: 0 });
  assert.deepEqual(parseConcurrencyRulesPatch({ maxHubRounds: 3 }), { maxHubRounds: 3 });
  assert.deepEqual(parseConcurrencyRulesPatch({ maxHubRounds: "unlimited" }), { maxHubRounds: "unlimited" });
  assert.throws(() => parseConcurrencyRulesPatch({ jobTokenMaxRequests: 1_000_001 }));
  assert.throws(() => parseConcurrencyRulesPatch({ provisionTimeoutSec: 10 }));
  assert.deepEqual(parseConcurrencyRulesPatch({ stallSec: 0, jobTokenMaxRequests: 0, provisionTimeoutSec: 400 }), {
    stallSec: 0,
    jobTokenMaxRequests: 0,
    provisionTimeoutSec: 400,
  });
  assert.deepEqual(parseConcurrencyRulesPatch({ maxConcurrentJobs: 0 }), { maxConcurrentJobs: 0 });
  assert.deepEqual(parseConcurrencyRulesPatch({ maxConcurrentJobs: null }), { maxConcurrentJobs: null });
  assert.deepEqual(parseConcurrencyRulesPatch({ maxGlobalJobs: 4, maxConcurrentProvisioning: 3, maxConcurrentByAgentCli: { pi: 4 } }), {
    maxGlobalJobs: 4,
    maxConcurrentProvisioning: 3,
    maxConcurrentByAgentCli: { pi: 4 },
  });
  assert.throws(() => parseConcurrencyRulesPatch({ autoVerifySeverities: ["info"] }), /minVerifySeverity/);
  assert.throws(() => parseConcurrencyRulesPatch({ hubWaitSeverities: ["low"] }), /minVerifySeverity/);
  assert.throws(() => parseConcurrencyRulesPatch({ AUTO_VERIFY_SEVERITIES: ["info"] }), /minVerifySeverity/);
  assert.throws(() => parseConcurrencyRulesPatch({ finding_protocol: { mode: "hybrid" } }), /finding_protocol/);
});

test("verify scope only reads minVerifySeverity; leftover list aliases are ignored", async () => {
  const { readFileSync } = await import("node:fs");
  const coreSource = readFileSync(new URL("./core.ts", import.meta.url), "utf8");
  const configSource = readFileSync(new URL("./config.ts", import.meta.url), "utf8");
  const runtimeImagesSource = readFileSync(new URL("./runtime-images.ts", import.meta.url), "utf8");
  assert.doesNotMatch(coreSource, /inferMinFromList|raw\.autoVerifySeverities|raw\.hubWaitSeverities/);
  assert.match(coreSource, /LEFTOVER_RULE_ALIAS_KEYS/);
  assert.doesNotMatch(coreSource, /export const priorityForJob|export const resolveJobPriority|Compatibility facade/);
  assert.doesNotMatch(configSource, /AUTO_VERIFY_SEVERITIES|autoVerifySeverities/);
  assert.doesNotMatch(configSource, /DOCKER_IMAGE_AUDIT|imageAudit/);
  assert.doesNotMatch(runtimeImagesSource, /DOCKER_IMAGE_AUDIT|imageAudit/);
  assert.match(configSource, /MIN_VERIFY_SEVERITY/);
  assert.match(configSource, /DEEPSONAR_OFFICIAL_AUDIT_IMAGE/);

  const explicit = await globalRules(
    fakeDb([{ rules_json: { autoVerifySeverities: ["info"], hubWaitSeverities: ["info"], minVerifySeverity: "critical" } }]),
  );
  assert.equal(explicit.minVerifySeverity, "critical");

  const aliasOnly = await globalRules(
    fakeDb([{ rules_json: { autoVerifySeverities: ["info"], hubWaitSeverities: ["low"] } }]),
  );
  assert.equal(aliasOnly.minVerifySeverity, "medium");
});

test("leftover Claude/Codex/OpenCode CLI caps are not first-class concurrency keys", async () => {
  const rules = await globalRules(
    fakeDb([
      {
        rules_json: {
          maxConcurrentByAgentCli: { pi: 4, "claude-code": 3, codex: 2, "open-code": 1 },
        },
      },
    ]),
  );
  assert.deepEqual(rules.maxConcurrentByAgentCli, { pi: 4 });
});

test("scrubLeftoverRulesJson deletes leftover aliases and leftover CLI caps", () => {
  const { rules, removedKeys } = scrubLeftoverRulesJson({
    minVerifySeverity: "high",
    autoVerifySeverities: ["info"],
    hubWaitSeverities: ["low"],
    AUTO_VERIFY_SEVERITIES: ["info"],
    maxConcurrentByAgentCli: { pi: 4, "claude-code": 3, codex: 2, "open-code": 1 },
    finding_protocol: { profiles: [] },
  });
  assert.deepEqual(rules, {
    minVerifySeverity: "high",
    maxConcurrentByAgentCli: { pi: 4 },
    finding_protocol: { profiles: [] },
  });
  assert.deepEqual(removedKeys, [
    "autoVerifySeverities",
    "hubWaitSeverities",
    "AUTO_VERIFY_SEVERITIES",
    "maxConcurrentByAgentCli.claude-code",
    "maxConcurrentByAgentCli.codex",
    "maxConcurrentByAgentCli.open-code",
  ]);
});

test("mergeGlobalRulesPatch physically drops leftover keys instead of keeping them", () => {
  const merged = mergeGlobalRulesPatch(
    {
      autoVerifySeverities: ["info"],
      maxConcurrentByAgentCli: { pi: 4, "claude-code": 3, codex: 2 },
      maxGlobalJobs: 6,
    },
    { maxGlobalJobs: 8, maxConcurrentByAgentCli: { dsh: 1 } },
  );
  assert.equal(merged.maxGlobalJobs, 8);
  assert.deepEqual(merged.maxConcurrentByAgentCli, { pi: 4, dsh: 1 });
  assert.equal(Object.prototype.hasOwnProperty.call(merged, "autoVerifySeverities"), false);
});

test("scrubLeftoverStoredRules updates global and project leftover rules", async () => {
  const updates: string[] = [];
  const db = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    if (sql.includes("FROM global_settings")) {
      return [{
        rules_json: {
          autoVerifySeverities: ["info"],
          maxConcurrentByAgentCli: { pi: 3, "claude-code": 4, codex: 9 },
        },
      }];
    }
    if (sql.includes("FROM projects")) {
      return [
        { id: "p1", config_json: { rules: { hubWaitSeverities: ["low"], minVerifySeverity: "medium" } } },
        { id: "p2", config_json: { rules: { minVerifySeverity: "high" } } },
      ];
    }
    if (sql.includes("UPDATE global_settings")) {
      updates.push("global");
      const payload = values[0];
      assert.deepEqual(payload, { maxConcurrentByAgentCli: { pi: 3 } });
      return [];
    }
    if (sql.includes("UPDATE projects")) {
      updates.push(`project:${values[1]}`);
      const cfg = values[0] as { rules: Record<string, unknown> };
      assert.deepEqual(cfg.rules, { minVerifySeverity: "medium" });
      assert.match(sql, /AND config_json = \?/);
      assert.deepEqual(values[2], { rules: { hubWaitSeverities: ["low"], minVerifySeverity: "medium" } });
      return [{ id: "p1" }];
    }
    throw new Error(`unexpected sql: ${sql}`);
  }, { json: (value: unknown) => value });
  const result = await scrubLeftoverStoredRules(db as never);
  assert.deepEqual(result, { global: 1, projects: 1 });
  assert.deepEqual(updates, ["global", "project:p1"]);
});

test("config cleanup loses CAS without overwriting references or claiming changes", async () => {
  const original = { enabled_credential_ids: ["retained"], rules: { hubWaitSeverities: ["low"] },
    finding_protocol: { mode: "agent_choice" }, image_strategy: "legacy" };
  const db = Object.assign(async (strings: TemplateStringsArray) => {
    const query = strings.join("?");
    if (query.includes("FROM global_settings")) return [{ rules_json: {} }];
    if (query.includes("FROM projects")) return [{ id: "p1", config_json: original }];
    if (query.includes("UPDATE projects")) {
      assert.match(query, /AND config_json = \?/);
      assert.match(query, /RETURNING id/);
      return []; // another writer changed the config before this cleanup
    }
    if (query.includes("FROM canvases") || query.includes("FROM role_configs")) return [];
    throw new Error(`unexpected cleanup query: ${query}`);
  }, { json: (value: unknown) => value });
  assert.deepEqual(await scrubLeftoverStoredRules(db as never), { global: 0, projects: 0 });
  assert.deepEqual(await scrubRedundantConfigSurface(db as never), { protocols: 0, imagePolicies: 0, roleKnobs: 0 });
  assert.deepEqual(original.enabled_credential_ids, ["retained"]);
});

test("API rules projection strips finding_protocol", () => {
  assert.deepEqual(
    stripFindingProtocolFromRules({
      minVerifySeverity: "high",
      finding_protocol: { mode: "hybrid" },
    }),
    { minVerifySeverity: "high" },
  );
});

test("scrubRedundantConfigSurface rewrites deleted aliases", async () => {
  const updates: string[] = [];
  const db = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    if (sql.includes("FROM global_settings")) {
      return [{ rules_json: { finding_protocol: { mode: "agent_choice" }, stallSec: 900 } }];
    }
    if (sql.includes("FROM projects")) {
      return [{
        id: "p1",
        config_json: {
          finding_protocol: { mode: "agent_choice" },
          image_strategy: "whatever",
          role_runtime_images: { audit: "deepsonar-audit" },
        },
      }];
    }
    if (sql.includes("FROM canvases")) {
      return [{ id: "c1", target_json: { effective_finding_protocol: { mode: "agent_choice", source: "task" } } }];
    }
    if (sql.includes("FROM role_configs")) {
      return [{ id: "rc1", runtime_knobs_json: { stall_sec: 1_200, jobTokenMaxRequests: 8 } }];
    }
    if (sql.includes("UPDATE global_settings")) {
      updates.push("global");
      assert.deepEqual(values[0], { finding_protocol: { mode: "hybrid" }, stallSec: 900 });
      return [];
    }
    if (sql.includes("UPDATE projects")) {
      updates.push("project");
      assert.deepEqual(values[0], { finding_protocol: { mode: "hybrid" } });
      assert.match(sql, /AND config_json = \?/);
      return [{ id: "p1" }];
    }
    if (sql.includes("UPDATE canvases")) {
      updates.push("canvas");
      assert.deepEqual(values[0], { effective_finding_protocol: { mode: "hybrid", source: "task" } });
      return [];
    }
    if (sql.includes("UPDATE role_configs")) {
      updates.push("role");
      assert.deepEqual(values[0], { stallSec: 1_200, jobTokenMaxRequests: 8 });
      return [];
    }
    throw new Error(`unexpected sql: ${sql}`);
  }, { json: (value: unknown) => value });
  const result = await scrubRedundantConfigSurface(db as never);
  assert.deepEqual(result, { protocols: 3, imagePolicies: 1, roleKnobs: 1 });
  assert.deepEqual(updates, ["global", "project", "canvas", "role"]);
});

test("scheduler boot and transfer persist leftover rules scrub", async () => {
  const { readFileSync } = await import("node:fs");
  const boot = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const importSource = readFileSync(new URL("./transfer/import.ts", import.meta.url), "utf8");
  const platformSource = readFileSync(new URL("./transfer/platform.ts", import.meta.url), "utf8");
  const settingsSource = readFileSync(new URL("./domains/settings/routes.ts", import.meta.url), "utf8");
  const routesSource = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");
  assert.match(boot, /scrubLeftoverStoredRules\(sql\)/);
  assert.match(boot, /scrubRedundantConfigSurface\(sql\)/);
  assert.match(importSource, /scrubLeftoverRulesJson/);
  assert.match(importSource, /rewriteFindingProtocolMode/);
  assert.match(platformSource, /scrubLeftoverRulesJson/);
  assert.match(platformSource, /rewriteFindingProtocolMode/);
  assert.match(settingsSource, /from "..\/..\/settings-validation.js"/);
  const settingsValidation = readFileSync(new URL("./settings-validation.ts", import.meta.url), "utf8");
  assert.match(settingsValidation, /LEFTOVER_RULE_ALIAS_KEYS/);
  assert.doesNotMatch(routesSource, /export \{ parseConcurrencyRulesPatch \}/);
  assert.doesNotMatch(routesSource, /export \{ RuntimeImageRegistryChannelBody \}/);
});

test("#2076 全局 PATCH 允许逐个取消协议上限，不把删除标记写入规则或影响其他协议", () => {
  const patch = (gateway: unknown) => GlobalSettingsPatchBody.parse({ rules: { maxConcurrentByProvider: { gateway } } }).rules!;
  const current = { maxConcurrentByProvider: { anthropic: 3, openai: 0 } };
  const saved = mergeGlobalRulesPatch(current, patch(2));
  const counts = accumulateDispatchCounts([{ credential_provider: "gateway", count: 2 }]);
  const job = { project_id: "p", agent_cli: "pi", credential_provider: "gateway", credential_id: "c", model: "m", credential_metadata: {} };
  const reason = (rules: Record<string, unknown>) => dispatchSkipReason(job, counts, {
    maxConcurrentByProvider: providerConcurrencyLimits(rules.maxConcurrentByProvider, {}), maxConcurrentByAgentCli: {},
  }, null);
  assert.equal(reason(saved), "provider");
  assert.equal(reason(mergeGlobalRulesPatch(saved, patch(1000))), null);
  assert.equal(reason(mergeGlobalRulesPatch(saved, patch(0))), "provider");
  const cleared = mergeGlobalRulesPatch(saved, patch(null));
  assert.deepEqual(cleared, current);
  assert.equal(reason(cleared), null);
  assert.throws(() => GlobalRulesPatch.parse(patch(null)));
  for (const value of [-1, 1.5, 1001, "2", false]) assert.throws(() => patch(value));
  for (const key of ["git", "unknown"]) {
    assert.throws(() => GlobalSettingsPatchBody.parse({ rules: { maxConcurrentByProvider: { [key]: null } } }));
  }
});

test("global settings patches deep-merge CLI and provider maps", () => {
  const merged = mergeGlobalRulesPatch(
    {
      maxConcurrentByAgentCli: { pi: 4, dsh: 2 },
      maxConcurrentByProvider: { anthropic: 3 },
      maxGlobalJobs: 6,
      maxConcurrentProvisioning: 2,
    },
    {
      maxConcurrentByAgentCli: { pi: 5 },
      maxConcurrentByProvider: { openai: 2 },
      maxConcurrentProvisioning: 5,
    },
  );
  assert.deepEqual(merged.maxConcurrentByAgentCli, { pi: 5, dsh: 2 });
  assert.deepEqual(merged.maxConcurrentByProvider, { anthropic: 3, openai: 2 });
  assert.equal(merged.maxConcurrentProvisioning, 5);
});

test("provisioning slots never exceed the persisted hard cap", () => {
  assert.equal(provisionSlots(2, 0), 2);
  assert.equal(provisionSlots(2, 1), 1);
  assert.equal(provisionSlots(2, 2), 0);
  assert.equal(provisionSlots(2, 3), 0);
});

test("project maxConcurrentJobs inherits, tightens, and cannot widen the global cap", async () => {
  assert.deepEqual(effectiveProjectJobLimit(6, undefined), { limit: 6, source: "global" });
  assert.deepEqual(effectiveProjectJobLimit(6, null), { limit: 6, source: "global" });
  assert.deepEqual(effectiveProjectJobLimit(6, 2), { limit: 2, source: "project" });
  assert.deepEqual(effectiveProjectJobLimit(6, 0), { limit: 0, source: "project" });
  assert.deepEqual(effectiveProjectJobLimit(6, 999), { limit: 6, source: "project" });

  const inherited = await rulesForProject(
    fakeDb(
      [{ rules_json: { maxGlobalJobs: 12, maxJobsPerProject: 6 } }],
      [{ config_json: { rules: {} } }],
    ),
    "project-1",
  );
  assert.equal(inherited.maxConcurrentJobs, 6);
  assert.equal(inherited.maxConcurrentJobsSource, "global");

  const tightened = await rulesForProject(
    fakeDb(
      [{ rules_json: { maxGlobalJobs: 12, maxJobsPerProject: 6 } }],
      [{ config_json: { rules: { maxConcurrentJobs: 2 } } }],
    ),
    "project-1",
  );
  assert.equal(tightened.maxJobsPerProject, 6);
  assert.equal(tightened.maxConcurrentJobs, 2);
  assert.equal(tightened.maxConcurrentJobsSource, "project");

  const clamped = await rulesForProject(
    fakeDb(
      [{ rules_json: { maxGlobalJobs: 12, maxJobsPerProject: 6 } }],
      [{ config_json: { rules: { maxConcurrentJobs: 20 } } }],
    ),
    "project-1",
  );
  assert.equal(clamped.maxConcurrentJobs, 6);
  assert.equal(clamped.maxConcurrentJobsSource, "project");
});

test("changing stallSec and jobTokenMaxRequests is visible to the next globalRules read", async () => {
  const first = await globalRules(fakeDb([{ rules_json: { stallSec: 900, jobTokenMaxRequests: 500 } }]));
  const next = await globalRules(fakeDb([{ rules_json: { stallSec: 3_600, jobTokenMaxRequests: 0 } }]));
  assert.equal(first.stallSec, 900);
  assert.equal(first.jobTokenMaxRequests, 500);
  assert.equal(next.stallSec, 3_600);
  assert.equal(next.jobTokenMaxRequests, 0);

  const project = await rulesForProject(
    fakeDb(
      [{ rules_json: { stallSec: 900, provisionTimeoutSec: 400 } }],
      [{ config_json: { rules: { stallSec: 2_000, provisionTimeoutSec: 1_200 } } }],
    ),
    "project-1",
  );
  assert.equal(project.stallSec, 2_000);
  assert.equal(project.provisionTimeoutSec, 400);
});

test("claim candidates carry their project policy and never fall back when it is missing", () => {
  assert.equal(projectJobLimitForCandidate({
    project_config_json: { rules: { maxConcurrentJobs: 0 } },
  }, 6), 0);
  assert.throws(
    () => projectJobLimitForCandidate({}, 6),
    /DISPATCH_PROJECT_CONFIG_MISSING/,
  );
});

test("a full project quota does not skip another project's candidate", () => {
  const counts = emptyCounts();
  counts.project.set("project-a", 2);
  const rules = { maxConcurrentByProvider: {}, maxConcurrentByAgentCli: {} };
  assert.equal(
    dispatchSkipReason(
      {
        project_id: "project-a",
        agent_cli: "claude-code",
        credential_provider: "",
        credential_id: "",
        model: "",
        credential_metadata: {},
      },
      counts,
      rules,
      2,
    ),
    "project",
  );
  assert.equal(
    dispatchSkipReason(
      {
        project_id: "project-b",
        agent_cli: "claude-code",
        credential_provider: "",
        credential_id: "",
        model: "",
        credential_metadata: {},
      },
      counts,
      rules,
      6,
    ),
    null,
  );
  assert.equal(
    dispatchSkipReason(
      {
        project_id: "project-c",
        agent_cli: "claude-code",
        credential_provider: "",
        credential_id: "",
        model: "",
        credential_metadata: {},
      },
      counts,
      rules,
      0,
    ),
    "project",
  );
});

test("credential max_concurrent blocks with skip reason credential, not agent_cli", () => {
  const counts = emptyCounts();
  counts.credential.set("credential-a", 1);
  counts.cli.set("claude-code", 1);
  const rules = {
    maxConcurrentByProvider: {},
    maxConcurrentByAgentCli: { "claude-code": 8 },
  };
  const candidate = {
    project_id: "project-1",
    agent_cli: "claude-code",
    credential_provider: "anthropic",
    credential_id: "credential-a",
    model: "sonnet",
    upstream_model: "claude-sonnet",
    credential_metadata: { max_concurrent: 1 },
  };
  assert.equal(dispatchSkipReason(candidate, counts, rules, 8), "credential");
  // CLI 档有余量时不得误归因到 agent_cli
  counts.credential.set("credential-a", 0);
  assert.equal(dispatchSkipReason(candidate, counts, rules, 8), null);
});

test("verification rounds are unlimited by default and validate explicit budgets", async () => {
  assert.equal((await globalRules(fakeDb([]))).maxVerificationRounds, 0);
  for (const maxVerificationRounds of [0, 1, 3, 20]) {
    assert.equal((await globalRules(fakeDb([{ rules_json: { maxVerificationRounds } }]))).maxVerificationRounds, maxVerificationRounds);
    assert.deepEqual(parseConcurrencyRulesPatch({ maxVerificationRounds }), { maxVerificationRounds });
  }
  for (const maxVerificationRounds of [-1, 21, 1.5, "3", null, false]) {
    assert.throws(() => parseConcurrencyRulesPatch({ maxVerificationRounds }));
    await assert.rejects(globalRules(fakeDb([{ rules_json: { maxVerificationRounds } }])), /Invalid maxVerificationRounds/);
  }
  const inherited = await rulesForProject(fakeDb([{ rules_json: { maxVerificationRounds: 3 } }], [{ config_json: {} }]), "project");
  assert.equal(inherited.maxVerificationRounds, 3);
  const explicit = await rulesForProject(fakeDb([{ rules_json: { maxVerificationRounds: 3 } }], [{ config_json: { rules: { maxVerificationRounds: 0 } } }]), "project");
  assert.equal(explicit.maxVerificationRounds, 0);
  assert.equal(explicit.maxNoProgressRounds, 2, "unlimited usage preserves the independent no-progress guard");
});

test("fresh database rules seed does not restore finite usage round defaults", async () => {
  const { readFileSync } = await import("node:fs");
  const schema = readFileSync(new URL("../../../database/schema.sql", import.meta.url), "utf8");
  const match = schema.match(/INSERT INTO global_settings \(id, rules_json\) VALUES \([\s\S]*?'(\{[\s\S]*?\})'::jsonb/);
  assert.ok(match, "global rules seed is present");
  const seeded = JSON.parse(match[1]);
  const resolved = await globalRules(fakeDb([{ rules_json: seeded }]));
  assert.equal(resolved.maxVerificationRounds, 0);
  assert.equal(resolved.maxHubRounds, 0);
  assert.equal(resolved.maxAutoRetries, 6);
  assert.equal(resolved.maxNoProgressRounds, 2);
});
