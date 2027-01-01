import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  NON_RUNNING_SCANNER_STATES,
  cleanupAdmissionProbes,
  formatBackgroundTaskFailure,
} from "./probe-cleanup.js";

test("NON_RUNNING_SCANNER_STATES matches exact non-running container states", () => {
  assert.deepEqual(
    [...NON_RUNNING_SCANNER_STATES].sort(),
    ["created", "dead", "exited", "stopped"],
  );
  for (const active of ["running", "restarting", "paused", "removing", ""]) {
    assert.equal(NON_RUNNING_SCANNER_STATES.has(active), false);
  }
});

test("启动和定时清理只回收本实例已结束的扫描，保护导出中的探测和待读的结果", async () => {
  const calls: string[][] = [];
  const removals: string[][] = [];
  const docker = async (args: string[]) => {
    if (args[0] === "rm") {
      removals.push(args);
      return "";
    }
    calls.push(args);
    assert.deepEqual(args.slice(0, 3), ["ps", "-a", "--no-trunc"]);
    const filters = args.filter((_, i) => args[i - 1] === "--filter");
    const kind = calls.length === 1 ? "image-admission-probe" : "image-admission-scanner";
    assert.deepEqual(filters, [`label=deepsonar.resource=${kind}`, "label=deepsonar.instance=A"]);
    assert.equal(args[args.indexOf("--format") + 1],
      '{{.ID}}\t{{.State}}\t{{.Label "deepsonar.instance"}}\t{{.Label "deepsonar.resource"}}\t{{.Label "deepsonar.scan"}}');
    // 模拟运行时多返回了其他实例和无标签容器，本地仍须核对归属。
    return [
      `${kind}-old\t${calls.length === 1 ? "created" : "Exited"}\tA\t${kind}\told`,
      `${kind}-stopped\tstopped\tA\t${kind}\told`,
      `${kind}-dead\tDEAD\tA\t${kind}\told`,
      `${kind}-dead\tdead\tA\t${kind}\told`,
      `${kind}-other\texited\tB\t${kind}\told`,
      `${kind}-other-running\trunning\tB\t${kind}\tother`,
      `${kind}-unowned\tstopped\t\t${kind}\told`,
      `${kind}-unrelated\tdead\tA\tother\told`,
      `${kind}-export\tcreated\tA\t${kind}\tactive`,
      `${kind}-unread\texited\tA\t${kind}\tactive`,
      `${kind}-missing-scan\texited\tA\t${kind}\t`,
      `${kind}-bad-row`,
      ...["running", "restarting", "paused", "removing", ""].map(state => `${kind}-${state}\t${state}\tA\t${kind}\told`),
    ].join("\n");
  };
  await cleanupAdmissionProbes({
    instanceId: "A", docker,
    activeScanIds: async () => {
      assert.equal(calls.length, 2, "先列容器，再核对所有进程的在途扫描");
      return new Set(["active"]);
    },
  });
  assert.deepEqual(removals, ["image-admission-probe", "image-admission-scanner"].flatMap(kind => [
    ["rm", `${kind}-old`], ["rm", `${kind}-stopped`], ["rm", `${kind}-dead`],
  ]), "每个残留只删除一次，禁止强制删除查询后开始运行的容器");
});

test("在途扫描查询失败时保留容器", async () => {
  const calls: string[] = [];
  await assert.rejects(cleanupAdmissionProbes({
    instanceId: "A",
    docker: async args => {
      calls.push(args[0]!);
      return "probe\tcreated\tA\timage-admission-probe\tscan-1";
    },
    activeScanIds: async () => { throw new Error("数据库不可用"); },
  }), /数据库不可用/);
  assert.deepEqual(calls, ["ps", "ps"]);
});

test("formatBackgroundTaskFailure includes task name and redacts credentials, tokens, and private hosts", () => {
  const podmanMessage = formatBackgroundTaskFailure(
    "cleanupAdmissionProbes",
    new Error("unknown container state: dead: invalid argument"),
  );
  assert.match(podmanMessage, /^\[image-admission\] background task failed: /);
  const podmanPayload = JSON.parse(podmanMessage.slice(podmanMessage.indexOf("{"))) as Record<string, unknown>;
  assert.equal(podmanPayload.task, "cleanupAdmissionProbes");
  assert.equal(podmanPayload.error_name, "Error");
  assert.equal(podmanPayload.error_message, "unknown container state: dead: invalid argument");

  const sensitiveError = Object.assign(
    new Error(
      "connect postgres://admin:s3cr3t@10.0.0.12:5432/db?token=abc123; "
      + "Authorization: Bearer sk-1234567890abcdef; token=my_secret_value; "
      + "db.internal:5432; ghp_1234567890abcdef",
    ),
    { code: "ECONNREFUSED", statusCode: 503 },
  );
  const redactedLine = formatBackgroundTaskFailure("tick", sensitiveError);
  const redactedPayload = JSON.parse(redactedLine.slice(redactedLine.indexOf("{"))) as Record<string, unknown>;
  assert.equal(redactedPayload.task, "tick");
  assert.equal(redactedPayload.error_code, "ECONNREFUSED");
  assert.equal(redactedPayload.error_status, 503);
  const message = String(redactedPayload.error_message);
  for (const secret of ["admin:s3cr3t", "abc123", "sk-1234567890abcdef", "my_secret_value", "10.0.0.12", "db.internal", "ghp_1234567890abcdef"]) {
    assert.equal(message.includes(secret), false, `expected secret to be redacted: ${secret}`);
  }
  assert.match(message, /\[REDACTED\]/);
  assert.match(message, /\[REDACTED_TOKEN\]/);
  assert.match(message, /\[REDACTED_HOST\]/);

  const nonErrorLine = formatBackgroundTaskFailure("queueContinuousRescans", "boom\nline2");
  const nonErrorPayload = JSON.parse(nonErrorLine.slice(nonErrorLine.indexOf("{"))) as Record<string, unknown>;
  assert.equal(nonErrorPayload.task, "queueContinuousRescans");
  assert.equal(nonErrorPayload.error_name, "string");
  assert.equal(nonErrorPayload.error_message, "boom line2");

  const nullLine = formatBackgroundTaskFailure("sweepScanVolumeTask", null);
  const nullPayload = JSON.parse(nullLine.slice(nullLine.indexOf("{"))) as Record<string, unknown>;
  assert.equal(nullPayload.task, "sweepScanVolumeTask");
  assert.equal(nullPayload.error_name, "null");
});

test("启动和定时任务共用清理逻辑，不向 Podman 传递状态过滤器", () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(source, /SELECT id FROM runtime_image_scans WHERE status IN \('claimed', 'running'\)/);
  assert.match(source, /\["cleanupAdmissionProbes", cleanupStaleContainers,/);
  assert.match(source, /launch\("cleanupAdmissionProbes", cleanupStaleContainers\)/);
  assert.match(source, /DEEPSONAR_IMAGE_ADMISSION_INSTANCE_ID\?\.trim\(\) \|\| scanVolume/);
  assert.match(source, /formatBackgroundTaskFailure\(name, error\)/);
  for (const taskName of [
    "tick",
    "checkTrackedTags",
    "queueContinuousRescans",
    "cleanupAdmissionProbes",
    "sweepScanVolumeTask",
  ]) {
    assert.match(source, new RegExp(`"${taskName}"`));
  }
});
