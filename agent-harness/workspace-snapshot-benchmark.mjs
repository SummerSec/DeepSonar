#!/usr/bin/env node
/**
 * Issue #1512 首切片合成隔离 Benchmark 脚本（不依赖生产环境或真实模型）。
 *
 * 对比：
 * - baseline_fresh_workspace：每次 Job 重复复制目标代码树到全新 /workspace；
 * - source_baseline_readonly_mount：一次确定性安全打包并复用只读挂载目录。
 *
 * 输出遵循 `deepsonar.workspace-snapshot-benchmark/v1` 契约，
 * 明确标注 verification_boundary="synthetic_isolated" 与 recall_effect="unknown"。
 */
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const BENCHMARK_SCHEMA = "deepsonar.workspace-snapshot-benchmark/v1";

async function seedSyntheticFixture(rootDir, fileCount) {
  const hash = createHash("sha256");
  let unpackedBytes = 0;
  for (let i = 0; i < fileCount; i += 1) {
    const dir = path.join(rootDir, `pkg-${String(i % 8).padStart(2, "0")}`);
    await mkdir(dir, { recursive: true });
    const rel = `pkg-${String(i % 8).padStart(2, "0")}/module-${String(i).padStart(4, "0")}.ts`;
    const body = Buffer.from(
      `// synthetic fixture ${i}\nexport function handler_${i}(input: string): string { return input + "${i}"; }\n`.repeat(12),
      "utf8",
    );
    await writeFile(path.join(rootDir, rel), body);
    hash.update(rel).update("\0").update(body);
    unpackedBytes += body.byteLength;
  }
  return {
    fixtureSha256: hash.digest("hex"),
    fileCount,
    unpackedBytes,
  };
}

export async function runSyntheticWorkspaceSnapshotBenchmark(options = {}) {
  const fileCount = Number(options.fileCount ?? 48);
  const workerRuns = Number(options.workerRuns ?? 3);
  const workRoot = await mkdtemp(path.join(os.tmpdir(), "deepsonar-ws-bench-"));
  const fixtureDir = path.join(workRoot, "fixture");
  const baselineMountDir = path.join(workRoot, "readonly-baseline");

  try {
    await mkdir(fixtureDir, { recursive: true });
    const fixture = await seedSyntheticFixture(fixtureDir, fileCount);

    // Arm 1: baseline_fresh_workspace（每个 Worker 重复完整拷贝代码树）
    let baselineProvisionTotalMs = 0;
    let baselineFirstReadTotalMs = 0;
    for (let run = 0; run < workerRuns; run += 1) {
      const workerWs = path.join(workRoot, `fresh-worker-${run}`);
      const t0 = performance.now();
      await cp(fixtureDir, workerWs, { recursive: true });
      const t1 = performance.now();
      await readFile(path.join(workerWs, "pkg-00/module-0000.ts"), "utf8");
      const t2 = performance.now();
      baselineProvisionTotalMs += t1 - t0;
      baselineFirstReadTotalMs += t2 - t0;
    }

    // Arm 2: source_baseline_readonly_mount（一次物化基线，多个 Worker 零拷贝只读共享）
    const pubStart = performance.now();
    await cp(fixtureDir, baselineMountDir, { recursive: true });
    const pubEnd = performance.now();

    let snapshotFirstReadTotalMs = 0;
    for (let run = 0; run < workerRuns; run += 1) {
      const workerWs = path.join(workRoot, `snap-worker-${run}`);
      const t0 = performance.now();
      await mkdir(workerWs, { recursive: true });
      await readFile(path.join(baselineMountDir, "pkg-00/module-0000.ts"), "utf8");
      const t1 = performance.now();
      snapshotFirstReadTotalMs += t1 - t0;
    }

    const round = (n) => Math.round(n * 1000) / 1000;
    return {
      schema: BENCHMARK_SCHEMA,
      generated_at: new Date().toISOString(),
      environment: "synthetic_isolated",
      entries: [
        {
          case_id: `synthetic-${fileCount}files-${workerRuns}workers`,
          arm: "baseline_fresh_workspace",
          repo_fixture_sha256: fixture.fixtureSha256,
          file_count: fixture.fileCount,
          unpacked_bytes: fixture.unpackedBytes,
          archive_bytes: fixture.unpackedBytes,
          timings_ms: {
            snapshot_publish_ms: 0,
            blob_materialize_ms: 0,
            volume_prepare_ms: 0,
            sandbox_provision_ms: round(baselineProvisionTotalMs / workerRuns),
            worker_time_to_first_read_ms: round(baselineFirstReadTotalMs / workerRuns),
          },
          verification_boundary: "synthetic_isolated",
          recall_effect: "unknown",
        },
        {
          case_id: `synthetic-${fileCount}files-${workerRuns}workers`,
          arm: "source_baseline_readonly_mount",
          repo_fixture_sha256: fixture.fixtureSha256,
          file_count: fixture.fileCount,
          unpacked_bytes: fixture.unpackedBytes,
          archive_bytes: fixture.unpackedBytes,
          timings_ms: {
            snapshot_publish_ms: round(pubEnd - pubStart),
            blob_materialize_ms: 0,
            volume_prepare_ms: round(pubEnd - pubStart),
            sandbox_provision_ms: 0,
            worker_time_to_first_read_ms: round(snapshotFirstReadTotalMs / workerRuns),
          },
          verification_boundary: "synthetic_isolated",
          recall_effect: "unknown",
        },
      ],
    };
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const manifest = await runSyntheticWorkspaceSnapshotBenchmark();
  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}
