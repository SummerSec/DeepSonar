import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #893: publication and bundled writeback are independent stages over one frozen
// payload. These assertions exist because v0.6.6-v0.6.10 each failed exactly where the
// two were chained: a writeback problem withheld the Release.
const require = createRequire(new URL("../apps/scheduler/package.json", import.meta.url));
const yaml = require("yaml");

const release = yaml.parse(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8"));
const resume = yaml.parse(readFileSync(new URL("../.github/workflows/release-resume.yml", import.meta.url), "utf8"));

const jobs = release.jobs;
const kaliSteps = jobs["kali-minimal"].steps;
for (const arch of ["amd64", "arm64"]) {
  const build = kaliSteps.find(step => step.id === `build-${arch}`);
  const cache = "type=registry,ref=${{ steps.release.outputs.image_name }}:buildcache-" + arch;
  assert.equal(build.with["cache-from"].trim(), cache);
  assert.equal(build.with["cache-to"].trim(), `${cache},mode=max`, "Kali 发布只向各架构的镜像仓库写一次完整缓存");
}

assert.ok(jobs["release-publish"], "release.yml must publish in its own stage");
assert.ok(jobs["release-writeback"], "release.yml must write back in its own stage");
assert.equal(jobs.release, undefined, "the combined release job must be gone");

// 1. A writeback failure cannot withhold the Release.
assert.equal(
  (jobs["release-publish"].needs ?? []).includes("release-writeback"),
  false,
  "publication must not wait for the writeback",
);
assert.equal(jobs["release-writeback"]["continue-on-error"], true,
  "a writeback failure stays visible without invalidating the published Release");

// 2. Both stages consume the same frozen payload and nothing else.
for (const name of ["release-publish", "release-writeback"]) {
  const steps = jobs[name].steps ?? [];
  const downloads = steps.filter((step) => String(step.uses ?? "").startsWith("actions/download-artifact"));
  assert.ok(downloads.length >= 1, `${name} must consume published artifacts`);
  assert.ok(
    downloads.some((step) => step.with?.name === "platform-release-payload"),
    `${name} must read the frozen payload`,
  );
}

// 3. Each stage delegates to the shared, tested script rather than inline shell.
const scriptOf = (name, path) => {
  const steps = jobs[name].steps ?? [];
  return steps.some((step) => String(step.run ?? "").includes(path));
};
assert.ok(scriptOf("release-publish", "release-publish.sh"), "publication uses release-publish.sh");
assert.ok(scriptOf("release-writeback", "release-writeback.sh"), "writeback uses release-writeback.sh");

// 4. The resume entry exists and can run either stage without rebuilding.
const trigger = resume.on?.workflow_dispatch?.inputs ?? {};
for (const key of ["version", "source_run_id", "stages"]) {
  assert.ok(trigger[key], `release-resume must accept ${key}`);
}
assert.deepEqual(trigger.stages.options, ["both", "writeback", "publish"]);
const resumeSteps = resume.jobs?.resume?.steps ?? [];
assert.ok(
  resumeSteps.some((step) => String(step.run ?? "").includes("release-resume.mjs")),
  "resume must reuse the original run's artifacts instead of rebuilding",
);
assert.ok(resumeSteps.some((step) => String(step.run ?? "").includes("release-writeback.sh")));
assert.ok(resumeSteps.some((step) => String(step.run ?? "").includes("release-publish.sh")));
assert.ok(resume.permissions?.["pull-requests"] === "write", "resume needs to merge the writeback PR");

// 5. Neither stage regressed the guard that keeps an existing Release untouched.
const publishScript = readFileSync(new URL("./release-publish.sh", import.meta.url), "utf8");
assert.match(publishScript, /gh release view/u);
assert.match(publishScript, /leaving it untouched/u);
const writebackScript = readFileSync(new URL("./release-writeback.sh", import.meta.url), "utf8");
assert.match(writebackScript, /git diff --cached --quiet/u, "writeback stays idempotent by early exit");
assert.match(writebackScript, /release-writeback\.mjs/u);

// 6. #899: `git checkout -f -B` restores every tracked file to the default branch, so the
// bundled catalog must be captured into a temp BEFORE that checkout. v0.6.12 captured it
// after the checkout, committed only deploy/.env.example and left the catalog a release
// behind. Presence-only assertions cannot see an ordering mistake, so pin the order.
const captureAt = writebackScript.indexOf('cp "$registry_file" "$tmp_registry"');
// Match the command, not the prose that documents the hazard in the file header.
const checkoutAt = writebackScript.search(/^git checkout -f -B "/mu);
assert.ok(captureAt >= 0, "writeback must capture the bundled catalog into a temp file");
assert.ok(checkoutAt >= 0, "writeback must switch to the bot branch");
assert.ok(captureAt < checkoutAt,
  "writeback must capture deploy/runtime-image-registry.json before git checkout -f -B overwrites it (#899)");
assert.ok(writebackScript.indexOf('check-platform-release.mjs --write-env') < checkoutAt,
  "the deployment example must be rewritten from the captured catalog before the checkout");
assert.ok(writebackScript.indexOf('cp "$tmp_registry" "$registry_file"') > checkoutAt,
  "the captured catalog must be restored on top of the bot branch");

// 运行实际发布步骤，只替换 Docker 和计时器。缓存命中仍走真实的清单判断。
const merge = kaliSteps.find(step => step.id === "merge");
const dir = mkdtempSync(join(tmpdir(), "kali-release-"));
try {
  const digest = "sha256:" + "c".repeat(64);
  const image = "127.0.0.1:5000/deepsonar-kali-minimal";
  const src = image + ":src-release-fixture";
  const acr = "127.0.0.1:5001/kali";
  const hub = "127.0.0.1:5002/kali";
  const tags = repo => repo + ":v1\n" + repo + ":sha";
  const file = name => join(dir, name);
  // 模拟超时消耗的真实预算，验证下一仓库只能使用剩余时间。
  const clock = `
timeout() {
  local duration="$3" status=0
  echo "timeout $*" >> "$LOG"
  shift 3
  "$@" || status=$?
  if (( status == 124 )); then SECONDS=$((SECONDS + \${duration%s})); fi
  return "$status"
}
`;
  writeFileSync(file("docker"), `#!/bin/bash
set -eu
echo "$*" >> "$LOG"
case "$3" in
  create)
    if [[ "$*" == *"$ACR:v1"* ]]; then exit "$ACR_STATUS"; fi
    while (( $# )); do
      if [[ "$1" == --metadata-file ]]; then
        printf '{"containerimage.descriptor":{"digest":"%s"}}' "$EXPECTED" > "$2"
      fi
      shift
    done ;;
  inspect)
    if [[ "$4" == "$BAD_TAG" ]]; then echo "$AMD64_DIGEST"; else echo "$EXPECTED"; fi ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const run = (extra = {}) => {
    for (const path of ["log", "output", "env"]) writeFileSync(file(path), "");
    const result = spawnSync("bash", ["-c", clock + merge.run], {
      cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 10000,
      env: {
        PATH: dir + ":" + process.env.PATH, LOG: file("log"), GITHUB_ENV: file("env"),
        GITHUB_OUTPUT: file("output"), GITHUB_STEP_SUMMARY: file("summary"), RUNNER_TEMP: dir,
        IMAGE_NAME: image, SKIP: "false", SRC_TAG: "src-release-fixture",
        SOURCE_DIGEST: "", AMD64_DIGEST: "sha256:" + "a".repeat(64), ARM64_DIGEST: "sha256:" + "b".repeat(64),
        GHCR_TAGS: tags(image), ACR_CONFIGURED: "true", ACR_TAGS: tags(acr), DOCKERHUB_TAGS: tags(hub),
        DOCKERHUB_CONFIGURED: "true", EXPECTED: digest, ACR: acr, ACR_STATUS: "0", BAD_TAG: "",
        PREVIOUS_REGISTRY: file("catalog"), ...extra,
      },
    });
    assert.ifError(result.error);
    const log = readFileSync(file("log"), "utf8");
    const creates = log.split("\n").filter(line => line.startsWith("buildx imagetools create "));
    const output = readFileSync(file("output"), "utf8");
    const failed = readFileSync(file("env"), "utf8").includes("CHANNEL_PUBLISH_FAILED=true");
    return { ...result, log, creates, output, failed };
  };
  writeFileSync(file("catalog"), '{"images":[]}');
  const first = run({ ACR_STATUS: "124", BAD_TAG: acr + ":sha" });
  assert.equal(first.creates.length, 2, "先固定 GHCR 缓存，ACR 超时后不重复传输");
  assert.ok(first.creates[0].includes(src));
  assert.match(first.creates[0], /@sha256:a{64} .*@sha256:b{64}/);
  const verifiedAt = first.log.indexOf("inspect " + src);
  assert.ok(verifiedAt >= 0 && verifiedAt < first.log.indexOf(first.creates[1]));
  assert.ok(first.creates[1].endsWith(image + "@" + digest));
  assert.ok(first.log.includes("inspect " + acr + ":sha"));
  assert.equal(first.status, 1);
  assert.ok(first.failed);
  assert.equal(first.output, "");
  assert.ok(merge["timeout-minutes"] <= 35);

  const cached = { SKIP: "true", SOURCE_DIGEST: digest, AMD64_DIGEST: "", ARM64_DIGEST: "" };
  const retry = run({ ...cached, ACR_STATUS: "124" });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.creates.length, 3, "仅命中构建缓存，仍须补齐所有通道的版本标签");
  const budgets = [...retry.log.matchAll(/^timeout -k 30s (\d+)s docker buildx imagetools create/gm)]
    .map(match => Number(match[1]));
  assert.equal(budgets[0], 25 * 60);
  assert.ok(budgets[1] > 0 && budgets[0] + budgets[1] <= 28 * 60);
  for (const command of retry.creates) {
    assert.ok(command.endsWith(image + "@" + digest));
    assert.ok(!command.includes("--annotation") && !command.includes(src));
  }
  for (const repo of [image, acr, hub]) {
    for (const tag of tags(repo).split("\n")) assert.ok(retry.log.includes("inspect " + tag));
  }
  assert.equal(retry.output, "digest=" + digest + "\n");
  assert.ok(!retry.failed);

  for (const extra of [{ BAD_TAG: src }, { BAD_TAG: hub + ":sha" }, { ACR_STATUS: "1" },
    { ACR_TAGS: "" }, { DOCKERHUB_TAGS: "" }, { ...cached, SOURCE_DIGEST: "bad" }]) {
    const rejected = run(extra);
    assert.notEqual(rejected.status, 0, JSON.stringify(extra));
    assert.equal(rejected.output, "");
  }
  const single = run({ ACR_CONFIGURED: "false", ACR_TAGS: "", DOCKERHUB_CONFIGURED: "false", DOCKERHUB_TAGS: "" });
  assert.equal(single.status, 0, single.stderr);
  assert.equal(single.creates.length, 2);

  writeFileSync(file("catalog"), "{");
  const broken = run(cached);
  assert.notEqual(broken.status, 0);
  assert.equal(broken.log, "", "清单解析失败时不得改写仓库标签");
  assert.equal(broken.output, "");

  const version = { digest, version: "1.0.0", registry_evidence: {} };
  writeFileSync(file("catalog"), JSON.stringify({ images: [{ image_key: "deepsonar-kali-minimal", versions: [version] }] }));
  const kept = run(cached);
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(kept.log, "", "已入库的相同摘要无需重复发布");
  assert.equal(kept.output, "digest=" + digest + "\n");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("发布与回写的独立恢复、Kali 缓存复用和跨仓库摘要核验通过");
