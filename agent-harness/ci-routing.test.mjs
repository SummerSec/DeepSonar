import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { hasChromeArm64Gate } from "./ci-chrome-arm64-gate.mjs";
import { GATE_SHARDS, GATE_SHARD_RESULT_VARS } from "./gate-shards.mjs";

const { parse, stringify } = createRequire(new URL("../apps/scheduler/package.json", import.meta.url))("yaml");
const root = new URL("../", import.meta.url);
const source = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8");
const workflow = parse(source);
const jobs = workflow.jobs;
const classify = jobs.changes.steps.find((step) => step.id === "classify").run;
const summary = jobs["ci-summary"].steps.find((step) => step.name === "Verify required results").run;
const heavy = ["windows-upgrade-backend", "crash-recovery", "lexical-pressure", "pi-om-growth", ...GATE_SHARDS, "runtime-images", "chrome-fuzz-arm64-build", "chrome-fuzz-arm64"];
const resultVars = ["WINDOWS", "CRASH", "LEXICAL", "PIOM", ...Object.values(GATE_SHARD_RESULT_VARS), "IMAGES", "FUZZ_BUILD", "FUZZ"];
const runSummary = (overrides = {}) => spawnSync("bash", ["-c", summary], {
  env: { ...process.env, CHANGES: "success", DOCS: "success", DOCS_ONLY: "false", MODE: "ready-full", PLAN_STATUS: "ok",
    // #961: the ARM pair is judged by the plan, so the default fixture must answer it.
    FUZZ_ARM_REQUIRED: "required",
    ...Object.fromEntries(resultVars.map((name) => [name, "success"])), ...overrides }, encoding: "utf8",
});

test("actual classifier handles docs, runtime inputs, unknowns, rename/delete and dispatch", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-routing-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  try {
    git("init", "-q"); git("config", "user.email", "ci@example.invalid"); git("config", "user.name", "CI fixture");
    writeFileSync(join(dir, "README.md"), "initial\n");
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "CHANGELOG.md"), "initial\n");
    writeFileSync(join(dir, "docs/PI_RPC_PAYLOAD_LIMITS.md"), "initial\n");
    git("add", "."); git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    mkdirSync(join(dir, "agent-harness"), { recursive: true });
    writeFileSync(join(dir, "agent-harness/classify-ci-changes.mjs"), readFileSync(new URL("agent-harness/classify-ci-changes.mjs", root)));
    const classifyHead = (event = "pull_request", head = git("rev-parse", "HEAD"), baseRef = base) => {
      const output = join(dir, "output"); writeFileSync(output, "");
      const run = spawnSync("bash", ["-c", classify], { cwd: dir, encoding: "utf8",
        env: { ...process.env, EVENT_NAME: event, PR_BASE: baseRef, PR_HEAD: head, GITHUB_OUTPUT: output } });
      const invalidRevision = event === "pull_request" && (!head || head === "missing-ref");
      assert.equal(run.status, invalidRevision ? 1 : 0, run.stderr);
      return readFileSync(output, "utf8").trim().split("\n").find(line => line.startsWith("docs_only="));
    };
    assert.equal(classifyHead(), "docs_only=false", "empty diff");
    for (const [files, expected] of [
      [["README.md"], true], [["docs/README.md"], true], [["docs/architecture/README.md"], true],
      [["CHANGELOG.md", "docs/PI_RPC_PAYLOAD_LIMITS.md"], true],
      [["CHANGELOG.md", "docs/PI_RPC_PAYLOAD_LIMITS.md", "skills/audit/SKILL.md"], false],
      [["docs/guide.md"], false], [["docs/architecture/new.md"], false], [["docs/说明 文档.md"], false],
      [["docs/README.md "], false],
      [["LICENSE"], true], [["README.md", "apps/new.ts"], false],
      [["agent-harness/runtime-manuals/tools/binutils.md"], false],
      [["agent-harness/runtime-manuals/other.md"], false], [["agent-harness/other.md"], false],
      [["skills/example/SKILL.md"], false], [["docs/evidence/result.md"], false],
      [["docs/data.json"], false], [["unknown.md"], false], [[".github/workflows/ci.yml"], false],
      // #1221 及后续文档白名单扩展：AGENTS.md、已核对 docs/*.md、受控单层 plans/specs 与 4 位编号 ADR。
      [["DESIGN.md"], true],
      [["AGENTS.md"], true],
      [["AGENTS.md", "DESIGN.md", "README.md"], true],
      [["docs/AGENT_REPAIR_LIFECYCLE.md", "docs/architecture/adr/0026-remove-project-task-queue.md", "docs/superpowers/specs/2026-11-21-task-knowledge-closeout-design.md"], true],
      [["DESIGN.md", "docs/superpowers/plans/2026-11-22-project-knowledge-library.md"], true],
      [["docs/superpowers/plans/2026-12-01-new-design.md"], true],
      [["docs/superpowers/specs/new-spec.md"], true],
      [["docs/architecture/adr/0027-future-decision.md"], true],
      [["docs/superpowers/plans/notes.txt"], false],
      [["docs/superpowers/plans/sub/dir.md"], false],
      [["docs/superpowers/plans/.hidden.md"], false],
      [["docs/superpowers/plans/plan.md.bak"], false],
      [["docs/superpowers/plans/说明.md"], false],
      [["docs/superpowers/specs/notes.txt"], false],
      [["docs/superpowers/specs/sub/dir.md"], false],
      [["docs/superpowers/specs/.hidden.md"], false],
      [["docs/architecture/adr/notes.md"], false],
      [["docs/architecture/adr/sub/0027-nested.md"], false],
      [["docs/DEPRECATIONS.md"], false],
      [["CLAUDE.md"], false],
      [[".agents/skills/architecture-doc-sync/SKILL.md"], true],
      [[".agents/skills/typescript-best-practices/SKILL.md"], true],
      [[".agents/skills/typescript-best-practices/references/patterns.md"], true],
      [[".agents/skills/typescript-best-practices/SKILL.md", ".agents/skills/typescript-best-practices/references/patterns.md"], true],
      [[".agents/skills/typescript-best-practices/other.md"], false],
      [[".agents/skills/typescript-best-practices/SKILL.md", "apps/scheduler/src/index.ts"], false],
      [[".agents/skills/other-skill/SKILL.md"], false],
      [["DESIGN.md", "apps/web/src/App.tsx"], false],
      [["docs/superpowers/plans/2026-12-01-new-design.md", "packages/shared-types/src/x.ts"], false],
    ]) {
      git("reset", "--hard", base);
      for (const file of files) {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        writeFileSync(join(dir, file), "changed\n");
      }
      git("add", "--", ...files); git("commit", "-qm", "fixture");
      assert.equal(classifyHead(), `docs_only=${expected}`, files.join(","));
      assert.equal(classifyHead("workflow_dispatch"), "docs_only=false");
      assert.equal(classifyHead("push"), "docs_only=false");
    }
    // #1221 review：真实 Git 的符号链接不能靠名字混进文档快车道。
    git("reset", "--hard", base);
    mkdirSync(join(dir, "docs/superpowers/plans"), { recursive: true });
    symlinkSync("../../README.md", join(dir, "docs/superpowers/plans/new-link.md"));
    git("add", "docs/superpowers/plans"); git("commit", "-qm", "symlink-add");
    assert.equal(classifyHead(), "docs_only=false", "新增符号链接不是普通文档");
    git("checkout", "-f", "-q", base);
    mkdirSync(join(dir, "docs/superpowers/plans"), { recursive: true });
    writeFileSync(join(dir, "docs/superpowers/plans/target-a.md"), "a\n");
    writeFileSync(join(dir, "docs/superpowers/plans/target-b.md"), "b\n");
    symlinkSync("target-a.md", join(dir, "docs/superpowers/plans/existing-link.md"));
    git("add", "docs/superpowers/plans"); git("commit", "-qm", "symlink-base");
    const symlinkBase = git("rev-parse", "HEAD");
    git("checkout", "-f", "-q", "-B", "retarget", symlinkBase);
    rmSync(join(dir, "docs/superpowers/plans/existing-link.md"));
    symlinkSync("target-b.md", join(dir, "docs/superpowers/plans/existing-link.md"));
    writeFileSync(join(dir, "DESIGN.md"), "changed\n");
    git("add", "docs/superpowers/plans", "DESIGN.md"); git("commit", "-qm", "symlink-retarget");
    const retargetHead = git("rev-parse", "HEAD");
    assert.equal(classifyHead("pull_request", retargetHead, symlinkBase), "docs_only=false", "既有链接改向不是普通文档");

    git("reset", "--hard", base); git("rm", "README.md"); git("commit", "-qm", "delete");
    assert.equal(classifyHead(), "docs_only=false");
    git("reset", "--hard", base); git("mv", "README.md", "DESIGN.md"); git("commit", "-qm", "rename");
    assert.equal(classifyHead(), "docs_only=false");
    assert.equal(classifyHead("pull_request", "missing-ref"), "docs_only=false", "git failure is full");
    assert.equal(classifyHead("pull_request", ""), "docs_only=false", "missing input is full");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("actual summary rejects failures, cancellation, missing outputs and unexpected skips", () => {
  assert.equal(runSummary().status, 0);
  const docs = { MODE: "docs", DOCS_ONLY: "true", FUZZ_ARM_REQUIRED: "skipped", ...Object.fromEntries(resultVars.map((name) => [name, "skipped"])) };
  assert.equal(runSummary(docs).status, 0);
  for (const result of ["failure", "cancelled", "skipped", ""]) {
    for (const name of ["CHANGES", "DOCS", ...resultVars]) {
      assert.notEqual(runSummary({ [name]: result }).status, 0, `${name}: ${result}`);
      if (name === "CHANGES" || name === "DOCS" || result !== "skipped") {
        assert.notEqual(runSummary({ ...docs, [name]: result }).status, 0);
      }
    }
  }
  for (const DOCS_ONLY of ["", "unknown"]) assert.notEqual(runSummary({ DOCS_ONLY }).status, 0);
  for (const name of resultVars) assert.notEqual(runSummary({ ...docs, [name]: "success" }).status, 0);
  // #836 tier assertions: a Draft runs never report a merge verdict, and a
  // failed run plan cannot be summarised as success.
  for (const MODE of ["draft-fast", "", "unknown"]) assert.notEqual(runSummary({ MODE }).status, 0, `MODE=${MODE}`);
  assert.notEqual(runSummary({ PLAN_STATUS: "failed" }).status, 0);
  assert.notEqual(runSummary({ PLAN_STATUS: "" }).status, 0);
  assert.notEqual(runSummary({ ...docs, DOCS_ONLY: "false" }).status, 0, "docs tier must report docs_only=true");

  // #961: the ARM pair is judged by the run plan instead of always being required.
  const armSkipped = { FUZZ_ARM_REQUIRED: "skipped", FUZZ_BUILD: "skipped", FUZZ: "skipped" };
  assert.equal(runSummary(armSkipped).status, 0, "plan-authorized skip must pass");
  for (const FUZZ_ARM_REQUIRED of ["", "unknown", "required "]) {
    assert.notEqual(runSummary({ FUZZ_ARM_REQUIRED }).status, 0, `chrome_fuzz_arm=${JSON.stringify(FUZZ_ARM_REQUIRED)}`);
  }
  assert.notEqual(runSummary({ FUZZ_ARM_REQUIRED: "required", FUZZ_BUILD: "skipped" }).status, 0, "required but skipped");
  assert.notEqual(runSummary({ ...armSkipped, FUZZ_BUILD: "success" }).status, 0, "planned skip must not silently run");
  for (const result of ["failure", "cancelled"]) {
    assert.notEqual(runSummary({ ...armSkipped, FUZZ: result }).status, 0, `planned skip with ${result}`);
  }
});

test("workflow really runs docs and regressions and preserves full-run dependencies", () => {
  // #972/#992: 分片变化不能豁免 file-size 门禁。
  const fileSizeShard = GATE_SHARDS
    .map((name) => jobs[name])
    .find((job) => job && job.steps.some((s) => s.name === "File size ratchet guard"));
  assert.ok(fileSizeShard, "File size ratchet guard 必须落在某个 gate 分片");
  const fileSizeStep = fileSizeShard.steps.find((s) => s.name === "File size ratchet guard");
  assert.equal(fileSizeStep.run, "pnpm ci:unit:file-size");
  assert.equal(fileSizeStep.if, undefined);
  assert.equal(fileSizeStep["continue-on-error"], undefined);
  const docs = jobs["docs-freshness"];
  assert.equal(docs.if, undefined);
  assert.equal(docs.steps.find((s) => s.uses === "actions/checkout@v4").with["fetch-depth"], 0);
  for (const command of ["pnpm install --frozen-lockfile", "pnpm ci:unit:docs-freshness", "pnpm ci:unit:ci-routing"]) {
    assert.ok(docs.steps.some((s) => s.run === command && !s.if && !s["continue-on-error"]), command);
  }
  assert.equal(jobs["ci-summary"].if, "always() && needs.changes.outputs.mode != 'draft-fast'");
  assert.ok(jobs["draft-fast"], "the Draft fast tier must exist");
  assert.ok(jobs["ci-preview"], "Draft runs need a non-required preview check");
  assert.equal(jobs["ci-preview"].if, "always() && needs.changes.outputs.mode == 'draft-fast'");
  assert.equal(jobs["draft-fast"].if, "always() && !cancelled() && needs.changes.outputs.mode == 'draft-fast'");
  // Draft fast checks reuse the frozen install and never start heavy services.
  for (const command of ["pnpm install --frozen-lockfile", "pnpm -r typecheck", "pnpm -r build"]) {
    assert.ok(jobs["draft-fast"].steps.some((s) => s.run === command), command);
  }
  // Suites import workspace packages via their built dist; without build the fast
  // path fails with ERR_MODULE_NOT_FOUND (observed on the #836 sample PR).
  assert.ok(jobs["draft-fast"].steps.findIndex((s) => s.run === "pnpm -r build")
    < jobs["draft-fast"].steps.findIndex((s) => s.name === "Mapped no-service unit suites"),
    "build must run before the mapped suites");
  assert.equal(jobs["draft-fast"].services, undefined, "Draft fast tier must not start PostgreSQL");
  assert.deepEqual(workflow.on.pull_request.types, ["opened", "reopened", "synchronize", "ready_for_review", "converted_to_draft"]);
  assert.ok(jobs.changes.steps.some((s) => s.id === "plan" && s.run.includes("ci-run-plan.mjs")));
  for (const output of ["mode", "plan_status", "required_suites", "fast_suites", "reasons"]) {
    assert.ok(jobs.changes.outputs[output], `changes job must expose ${output}`);
  }
  assert.deepEqual(new Set(jobs["ci-summary"].needs), new Set(["changes", "docs-freshness", ...heavy]));
  for (const name of heavy) {
    assert.ok([jobs[name].needs].flat().includes("changes"));
    assert.ok(jobs[name].if.startsWith("always() && !cancelled() && needs.changes.outputs.mode == 'ready-full'"));
  }
  assert.ok(jobs["chrome-fuzz-arm64"].if.includes("needs.chrome-fuzz-arm64-build.result == 'success'"));
});

test("#972/#992 gate 的五个有界分片：if 一致且 contract/runtime 无服务", () => {
  const shards = GATE_SHARDS;
  for (const name of shards) {
    assert.ok(jobs[name], `分片 ${name} 必须存在`);
    assert.ok(
      jobs[name].if.startsWith("always() && !cancelled() && needs.changes.outputs.mode == 'ready-full'"),
      `${name} 的 if 必须以 ready-full 门禁开头`,
    );
  }
  assert.equal(jobs["gate-contract"].services, undefined, "gate-contract 不声明 services.postgres");
  assert.equal(jobs["gate-runtime"].services, undefined, "gate-runtime 不声明 services.postgres");
});

const controlPlane = parse(readFileSync(new URL(".github/workflows/control-plane-image-versions.yml", root), "utf8"));

test("发布矩阵只为 Scheduler 和 Web 关闭重复的 GHA 缓存", () => {
  const images = parse(readFileSync(new URL(".github/workflows/release.yml", root), "utf8")).jobs.images;
  const matrix = images.strategy.matrix.include;
  assert.deepEqual(matrix.filter(row => row.registry_cache_only).map(row => row.name).sort(), ["scheduler", "web"]);
  const build = images.steps.find(step => step.id === "build").with;
  for (const direction of ["cache-from", "cache-to"]) {
    const mode = direction === "cache-to" ? ",mode=max" : "";
    assert.deepEqual(build[direction].trim().split("\n"), [
      "type=registry,ref=${{ env.REGISTRY }}/${{ steps.release.outputs.owner }}/deepsonar-${{ matrix.name }}:buildcache" + mode,
      "${{ !matrix.registry_cache_only && format('type=gha" + mode + ",scope={0}', matrix.name) || '' }}",
    ]);
  }
});

test("控制面镜像仅取消同一 PR 的旧运行，手动运行各自独立", () => {
  assert.equal(controlPlane.concurrency.group, "control-plane-image-versions-${{ github.event.pull_request.number || github.run_id }}");
  assert.equal(controlPlane.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});

test("控制面镜像只在双架构矩阵构建 Scheduler，amd64 复用构建日志取证", () => {
  const matrix = controlPlane.jobs["scheduler-vulnology-serve-smoke"];
  const builds = Object.values(controlPlane.jobs).flatMap(job => job.steps)
    .filter(step => step.run?.includes("deploy/Dockerfile.scheduler"));
  assert.equal(builds.length, 1);
  assert.ok(matrix.steps.includes(builds[0]));
  assert.match(builds[0].run, /tee scheduler-build\.log/);
  const versions = matrix.steps.find(step => step.name === "Scheduler candidate image versions");
  assert.match(versions.if, /matrix\.arch == 'amd64'/);

  const dir = mkdtempSync(join(tmpdir(), "scheduler-versions-"));
  try {
    const summary = join(dir, "summary");
    const evidence = { node: "v24", undici_bundled: "1", undici_workspace: "2", undici_opensandbox: "3" };
    for (const missing of [null, ...Object.keys(evidence)]) {
      const row = { ...evidence };
      if (missing) delete row[missing];
      writeFileSync(join(dir, "scheduler-build.log"), `#12 0.1 ${JSON.stringify(row)}\n`);
      const result = spawnSync("bash", ["-e", "-c", versions.run], {
        cwd: dir, env: { ...process.env, GITHUB_STEP_SUMMARY: summary }, encoding: "utf8",
      });
      if (missing) assert.notEqual(result.status, 0, `缺少 ${missing} 必须拒绝`);
      else {
        assert.equal(result.status, 0, result.stderr);
        assert.ok(readFileSync(summary, "utf8").includes(JSON.stringify(row)));
      }
    }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test("ARM64 guard normalizes scalar/array needs and retains all original safeguards", () => {
  assert.equal(hasChromeArm64Gate(source), true);
  for (const needs of ["chrome-fuzz-arm64-build", ["changes", "chrome-fuzz-arm64-build"]]) {
    const copy = structuredClone(workflow); copy.jobs["chrome-fuzz-arm64"].needs = needs;
    assert.equal(hasChromeArm64Gate(stringify(copy)), true);
  }
  for (const needs of [undefined, "changes", ["changes"], []]) {
    const copy = structuredClone(workflow); copy.jobs["chrome-fuzz-arm64"].needs = needs;
    assert.equal(hasChromeArm64Gate(stringify(copy)), false);
  }
  for (const marker of ["chrome-fuzz-arm64-build:", "chrome-fuzz-arm64:", "runs-on: ubuntu-24.04-arm",
    "steps.image.outputs.digest", "docker/setup-qemu-action@v3", "platforms: linux/arm64",
    'docker pull --platform linux/arm64 "$image_ref"', "test-chrome-runtime.mjs",
    "agent-harness/chrome-fuzz-runtime.json linux/arm64"]) {
    assert.equal(hasChromeArm64Gate(source.replaceAll(marker, marker.endsWith(":") ? "removed-marker:" : marker.includes(": ") ? `${marker.split(": ")[0]}: removed-marker` : "removed-marker")), false, marker);
  }
});

test("docs-only runs the real freshness gate: good links pass, broken links fail summary", () => {
  const fixture = new URL(`docs/ci-routing-fixture-${process.pid}.md`, root);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // Child must start its own test runner, not inherit this worker.
  const runDocs = () => spawnSync("pnpm", ["ci:unit:docs-freshness"], { cwd: root, env, encoding: "utf8" });
  const docsResults = { DOCS_ONLY: "true", FUZZ_ARM_REQUIRED: "skipped", ...Object.fromEntries(resultVars.map((name) => [name, "skipped"])) };
  try {
    writeFileSync(fixture, "[README](../README.md)\n[Wrapped README](<../README.md>)\n");
    const good = runDocs();
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.equal(runSummary(docsResults).status, 0);
    for (const target of ["./ci-routing-missing-target.md", "<./ci-routing-missing-target.md>"]) {
      writeFileSync(fixture, `[Broken](${target})\n`);
      const bad = runDocs();
      assert.notEqual(bad.status, 0, "broken link must fail real docs gate");
      assert.match(bad.stdout + bad.stderr, /ci-routing-missing-target/);
      assert.notEqual(runSummary({ ...docsResults, DOCS: "failure" }).status, 0);
    }
  } finally { rmSync(fixture, { force: true }); }
});
