import assert from "node:assert/strict";
import test from "node:test";
import { isSkillCatalogStale, skillSourceAgeSeconds, staleSkillCatalogMessage } from "./skill-freshness.js";
import {
  refreshTrustedSkillSourcesOnce,
  runSkillSourceRefreshPass,
  SKILL_SOURCE_FAILURE_ALERT_THRESHOLD,
  startSkillSourceRefreshLoop,
  warnIfSkillSourcesNeverRefresh,
  warnStaleSkillSources,
} from "./skill-source-refresh.js";

function target(id: string, name = id) {
  return {
    id,
    name,
    repo_url: `https://example.test/${id}.git`,
    branch: "main",
    last_commit_sha: null,
  };
}

const noSleep = async () => {};

test("远端 HEAD 未变时只前移 synced_at，状态记 unchanged", async () => {
  const outcomes = await refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("src-1")],
    sync: async () => ({ modules: 4, changed: false, skipped: true }),
    timeoutMs: 1_000,
  });
  assert.deepEqual(outcomes.map((o) => [o.source_id, o.status, o.modules, o.attempts]), [
    ["src-1", "unchanged", 4, 1],
  ]);
});

test("candidate updated/unchanged stays explicitly pending and errors retain only safe codes", async () => {
  const warned: string[] = [];
  const outcomes = await refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("new"), target("cached"), target("live"), target("failed")],
    sync: async id => {
      if (id === "failed") throw new Error("fatal https://user:secret@127.0.0.1/repo?token=secret");
      return { modules: 1, changed: id === "new", skipped: id !== "new", candidate_hash: id === "live" ? null : "a".repeat(64) };
    }, maxAttempts: 1, warn: message => warned.push(message),
  });
  assert.deepEqual(outcomes.map(o => [o.status, o.source_update_pending, o.error]), [
    ["updated", true, null], ["unchanged", true, null], ["unchanged", false, null], ["failed", undefined, "sync_failed"],
  ]);
  assert.ok(warned.every(message => !message.includes("secret") && !message.includes("https://")));
});

test("目录真的变化时记 updated，失败源不影响其它源", async () => {
  const outcomes = await refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("src-a"), target("src-b")],
    sync: async (id) => {
      if (id === "src-a") throw new Error("git host 不可达");
      return { modules: 2, changed: true, skipped: false };
    },
    timeoutMs: 1_000,
    maxAttempts: 2,
    retryDelaysMs: [1],
    sleep: noSleep,
    warn: () => {},
  });
  assert.deepEqual(outcomes.map((o) => [o.source, o.status, o.attempts]), [
    ["src-a", "failed", 2],
    ["src-b", "updated", 1],
  ]);
  assert.equal(outcomes[0]!.error, "sync_failed");
});

test("单源失败按有界重试后收敛到 failed，不无限重试", async () => {
  let calls = 0;
  const outcomes = await refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("src-1")],
    sync: async () => {
      calls += 1;
      throw new Error("clone 失败");
    },
    timeoutMs: 1_000,
    maxAttempts: 3,
    retryDelaysMs: [1],
    sleep: noSleep,
    warn: () => {},
  });
  assert.equal(calls, 3);
  assert.equal(outcomes[0]?.status, "failed");
  assert.ok(SKILL_SOURCE_FAILURE_ALERT_THRESHOLD <= 3);
});

test("单源超时不拖住整轮（runWithTimeout 生效）", async () => {
  const outcomes = await refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("src-1"), target("src-2")],
    sync: async (id, _syncedBy, signal) => {
      if (id !== "src-1") return { modules: 1, changed: false, skipped: true };
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
    timeoutMs: 20,
    maxAttempts: 1,
    sleep: noSleep,
    warn: () => {},
  });
  assert.equal(outcomes[0]?.status, "failed");
  assert.equal(outcomes[0]?.error, "sync_timeout");
  assert.equal(outcomes[1]?.status, "unchanged");
});

test("已信任源列表为空时不产生任何调用", async () => {
  let called = 0;
  const outcomes = await refreshTrustedSkillSourcesOnce({
    listSources: async () => [],
    sync: async () => {
      called += 1;
      return { modules: 0, changed: false, skipped: true };
    },
  });
  assert.deepEqual(outcomes, []);
  assert.equal(called, 0);
});

test("启动后不立刻跑第一轮：不与启动同步并发写同一源", async () => {
  let called = 0;
  const stop = startSkillSourceRefreshLoop({
    intervalSec: 3600,
    listSources: async () => [target("src-1")],
    sync: async () => {
      called += 1;
      return { modules: 1, changed: false, skipped: true };
    },
    runStaleAlert: false,
    warn: () => {},
  });
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  stop();
  assert.equal(called, 0);
});

test("收到中止信号时本轮刷新整体退出，不吞掉取消", async () => {
  const controller = new AbortController();
  let aborted = false;
  let started!: () => void;
  const syncStarted = new Promise<void>((resolve) => { started = resolve; });
  const running = refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("src-1")],
    sync: async (_id, _syncedBy, signal) => {
      started();
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        }, { once: true });
      });
    },
    timeoutMs: 60_000,
    retryDelaysMs: [1],
    sleep: noSleep,
    warn: () => {},
    signal: controller.signal,
  });
  await syncStarted;
  controller.abort(new Error("已停止"));
  await assert.rejects(running, /已停止/);
  assert.equal(aborted, true);
});

test("intervalSec=0 表示关闭周期刷新，注册后不跑任何一轮", async () => {
  let called = 0;
  const stop = startSkillSourceRefreshLoop({
    intervalSec: 0,
    listSources: async () => [target("src-1")],
    sync: async () => {
      called += 1;
      return { modules: 0, changed: false, skipped: true };
    },
  });
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  stop();
  assert.equal(called, 0);
});

test("陈旧告警按 2×refreshIntervalSec 判定，从未同步也算陈旧", async () => {
  const warned: string[] = [];
  const nowMs = Date.parse("2026-11-06T12:00:00.000Z");
  const rows = [
    { name: "fresh", synced_at: new Date(nowMs - 30 * 60_000) },
    { name: "stale", synced_at: new Date(nowMs - 5 * 3600_000) },
    { name: "never", synced_at: null },
  ];
  const result = await warnStaleSkillSources({
    intervalSec: 3600,
    db: (async () => rows) as never,
    warn: (message) => warned.push(message),
    now: () => nowMs,
  });
  assert.deepEqual(result.stale, ["stale", "never"]);
  assert.equal(result.checked, 3);
  assert.equal(warned.length, 2);
  assert.match(warned[0] ?? "", /stale/);
  assert.match(warned[1] ?? "", /从未成功同步/);
});

test("启动校验：启动同步与周期刷新全关时给出 warn", () => {
  const warned: string[] = [];
  assert.equal(warnIfSkillSourcesNeverRefresh({
    bootSync: false,
    refreshIntervalSec: 0,
    warn: (message) => warned.push(message),
  }), true);
  assert.match(warned[0] ?? "", /DEEPSONAR_SKILL_SOURCE_REFRESH_INTERVAL_SEC=0/);
  assert.equal(warnIfSkillSourcesNeverRefresh({ bootSync: true, refreshIntervalSec: 0, warn: () => {} }), false);
  assert.equal(warnIfSkillSourcesNeverRefresh({ bootSync: false, refreshIntervalSec: 3600, warn: () => {} }), false);
});

test("新鲜度换算：缺值与非法时间返回 null，长度按秒取整", () => {
  const nowMs = Date.parse("2026-11-06T12:00:00.000Z");
  assert.equal(skillSourceAgeSeconds(null, nowMs), null);
  assert.equal(skillSourceAgeSeconds("not-a-date", nowMs), null);
  assert.equal(skillSourceAgeSeconds(new Date(nowMs - 90_500), nowMs), 91);
  assert.equal(skillSourceAgeSeconds(new Date(nowMs + 60_000), nowMs), 0);
  assert.equal(isSkillCatalogStale(7 * 86_400, 7), false);
  assert.equal(isSkillCatalogStale(8 * 86_400, 7), true);
  assert.equal(isSkillCatalogStale(null, 7), true);
  assert.match(staleSkillCatalogMessage(null), /从未成功同步/);
  assert.match(staleSkillCatalogMessage(9 * 86_400), /9 天未刷新/);
});

test("#1678 限流窗口内不重复下载也不刷人工告警，到期恢复，其它源独立刷新", async () => {
  const { OfficialCatalogError } = await import("./domains/skill-source/official-catalog-release.js");
  let clock = Date.parse("2026-12-17T09:00:00.000Z");
  const windows = new Map();
  const warned: string[] = [];
  const calls = { builtin: 0, skills: 0 };
  let builtinRateLimited = true;

  const runPass = () => refreshTrustedSkillSourcesOnce({
    listSources: async () => [target("builtin", "DeepSonar-Builtin"), target("skills", "DeepSonar-Skills")],
    sync: async (id) => {
      if (id === "builtin") {
        calls.builtin += 1;
        if (builtinRateLimited) {
          throw new OfficialCatalogError("official_rate_limited", {
            http_status: 403,
            retry_after_ms: 1800_000,
            next_check_at: new Date(clock + 1800_000).toISOString(),
            detail: "rate_limited",
          });
        }
        return { modules: 2, changed: true, skipped: false, candidate_hash: null };
      }
      calls.skills += 1;
      return { modules: 5, changed: false, skipped: true };
    },
    maxAttempts: 3,
    retryDelaysMs: [1, 1],
    sleep: noSleep,
    warn: (message) => warned.push(message),
    now: () => clock,
    rateLimitWindows: windows,
  });

  // 第 1 轮：触发限流后立即停止本轮重试（仅 1 次，不再 3 连试），不刷人工介入告警；DeepSonar-Skills 独立刷新成功。
  const pass1 = await runPass();
  assert.equal(calls.builtin, 1);
  assert.equal(calls.skills, 1);
  assert.equal(pass1[0]?.error, "official_rate_limited");
  assert.equal(pass1[0]?.attempts, 1);
  assert.equal(pass1[0]?.next_check_at, "2026-12-17T09:30:00.000Z");
  assert.equal(pass1[1]?.status, "unchanged");
  assert.equal(warned.length, 1);
  assert.doesNotMatch(warned[0] ?? "", /需要人工检查/);

  // 第 2 轮（窗口内，+10 分钟）：跳过 builtin 下载，不重复打告警；skills 仍独立刷新。
  clock += 600_000;
  const pass2 = await runPass();
  assert.equal(calls.builtin, 1, "限流窗口内不得重复下载");
  assert.equal(calls.skills, 2, "其它模块源仍应独立刷新");
  assert.equal(pass2[0]?.attempts, 0);
  assert.equal(pass2[0]?.skipped_rate_limit, true);
  assert.equal(pass2[0]?.next_check_at, "2026-12-17T09:30:00.000Z");
  assert.equal(warned.length, 1, "同一限流窗口不重复告警");

  // 第 3 轮（窗口到期后，+30 分钟）：恢复检查并成功更新。
  clock += 1200_000;
  builtinRateLimited = false;
  const pass3 = await runPass();
  assert.equal(calls.builtin, 2, "限流窗口到期后应恢复检查");
  assert.equal(pass3[0]?.status, "updated");
  assert.equal(pass3[0]?.error, null);
  assert.equal(pass3[0]?.attempts, 1);
});

test("#1678 完整周期入口：超 2 小时有效上游窗口不提前下载，且同限流窗口内不重复发陈旧人工告警", async () => {
  const { OfficialCatalogError } = await import("./domains/skill-source/official-catalog-release.js");
  let clock = Date.parse("2026-12-17T09:00:00.000Z");
  // 两个源的 synced_at 均已超过 2×3600s 告警阈值，保持真实目录年龄不伪造刷新。
  let builtinSyncedAt = new Date(clock - 3 * 3600_000);
  const otherStaleSyncedAt = new Date(clock - 4 * 3600_000);
  const windows = new Map();
  const warned: string[] = [];
  const calls = { builtin: 0, skills: 0 };
  let builtinMode: "rate_limit_3h" | "http_fail" | "ok" = "rate_limit_3h";

  const staleDb = (async () => [
    { id: "builtin", name: "DeepSonar-Builtin", synced_at: builtinSyncedAt },
    { id: "skills", name: "DeepSonar-Skills", synced_at: otherStaleSyncedAt },
  ]) as never;

  const runFullPass = () => runSkillSourceRefreshPass({
    intervalSec: 3600,
    staleDb,
    listSources: async () => [target("builtin", "DeepSonar-Builtin"), target("skills", "DeepSonar-Skills")],
    sync: async (id) => {
      if (id === "builtin") {
        calls.builtin += 1;
        if (builtinMode === "rate_limit_3h") {
          throw new OfficialCatalogError("official_rate_limited", {
            http_status: 429,
            retry_after_ms: 10_800_000,
            next_check_at: new Date(clock + 10_800_000).toISOString(),
            detail: "rate_limited",
          });
        }
        if (builtinMode === "http_fail") {
          throw new OfficialCatalogError("official_download_failed", { http_status: 502, detail: "http_error" });
        }
        builtinSyncedAt = new Date(clock);
        return { modules: 2, changed: true, skipped: false, candidate_hash: null };
      }
      calls.skills += 1;
      return { modules: 5, changed: false, skipped: true };
    },
    maxAttempts: 3,
    retryDelaysMs: [1, 1],
    sleep: noSleep,
    warn: (message) => warned.push(message),
    now: () => clock,
    rateLimitWindows: windows,
  });

  // 第 1 轮（T=0）：触发 3 小时限流（10800s）。
  // - Builtin 仅记录 1 条限流 warn，不触发 [skills][alert] 人工排查告警；
  // - stale 结果仍真实包含 Builtin（保留真实目录年龄）；
  // - 另一个过期源 DeepSonar-Skills 仍照常独立刷新并触发 [skills][alert]。
  const pass1 = await runFullPass();
  assert.equal(calls.builtin, 1);
  assert.equal(calls.skills, 1);
  assert.equal(pass1.outcomes[0]?.next_check_at, "2026-12-17T12:00:00.000Z");
  assert.deepEqual(pass1.stale?.stale, ["DeepSonar-Builtin", "DeepSonar-Skills"]);
  assert.equal(warned.filter((m) => m.includes("[skills][alert]") && m.includes("DeepSonar-Builtin")).length, 0);
  assert.equal(warned.filter((m) => m.includes("DeepSonar-Builtin") && m.includes("触发上游限流")).length, 1);
  assert.equal(warned.filter((m) => m.includes("[skills][alert]") && m.includes("DeepSonar-Skills")).length, 1);

  // 第 2 轮（T=+2h，11:00）：曾被错误截短的 2 小时边界，仍在 3 小时有效上游窗口内。
  // - 必须跳过下载，不得提前请求；
  // - 不得对 DeepSonar-Builtin 重复打限流 warn 或 [skills][alert]；
  // - DeepSonar-Skills 继续独立刷新并照常告警。
  clock += 2 * 3600_000;
  const warnedBeforePass2 = warned.length;
  const pass2 = await runFullPass();
  assert.equal(calls.builtin, 1, "有效的 3 小时 Retry-After 在第 2 小时不得提前下载");
  assert.equal(calls.skills, 2);
  assert.equal(pass2.outcomes[0]?.skipped_rate_limit, true);
  assert.equal(pass2.outcomes[0]?.next_check_at, "2026-12-17T12:00:00.000Z");
  assert.deepEqual(pass2.stale?.stale, ["DeepSonar-Builtin", "DeepSonar-Skills"]);
  const pass2Warnings = warned.slice(warnedBeforePass2);
  assert.equal(pass2Warnings.filter((m) => m.includes("DeepSonar-Builtin")).length, 0);
  assert.equal(pass2Warnings.filter((m) => m.includes("[skills][alert]") && m.includes("DeepSonar-Skills")).length, 1);

  // 第 3 轮（T=+2h59m59s）：仍早于上游重置时间 1 秒，不得提前下载。
  clock += 3599_000;
  const pass3 = await runFullPass();
  assert.equal(calls.builtin, 1, "早于上游重置时间 1 秒仍不得下载");
  assert.equal(pass3.outcomes[0]?.skipped_rate_limit, true);

  // 第 4 轮（T=+3h，12:00）：窗口到期。若改为非限流错误，恢复下载并恢复 [skills][alert]。
  clock += 1_000;
  builtinMode = "http_fail";
  const warnedBeforePass4 = warned.length;
  const pass4 = await runFullPass();
  assert.equal(calls.builtin, 4, "窗口到期后恢复重试（非限流错误走满 3 次尝试）");
  assert.equal(pass4.outcomes[0]?.error, "official_download_failed");
  const pass4Warnings = warned.slice(warnedBeforePass4);
  assert.ok(pass4Warnings.some((m) => m.includes("[skills][alert]") && m.includes("DeepSonar-Builtin")));

  // 第 5 轮：上游恢复正常，刷新成功并更新 synced_at 后，Builtin 不再处于 stale。
  builtinMode = "ok";
  const pass5 = await runFullPass();
  assert.equal(pass5.outcomes[0]?.status, "updated");
  assert.deepEqual(pass5.stale?.stale, ["DeepSonar-Skills"]);
});

test("#1678 超过 24 小时的明确有效窗口（25 小时）绝不绕回 15 分钟，无法安全表示时停自动检查且不影响其他源", async () => {
  const { OfficialCatalogError, resolveOfficialRateLimitBackoff } = await import("./domains/skill-source/official-catalog-release.js");
  let clock = Date.parse("2026-12-17T08:00:00.000Z");
  const builtinSyncedAt = new Date(clock - 3 * 3600_000);
  const skillsSyncedAt = new Date(clock - 4 * 3600_000);
  const windows = new Map();
  const warned: string[] = [];
  const calls = { builtin: 0, skills: 0 };
  let mode: "rate_limit_25h" | "ok" | "unrepresentable" = "rate_limit_25h";

  const staleDb = (async () => [
    { id: "builtin", name: "DeepSonar-Builtin", synced_at: builtinSyncedAt },
    { id: "skills", name: "DeepSonar-Skills", synced_at: skillsSyncedAt },
  ]) as never;

  const runPass = () => runSkillSourceRefreshPass({
    intervalSec: 3600,
    staleDb,
    listSources: async () => [target("builtin", "DeepSonar-Builtin"), target("skills", "DeepSonar-Skills")],
    sync: async (id) => {
      if (id === "builtin") {
        calls.builtin += 1;
        if (mode === "rate_limit_25h") {
          throw new OfficialCatalogError("official_rate_limited", {
            http_status: 429,
            retry_after_ms: 90_000_000,
            next_check_at: new Date(clock + 90_000_000).toISOString(),
            pause_auto_check: false,
            detail: "rate_limited",
          });
        }
        if (mode === "unrepresentable") {
          // 模拟不可安全表示的正数 Retry-After 与较早可表示 x-ratelimit-reset 同存：必须优先遵守 Retry-After 暂停该源
          const backoff = resolveOfficialRateLimitBackoff(new Headers({
            "retry-after": "999999999999999999",
            "x-ratelimit-reset": String(Math.floor((clock + 1800_000) / 1000)),
          }), clock);
          throw new OfficialCatalogError("official_rate_limited", {
            http_status: 429,
            retry_after_ms: backoff.retry_after_ms,
            next_check_at: backoff.next_check_at,
            pause_auto_check: backoff.pause_auto_check,
            detail: "rate_limited",
          });
        }
        return { modules: 2, changed: false, skipped: true, candidate_hash: null };
      }
      calls.skills += 1;
      return { modules: 5, changed: false, skipped: true };
    },
    maxAttempts: 3,
    retryDelaysMs: [1, 1],
    sleep: noSleep,
    warn: (message) => warned.push(message),
    now: () => clock,
    rateLimitWindows: windows,
  });

  // 1. 触发 25 小时有效窗口（无其他 reset 头）
  const p1 = await runPass();
  assert.equal(calls.builtin, 1);
  assert.equal(calls.skills, 1);
  assert.equal(p1.outcomes[0]?.next_check_at, "2026-12-18T09:00:00.000Z");
  assert.equal(p1.outcomes[0]?.auto_check_paused, undefined);

  // 2. +15 分钟与 +24 小时均不得绕回提前下载；其他源独立刷新
  for (const advanceMs of [15 * 60_000, 23 * 3600_000 + 45 * 60_000, 3599_000]) {
    clock += advanceMs;
    const p = await runPass();
    assert.equal(calls.builtin, 1, "25 小时窗口到期前绝不得提前联网");
    assert.equal(p.outcomes[0]?.skipped_rate_limit, true);
    assert.equal(p.outcomes[0]?.next_check_at, "2026-12-18T09:00:00.000Z");
  }
  assert.equal(calls.skills, 4, "其他模块源必须持续独立刷新");

  // 3. 到 +25 小时恢复检查
  clock += 1_000;
  mode = "ok";
  const pRecovered = await runPass();
  assert.equal(calls.builtin, 2, "25 小时窗口到期后应恢复检查");
  assert.equal(pRecovered.outcomes[0]?.status, "unchanged");

  // 4. 收到无法安全表示的上游重置时间：保留已验证目录、停该源自动检查并发明确诊断，不绕回 15 分钟提前联网，不影响其他源
  mode = "unrepresentable";
  const warnedBeforePause = warned.length;
  const pPaused = await runPass();
  assert.equal(calls.builtin, 3);
  assert.equal(pPaused.outcomes[0]?.next_check_at, null);
  assert.equal(pPaused.outcomes[0]?.auto_check_paused, true);
  assert.match(warned.slice(warnedBeforePause).join("\n"), /无法安全表示.*暂停该源自动检查/);

  for (const advanceMs of [15 * 60_000, 24 * 3600_000, 7 * 24 * 3600_000]) {
    clock += advanceMs;
    const p = await runPass();
    assert.equal(calls.builtin, 3, "无法安全表示的上游重置时间不得绕回默认 15 分钟提前请求");
    assert.equal(p.outcomes[0]?.skipped_rate_limit, true);
    assert.equal(p.outcomes[0]?.auto_check_paused, true);
    assert.equal(p.outcomes[0]?.next_check_at, null);
  }
  assert.equal(calls.skills, 9, "暂停内置源自动检查不得影响其他模块源");
});