import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { parseOfficialCatalog, type OfficialCatalog } from "./official-catalog.js";

const REPO = "SummerSec/DeepSonar";
const REPO_ID = 1242501120;
const WORKFLOW_ID = 325183280;
const GITHUB_ACTIONS_ID = 41898282;
const CATALOG_PATH = "agent-harness/official-skill-catalog.json";
const BUNDLED_SHA256 = "25a07ceb5dac5031badd73f9a00b2430e345edb8aae2bb169e1fc1c0248849b6";
const MAX_BYTES = 2 * 1024 * 1024;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export type OfficialCatalogErrorCode = "official_release_unverified" | "official_download_failed"
  | "official_digest_invalid" | "official_format_invalid" | "official_version_conflict" | "official_check_timeout";
export class OfficialCatalogError extends Error {
  constructor(readonly code: OfficialCatalogErrorCode) { super(code); }
}

function decode(bytes: Buffer, expectedHash: string): OfficialCatalog {
  if (sha256(bytes) !== expectedHash) throw new OfficialCatalogError("official_digest_invalid");
  let json: unknown;
  try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new OfficialCatalogError("official_format_invalid"); }
  const parsed = parseOfficialCatalog(json);
  if (!parsed.ok) throw new OfficialCatalogError("official_format_invalid");
  return parsed.catalog;
}

export async function readBundledOfficialCatalog(): Promise<OfficialCatalog> {
  const bytes = await readFile(new URL(`../../../../../${CATALOG_PATH}`, import.meta.url));
  return decode(bytes, BUNDLED_SHA256);
}

async function download(url: string, get: typeof fetch, signal?: AbortSignal): Promise<Buffer> {
  const response = await get(url, { redirect: "error", signal, headers: { Accept: "application/json" } });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new OfficialCatalogError("official_download_failed");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_BYTES) throw new OfficialCatalogError("official_download_failed");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
}

const releaseShape = z.object({ tag_name: z.string().regex(/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/),
  draft: z.literal(false), prerelease: z.literal(false), author: z.object({ id: z.literal(GITHUB_ACTIONS_ID), login: z.literal("github-actions[bot]") }),
  assets: z.array(z.object({ name: z.string(), state: z.string(), digest: z.string().nullable().optional() })) });
const runShape = z.object({
  id: z.number().int().positive(), run_attempt: z.number().int().positive(), workflow_id: z.literal(WORKFLOW_ID), path: z.literal(".github/workflows/release.yml"),
  event: z.enum(["push", "workflow_dispatch"]), head_branch: z.string(), head_sha: z.string().regex(/^[a-f0-9]{40}$/),
  status: z.literal("completed"), repository: z.object({ id: z.literal(REPO_ID) }), head_repository: z.object({ id: z.literal(REPO_ID) }),
});

/** GitHub 的正式发布记录证明来源。只按已成功发布的固定提交取字节，谢绝分支、跳转与可替换附件。 */
export async function fetchOfficialCatalog(signal?: AbortSignal, get: typeof fetch = fetch): Promise<{ catalog: OfficialCatalog; release: string; commit: string }> {
  const api = `https://api.github.com/repos/${REPO}`;
  const json = async (suffix: string): Promise<unknown> => JSON.parse((await download(`${api}${suffix}`, get, signal)).toString("utf8"));
  const release = releaseShape.safeParse(await json("/releases/latest"));
  if (!release.success) throw new OfficialCatalogError("official_release_unverified");
  const tag = release.data.tag_name;
  const assets = release.data.assets.filter(asset => asset.name === "official-skill-catalog.json");
  const digest = assets.length === 1 && assets[0]?.state === 'uploaded' ? assets[0].digest : null;
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new OfficialCatalogError("official_release_unverified");
  // 解引用轻量及附注 tag，核对发布工作流运行仍绑定同一提交。
  const commitSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) });
  const ref = commitSchema.safeParse(await json(`/commits/refs%2Ftags%2F${tag}`));
  if (!ref.success) throw new OfficialCatalogError("official_release_unverified");
  const commit = ref.data.sha;
  const runs = z.object({ workflow_runs: z.array(z.unknown()) }).safeParse(await json(
    `/actions/workflows/${WORKFLOW_ID}/runs?branch=${tag}&head_sha=${commit}&status=completed&per_page=10`,
  ));
  const run = runs.success && runs.data.workflow_runs.map(value => runShape.safeParse(value))
    .find(result => result.success && result.data.head_sha === commit && result.data.head_branch === tag);
  if (!run || !run.success) throw new OfficialCatalogError("official_release_unverified");
  const jobShape = z.object({ name: z.string(), head_sha: z.string(), conclusion: z.string().nullable(),
    steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })).nullable() });
  const jobs = z.object({ jobs: z.array(jobShape) }).safeParse(await json(
    `/actions/runs/${run.data.id}/attempts/${run.data.run_attempt}/jobs?per_page=100`,
  ));
  if (!jobs.success) throw new OfficialCatalogError("official_release_unverified");
  const completedStep = (name: string, stepName: string) => jobs.data.jobs.some(job => job.name === name
    && job.head_sha === commit && job.conclusion === "success" && job.steps?.some(step => step.conclusion === "success" && step.name === stepName));
  // 恢复流程也要用已经冻结、签名的原产物创建正式 Release。
  if (!completedStep("prepare-release", "Freeze exact validated release payload")
    || !completedStep("platform-signatures", "Sign frozen GHCR indexes and verify positive and tampered metadata")) {
    throw new OfficialCatalogError("official_release_unverified");
  }
  const bytes = await download(`https://raw.githubusercontent.com/${REPO}/${commit}/${CATALOG_PATH}`, get, signal);
  return { catalog: decode(bytes, digest.slice(7)), release: tag, commit };
}
