#!/usr/bin/env node
/**
 * 提案 #1668 §10.2 真实传输字节对照基准（v0.8.9 全量预挂载 vs 阶段 C 按需交付）。
 *
 * 诚实边界：
 * - 统计的是本地临时目录中真实读出并写入卷目录的磁盘字节，不把元数据大小之和冒充网络流量；
 * - 本基准使用确定性合成夹具，不能替代生产多项目真实样本，严禁据此承诺生产环境的固定节省比例。
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, mkdtemp, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_BENCHMARK_ASSETS = Object.freeze([
  {
    id: "orders-openapi-v3",
    relativePath: "project/api/orders.openapi.json",
    byteLength: 42 * 1024,
    seedText: "{\"openapi\":\"3.1.0\",\"info\":{\"title\":\"Orders\",\"version\":\"3.0.0\"},\"paths\":{}}",
    domains: ["web", "mobile"],
    kinds: ["api"],
  },
  {
    id: "manual-guide-v1",
    relativePath: "project/docs/device-manual.md",
    byteLength: 128 * 1024,
    seedText: "# Device Manual\n\nSynthetic benchmark payload.\n",
    domains: ["iot"],
    kinds: ["document"],
  },
  {
    id: "android-apk-v1",
    relativePath: "project/builds/mobile-client.apk",
    byteLength: 2 * 1024 * 1024,
    seedText: "SYNTHETIC_APK_PAYLOAD_",
    domains: ["mobile"],
    kinds: ["package"],
  },
  {
    id: "firmware-blob-v1",
    relativePath: "project/firmware/gateway-fw.bin",
    byteLength: 4 * 1024 * 1024,
    seedText: "SYNTHETIC_FIRMWARE_PAYLOAD_",
    domains: ["iot"],
    kinds: ["firmware"],
  },
  {
    id: "audit-trace-log-v1",
    relativePath: "project/logs/archive-2026-12.log",
    byteLength: 1024 * 1024,
    seedText: "2026-12-21T12:00:00Z INFO synthetic log entry\n",
    domains: ["server"],
    kinds: ["log"],
  },
]);

export const DEFAULT_BENCHMARK_SCENARIOS = Object.freeze([
  {
    name: "counterexample_10_zero_initial_one_on_demand",
    description: "反例 10：无必需资料、5 份候选，启动后仅按需补取 1 份 42 KiB 接口文档并重复请求一次",
    candidateIds: ["orders-openapi-v3", "manual-guide-v1", "android-apk-v1", "firmware-blob-v1", "audit-trace-log-v1"],
    requiredIds: [],
    onDemandRequestIds: ["orders-openapi-v3"],
    duplicateRequestIds: ["orders-openapi-v3"],
  },
  {
    name: "cross_domain_required_plus_one_on_demand",
    description: "必需 1 份说明书（128 KiB）+ 运行中跨领域按需补取 1 份接口文档（42 KiB），跳过 7 MiB 无关二进制",
    candidateIds: ["orders-openapi-v3", "manual-guide-v1", "android-apk-v1", "firmware-blob-v1", "audit-trace-log-v1"],
    requiredIds: ["manual-guide-v1"],
    onDemandRequestIds: ["orders-openapi-v3"],
    duplicateRequestIds: [],
  },
  {
    name: "counterexample_16_isolated_zero_candidates",
    description: "反例 16：隔离知识作业或无候选作业不建卷，初始与全程交付字节均为 0",
    candidateIds: [],
    requiredIds: [],
    onDemandRequestIds: [],
    duplicateRequestIds: [],
  },
]);

function buildDeterministicPayload(seedText, byteLength) {
  const seed = Buffer.from(seedText, "utf8");
  const out = Buffer.alloc(byteLength);
  for (let offset = 0; offset < byteLength; offset += seed.length) {
    seed.copy(out, offset, 0, Math.min(seed.length, byteLength - offset));
  }
  return out;
}

/** 流式拷贝并计算真实落盘字节数与 SHA-256（拒绝按元数据大小估算）。 */
async function copyFileMeasuringBytes(sourcePath, destinationPath) {
  await mkdir(path.dirname(destinationPath), { recursive: true });
  const hash = createHash("sha256");
  let bytes = 0;
  await new Promise((resolve, reject) => {
    const reader = createReadStream(sourcePath);
    const writer = createWriteStream(destinationPath, { flags: "wx" });
    reader.on("data", (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    reader.on("error", reject);
    writer.on("error", reject);
    writer.on("finish", resolve);
    reader.pipe(writer);
  });
  const written = await stat(destinationPath);
  if (written.size !== bytes) {
    throw new Error(`disk size mismatch: expected ${bytes}, observed ${written.size}`);
  }
  return { bytes, sha256: hash.digest("hex") };
}

async function countFilesRecursive(dir) {
  let count = 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += await countFilesRecursive(full);
    else if (entry.isFile()) count += 1;
  }
  return count;
}

export async function runDeliveryByteBenchmark(options = {}) {
  const assets = options.assets ?? DEFAULT_BENCHMARK_ASSETS;
  const scenarios = options.scenarios ?? DEFAULT_BENCHMARK_SCENARIOS;
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "deepsonar-phase-d-bench-"));

  try {
    const sourceDir = path.join(rootDir, "blob-store");
    await mkdir(sourceDir, { recursive: true });
    const materialized = new Map();

    for (const asset of assets) {
      const buf = buildDeterministicPayload(asset.seedText, asset.byteLength);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const sourcePath = path.join(sourceDir, `${asset.id}.blob`);
      await writeFile(sourcePath, buf);
      materialized.set(asset.id, { spec: asset, sourcePath, sha256 });
    }

    const results = [];

    for (const scenario of scenarios) {
      const candidates = scenario.candidateIds.map((id) => {
        const entry = materialized.get(id);
        if (!entry) throw new Error(`unknown benchmark asset id: ${id}`);
        return entry;
      });
      const candidateTotalBytes = candidates.reduce((sum, item) => sum + item.spec.byteLength, 0);
      const usedSet = new Set([...scenario.requiredIds, ...scenario.onDemandRequestIds]);

      // 1) v0.8.9 基线：全量冻结预挂载到整个卷根
      const baselineRoot = path.join(rootDir, `v089-${scenario.name}-${randomUUID().slice(0, 8)}`);
      let baselineBytes = 0;
      let baselineUnusedBytes = 0;
      if (candidates.length > 0) {
        await mkdir(baselineRoot, { recursive: true });
        for (const item of candidates) {
          const dest = path.join(baselineRoot, ...item.spec.relativePath.split("/"));
          const copied = await copyFileMeasuringBytes(item.sourcePath, dest);
          if (copied.sha256 !== item.sha256) throw new Error("baseline copy sha256 mismatch");
          baselineBytes += copied.bytes;
          if (!usedSet.has(item.spec.id)) baselineUnusedBytes += copied.bytes;
        }
      }
      const v089Baseline = {
        volumeCreated: candidates.length > 0,
        initialFilesDelivered: candidates.length,
        initialBytesCopied: baselineBytes,
        onDemandFilesDelivered: 0,
        onDemandBytesCopied: 0,
        duplicateRequestIncrementalBytes: 0,
        totalFilesDelivered: candidates.length,
        totalBytesCopied: baselineBytes,
        requiredFilesMatched: scenario.requiredIds.filter((id) => scenario.candidateIds.includes(id)).length,
        requiredFilesExpected: scenario.requiredIds.length,
        unusedCandidateBytesExposed: baselineUnusedBytes,
        stagingResidualFiles: 0,
      };

      // 2) 阶段 C 按需交付：严格区分 published/ 与兄弟 staging/，同文件系统硬链接曝光
      const phaseCRoot = path.join(rootDir, `phasec-${scenario.name}-${randomUUID().slice(0, 8)}`);
      const publishedDir = path.join(phaseCRoot, "published");
      const stagingDir = path.join(phaseCRoot, "staging");
      const volumeCreated = candidates.length > 0;
      const deliveredSet = new Set();
      let initialFiles = 0;
      let initialBytes = 0;
      let onDemandFiles = 0;
      let onDemandBytes = 0;
      let dupBytes = 0;

      if (volumeCreated) {
        await mkdir(publishedDir, { recursive: true });
        await mkdir(stagingDir, { recursive: true });

        const publishViaStaging = async (assetId) => {
          if (deliveredSet.has(assetId)) {
            return { newlyPublished: false, bytes: 0 };
          }
          const item = materialized.get(assetId);
          if (!item || !scenario.candidateIds.includes(assetId)) {
            throw new Error(`asset ${assetId} not in frozen candidate set`);
          }
          const staged = path.join(stagingDir, `${assetId}-${randomUUID()}.tmp`);
          const target = path.join(publishedDir, ...item.spec.relativePath.split("/"));
          const copied = await copyFileMeasuringBytes(item.sourcePath, staged);
          if (copied.sha256 !== item.sha256 || copied.bytes !== item.spec.byteLength) {
            await unlink(staged).catch(() => undefined);
            throw new Error(`staging integrity mismatch for ${assetId}`);
          }
          await mkdir(path.dirname(target), { recursive: true });
          // 仅允许首次硬链接不可覆盖曝光，并立即清理 staging 临时文件
          await link(staged, target);
          await unlink(staged);
          deliveredSet.add(assetId);
          return { newlyPublished: true, bytes: copied.bytes };
        };

        for (const reqId of scenario.requiredIds) {
          const r = await publishViaStaging(reqId);
          if (r.newlyPublished) {
            initialFiles += 1;
            initialBytes += r.bytes;
          }
        }
        for (const onDemandId of scenario.onDemandRequestIds) {
          const r = await publishViaStaging(onDemandId);
          if (r.newlyPublished) {
            onDemandFiles += 1;
            onDemandBytes += r.bytes;
          }
        }
        for (const dupId of scenario.duplicateRequestIds ?? []) {
          const r = await publishViaStaging(dupId);
          dupBytes += r.bytes;
        }
      }

      const stagingResidualFiles = volumeCreated ? await countFilesRecursive(stagingDir) : 0;
      const publishedCount = volumeCreated ? await countFilesRecursive(publishedDir) : 0;
      if (publishedCount !== initialFiles + onDemandFiles) {
        throw new Error(`published file count mismatch: expected ${initialFiles + onDemandFiles}, got ${publishedCount}`);
      }

      const phaseCOnDemand = {
        volumeCreated,
        initialFilesDelivered: initialFiles,
        initialBytesCopied: initialBytes,
        onDemandFilesDelivered: onDemandFiles,
        onDemandBytesCopied: onDemandBytes,
        duplicateRequestIncrementalBytes: dupBytes,
        totalFilesDelivered: initialFiles + onDemandFiles,
        totalBytesCopied: initialBytes + onDemandBytes + dupBytes,
        requiredFilesMatched: scenario.requiredIds.filter((id) => deliveredSet.has(id)).length,
        requiredFilesExpected: scenario.requiredIds.length,
        unusedCandidateBytesExposed: 0,
        stagingResidualFiles,
      };

      results.push({
        name: scenario.name,
        description: scenario.description,
        candidateCount: candidates.length,
        candidateTotalBytes,
        v089Baseline,
        phaseCOnDemand,
        initialBytesDelta: v089Baseline.initialBytesCopied - phaseCOnDemand.initialBytesCopied,
        totalBytesDelta: v089Baseline.totalBytesCopied - phaseCOnDemand.totalBytesCopied,
      });
    }

    return {
      schema: "deepsonar.shared-asset-delivery-benchmark/v1",
      evidence_scope: "synthetic_local_fs_benchmark",
      production_saving_ratio_claimed: false,
      disclaimer:
        "本基准仅在本地临时文件系统对合成夹具执行真实磁盘拷贝字节统计，无真实生产项目对照组样本前不承诺生产传输节省比例。",
      generated_at: new Date().toISOString(),
      scenarios: results,
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const asJson = process.argv.includes("--json");
  const report = await runDeliveryByteBenchmark();
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    console.log(`[shared-asset-delivery-benchmark] scope=${report.evidence_scope} production_saving_ratio_claimed=${report.production_saving_ratio_claimed}`);
    console.log(`声明：${report.disclaimer}`);
    for (const row of report.scenarios) {
      console.log(
        `- ${row.name}: candidates=${row.candidateCount} (${row.candidateTotalBytes} B) | `
        + `v0.8.9 init=${row.v089Baseline.initialBytesCopied} B total=${row.v089Baseline.totalBytesCopied} B | `
        + `phaseC init=${row.phaseCOnDemand.initialBytesCopied} B total=${row.phaseCOnDemand.totalBytesCopied} B `
        + `(staging_residual=${row.phaseCOnDemand.stagingResidualFiles})`,
      );
    }
  }
}
