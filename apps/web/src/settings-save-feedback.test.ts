import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const panel = readFileSync(new URL("./SettingsPanel.tsx", import.meta.url), "utf8") + readFileSync(new URL("./components/ProjectJobQuotaSection.tsx", import.meta.url), "utf8");
const shell = readFileSync(new URL("./layout/AppShell.tsx", import.meta.url), "utf8");
const toast = readFileSync(new URL("./toast.tsx", import.meta.url), "utf8");
const feedback = readFileSync(new URL("./use-operation-feedback.ts", import.meta.url), "utf8");

test("AppShell reads the scheduler version and requests startup progress only with task read access", () => {
  assert.ok(shell.includes('api.health(canAccessAnyScope(me, ["tasks:read"]), signal)'));
  assert.ok(shell.includes("formatHealthVersion(health.version)"));
  assert.match(shell, /githubReleaseUrlForVersion/);
  assert.match(shell, /rail-version-link/);
  assert.match(shell, /formatHealthOpenSandbox/);
  assert.match(shell, /health\.opensandbox/);
  assert.doesNotMatch(shell, /openSandbox\??\.domain|<redacted>/);
  assert.doesNotMatch(shell, /调度器在线/);
  assert.equal(shell.match(/title=\{statusTitle\}/g)?.length, 2);
  assert.match(shell, /target="_blank"/);
  assert.match(shell, /rel="noreferrer noopener"/);
});

test("settings save flash also raises a viewport-fixed toast", () => {
  assert.match(panel, /useOperationFeedback\(/);
  assert.match(feedback, /showToast\(next, nextKind/);
  assert.match(toast, /createPortal/);
  assert.match(toast, /document\.body/);
  assert.match(toast, /app-toast-stack/);
});

test("primary settings save buttons expose busy and saved labels", () => {
  // #674 removed ProjectImagePolicySection; remaining primary saves keep busy/saved labels.
  assert.match(panel, /rulesBusy \? "保存中…" : rulesSaved \? "已保存"/);
  const cliProvider = readFileSync(new URL("./components/ProjectCliProviderAllowlistPanel.tsx", import.meta.url), "utf8");
  assert.match(cliProvider, /busy \? "保存中…" : saved \? "已保存"/);
  const editor = readFileSync(new URL("./RoleConfigEditor.tsx", import.meta.url), "utf8");
  assert.match(editor, /busy \? "保存中…" : saved \? "已保存"/);
});

test("config center exposes batch-1 runtime knobs with toast save feedback", () => {
  assert.match(panel, /配置中心 · 运行时护栏/);
  assert.match(panel, /stallSec/);
  assert.match(panel, /shellCommandTimeoutSec/);
  assert.match(panel, /单条 Shell 命令超时/);
  assert.match(panel, /jobTokenMaxRequests/);
  assert.match(panel, /provisionTimeoutSec/);
  assert.match(panel, /useOperationFeedback\(/);
  assert.match(shell, /配置中心/);
  const editor = readFileSync(new URL("./RoleConfigEditor.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(editor, /allow_model_catalog_passthrough|context_window_tokens|sandbox_limits|runtime_knobs/);
  assert.doesNotMatch(editor, /运行时护栏缺省|沙箱资源缺省|CLI 客户端上下文预算/);
});

test("project rules expose a claim-time concurrent job quota", () => {
  const quota = readFileSync(new URL("./components/ProjectJobQuotaSection.tsx", import.meta.url), "utf8");
  assert.match(panel, /ProjectJobQuotaSection/);
  assert.match(quota, /最大同时运行 Job 数/);
  assert.match(quota, /maxConcurrentJobs/);
  assert.match(quota, /当前运行 \/ 有效上限/);
  assert.match(quota, /该项目所有任务共享此额度/);
  assert.match(quota, /保存项目配额/);
});

test("global rules expose an independent scheduler quota editor (#1123)", () => {
  assert.match(panel, /GlobalJobQuotaSection/);
  const section = readFileSync(new URL("./components/GlobalJobQuotaSection.tsx", import.meta.url), "utf8");
  assert.match(section, /调度器总并发硬上限/);
  assert.match(section, /maxGlobalJobs/);
  assert.match(section, /maxJobsPerProject/);
  assert.match(section, /maxConcurrentProvisioning/);
});

test("project quota shows when the project cap tightens below the global hard cap (#1127)", () => {
  const quota = readFileSync(new URL("./components/ProjectJobQuotaSection.tsx", import.meta.url), "utf8");
  assert.match(quota, /已被项目设置收紧（未达到全局硬上限）/);
  assert.match(quota, /rules\.maxConcurrentJobs < rules\.maxJobsPerProject/);
});

test("project quota explains when the global cap clamps the stored project setting (#1127)", () => {
  const quota = readFileSync(new URL("./components/ProjectJobQuotaSection.tsx", import.meta.url), "utf8");
  assert.match(quota, /项目设置超过全局硬上限，当前按全局硬上限运行/);
  assert.match(quota, /storedQuota > rules\.maxJobsPerProject/);
});
