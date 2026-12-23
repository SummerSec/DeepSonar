import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureRuntimeHomeOnce,
  uploadWorkspaceFilesBatched,
  type WorkspaceFileBatchHost,
} from "./runtime-file-batch.js";

test("uploadWorkspaceFilesBatched 写前全量校验路径，非法路径不触发任何目录创建或上传", async () => {
  const runs: string[] = [];
  const uploads: string[] = [];
  const ensured: string[][] = [];
  const host: WorkspaceFileBatchHost = {
    async run(command) {
      runs.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async ensureDirectories(dirs) {
      ensured.push([...dirs]);
    },
    async uploadFile(_content, destPath) {
      uploads.push(destPath);
    },
  };

  await assert.rejects(
    uploadWorkspaceFilesBatched(host, [
      ["/workspace/ok/a.txt", "a"],
      ["/workspace/../etc/passwd", "bad"],
    ]),
    /拒绝写入 workspace 之外/,
  );
  assert.deepEqual(runs, []);
  assert.deepEqual(ensured, []);
  assert.deepEqual(uploads, []);
});

test("uploadWorkspaceFilesBatched 合并唯一父目录并按有界并发上传", async () => {
  const ensured: string[][] = [];
  const uploaded = new Map<string, string>();
  let inflight = 0;
  let peakInflight = 0;

  const host: WorkspaceFileBatchHost = {
    async run() {
      throw new Error("should not call host.run when ensureDirectories is available");
    },
    async ensureDirectories(dirs) {
      ensured.push([...dirs]);
    },
    async uploadFile(content, destPath) {
      inflight += 1;
      peakInflight = Math.max(peakInflight, inflight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      uploaded.set(destPath, String(content));
      inflight -= 1;
    },
  };

  const entries: Array<[string, string]> = [
    ["/workspace/root.txt", "r"],
    ...Array.from({ length: 12 }, (_, idx): [string, string] => [
      `/workspace/.claude/skills/s${idx % 3}/f${idx}.md`,
      `content-${idx}`,
    ]),
  ];

  await uploadWorkspaceFilesBatched(host, entries, { concurrency: 3 });

  assert.equal(ensured.length, 1);
  assert.deepEqual(ensured[0]?.sort(), [
    "/workspace/.claude/skills/s0",
    "/workspace/.claude/skills/s1",
    "/workspace/.claude/skills/s2",
  ]);
  assert.equal(uploaded.size, 13);
  assert.ok(peakInflight > 1 && peakInflight <= 3, `expected bounded concurrency in (1, 3], got ${peakInflight}`);
});

test("uploadWorkspaceFilesBatched 在缺少 ensureDirectories 时回退单条批量 mkdir -p", async () => {
  const runs: string[] = [];
  const uploaded: string[] = [];
  const host: WorkspaceFileBatchHost = {
    async run(command) {
      runs.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async uploadFile(_content, destPath) {
      uploaded.push(destPath);
    },
  };

  await uploadWorkspaceFilesBatched(host, [
    ["/workspace/a/1.txt", "1"],
    ["/workspace/a/2.txt", "2"],
    ["/workspace/b/3.txt", "3"],
  ]);

  assert.equal(runs.length, 1);
  assert.match(runs[0]!, /^mkdir -p -- '\/workspace\/a' '\/workspace\/b'$/);
  assert.equal(uploaded.length, 3);
});

test("ensureRuntimeHomeOnce 对同一宿主实例去重，失败结果不缓存", async () => {
  let callsA = 0;
  const hostA = {
    async run() {
      callsA += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  await ensureRuntimeHomeOnce(hostA, async (h) => { await h.run("check"); });
  await ensureRuntimeHomeOnce(hostA, async (h) => { await h.run("check"); });
  assert.equal(callsA, 1);

  let callsB = 0;
  const hostB = {
    async run() {
      callsB += 1;
      return { exitCode: callsB === 1 ? 1 : 0, stdout: "", stderr: "" };
    },
  };
  await assert.rejects(
    ensureRuntimeHomeOnce(hostB, async (h) => {
      const res = await h.run("check");
      if (res.exitCode !== 0) throw new Error("not writable");
    }),
    /not writable/,
  );
  await ensureRuntimeHomeOnce(hostB, async (h) => {
    const res = await h.run("check");
    if (res.exitCode !== 0) throw new Error("not writable");
  });
  await ensureRuntimeHomeOnce(hostB, async (h) => {
    const res = await h.run("check");
    if (res.exitCode !== 0) throw new Error("not writable");
  });
  assert.equal(callsB, 2);
});
