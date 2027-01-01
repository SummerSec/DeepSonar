import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { z } from "zod";
import {
  CLI_UNAVAILABLE_CODE,
  FrozenCliCapability,
  CliLimits,
  FrozenCliCapabilityPack,
} from "@deepsonar/shared-types";
import { buildCapabilityCatalog, describeCapability, listCapabilities, searchCapabilities } from "../capability-pack/discovery.js";
import {
  BASE_CLI_COMPATIBLE_IMAGES,
  PHASE1_CLI_CAPABILITY_IDS,
  admitCliCapabilities,
  admitCliCapability,
  availableCliCapabilityIdsForImage,
  cliCapabilityPackDigest,
  cliPackFingerprint,
  findCliCapability,
  freezeCliCapability,
  listCliCapabilities,
} from "./index.js";

const EXPECTED_IDS = [
  "text.search.rg",
  "file.discovery.fd",
  "json.query.jq",
  "yaml.query.yq",
  "source.control.git",
  "file.inspect.file",
  "evidence.hash.sha256sum",
  "patch.diff",
  "execution.timeout",
  "archive.extract",
  "binary.rea.cli",
] as const;

test("catalog registers phase-1 CLI capability ids plus binary.rea.cli (offline)", () => {
  const listed = listCliCapabilities();
  assert.equal(listed.length, EXPECTED_IDS.length);
  assert.deepEqual([...PHASE1_CLI_CAPABILITY_IDS].sort(), [...EXPECTED_IDS].sort());
  for (const id of EXPECTED_IDS) {
    const module = findCliCapability(id);
    assert.ok(module, id);
    assert.equal(module.schema, "deepsonar.cli-capability/v1");
    assert.ok(module.binaries.length >= 1);
    assert.equal(module.network, "disabled");
    assert.ok(module.non_inferable_conclusions.length >= 1);
    assert.match(module.summary, /^(Governed |受治理 CLI：)/);
  }
  assert.equal(findCliCapability("text.search.rg")?.tool, "rg");
  assert.equal(findCliCapability("text.search.rg")?.default_available, true);
  assert.equal(findCliCapability("file.discovery.fd")?.default_available, true);
  assert.deepEqual(findCliCapability("file.discovery.fd")?.compatible_images, BASE_CLI_COMPATIBLE_IMAGES);
  assert.equal(findCliCapability("yaml.query.yq")?.default_available, false);
  assert.equal(findCliCapability("patch.diff")?.default_available, false);
  assert.equal(findCliCapability("binary.rea.cli")?.tool, "rea");
  assert.equal(findCliCapability("binary.rea.cli")?.tool_version, "7.2.0");
  assert.deepEqual(findCliCapability("binary.rea.cli")?.compatible_images, ["deepsonar-reverse"]);
  assert.equal(findCliCapability("binary.rea.cli")?.default_available, true);
});

test("手册引用只指向对应命令，且每个兼容镜像均有完整的离线条目", () => {
  const source = "agent-harness/runtime-manuals/catalog.json";
  const entrySchema = z.object({
    image_key: z.string(), id: z.string(), commands: z.array(z.string()),
    agent_visible: z.boolean(), implementation_only: z.boolean(),
  });
  const catalog = z.object({ images: z.array(z.object({ entries: z.array(entrySchema) })) });
  const { images } = catalog.parse(JSON.parse(readFileSync(new URL(`../../../../../${source}`, import.meta.url), "utf8")));
  const manuals = images.flatMap((image) => image.entries).filter((entry) => entry.agent_visible && !entry.implementation_only);
  const fdImages = manuals.filter((entry) => entry.id === "fd").map((entry) => entry.image_key);
  assert.deepEqual(fdImages.sort(), [...BASE_CLI_COMPATIBLE_IMAGES].sort());
  for (const module of listCliCapabilities()) {
    if (!module.default_available) {
      assert.deepEqual(module.manual_paths, [], module.id);
      continue;
    }
    assert.ok(module.manual_paths.length > 0, module.id);
    const ids = module.manual_paths.map((path) => {
      const entry = manuals.find((item) => `${source}#${item.image_key}/${item.id}` === path);
      assert.ok(entry && module.compatible_images.includes(entry.image_key), path);
      assert.ok(entry.commands.some((command) => module.binaries.includes(command)), `${module.id}: ${path}`);
      return entry.id;
    });
    for (const imageKey of module.compatible_images) {
      const commands = manuals.filter((entry) => entry.image_key === imageKey && ids.includes(entry.id))
        .flatMap((entry) => entry.commands);
      for (const binary of module.binaries) assert.ok(commands.includes(binary), `${imageKey}: ${module.id}/${binary}`);
    }
  }
});

test("list_capabilities / search_capabilities / describe_capability expose CLI packs offline", () => {
  const catalog = buildCapabilityCatalog({});
  const listed = listCapabilities(catalog, { scope: "builtin", limit: 100 });
  for (const id of EXPECTED_IDS) {
    assert.ok(listed.capabilities.some((item) => item.id === id), `list missing ${id}`);
  }

  const searched = searchCapabilities(catalog, { query: "text.search", scope: "builtin" });
  assert.ok(searched.capabilities.some((item) => item.id === "text.search.rg"));

  const described = describeCapability(catalog, { id: "text.search.rg" });
  assert.equal(described.repair.length, 0);
  assert.equal(described.capability?.id, "text.search.rg");
  assert.equal(described.cli_capability?.tool, "rg");
  assert.equal(described.cli_capability?.default_available, true);
  assert.ok(cliCapabilityPackDigest("text.search.rg")?.startsWith("sha256:"));
});

test("admission rejects unregistered, install, tool_missing, and incompatible image", () => {
  const unregistered = admitCliCapability({
    capabilityId: "cli.unknown.tool",
    imageKey: "deepsonar-base",
  });
  assert.equal(unregistered.ok, false);
  if (!unregistered.ok) {
    assert.equal(unregistered.code, CLI_UNAVAILABLE_CODE);
    assert.equal(unregistered.reason, "unregistered");
  }

  const install = admitCliCapability({
    capabilityId: "text.search.rg",
    imageKey: "deepsonar-base",
    installRequested: true,
  });
  assert.equal(install.ok, false);
  if (!install.ok) assert.equal(install.reason, "install_forbidden");

  const missing = admitCliCapability({
    capabilityId: "patch.diff",
    imageKey: "deepsonar-base",
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.reason, "tool_missing");
    assert.equal(missing.repair.category, "model_correctable");
  }

  const yq = admitCliCapability({
    capabilityId: "yaml.query.yq",
    imageKey: "deepsonar-base",
  });
  assert.equal(yq.ok, false);
  if (!yq.ok) assert.equal(yq.reason, "tool_missing");

  // Force incompatible by admitting an available id against a nonsense image key.
  const badImage = admitCliCapability({
    capabilityId: "text.search.rg",
    imageKey: "not-a-real-image",
  });
  assert.equal(badImage.ok, false);
  if (!badImage.ok) assert.equal(badImage.reason, "incompatible_image");
});

test("Hub 在 base 和 audit 修正缺失工具提案后可冻结 fd，独立构建的 Kali 不可用", () => {
  for (const imageKey of ["deepsonar-base", "deepsonar-audit"]) {
    for (const id of ["patch.diff", "yaml.query.yq"]) {
      const rejected = admitCliCapabilities({ ids: ["file.discovery.fd", id], imageKey });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.reason, "tool_missing");
      assert.equal(rejected.failed_id, id);
      assert.equal(rejected.repair.category, "model_correctable");
      assert.equal(rejected.repair.next_action, "choose_available_cli_capability_or_continue_without_it");
    }
    const admitted = admitCliCapabilities({ ids: ["file.discovery.fd"], imageKey });
    assert.equal(admitted.ok, true);
    assert.deepEqual(admitted.frozen.map((item) => item.binaries), [["fd"]]);
    assert.equal(admitted.pack.image_key, imageKey);
    assert.equal(admitted.pack.pack_fingerprint, cliPackFingerprint(admitted.frozen));
  }
  const imageKey = "deepsonar-kali-minimal";
  const incompatible = admitCliCapabilities({ ids: ["file.discovery.fd"], imageKey });
  assert.equal(incompatible.ok, false);
  assert.equal(incompatible.reason, "incompatible_image");
  assert.deepEqual(availableCliCapabilityIdsForImage(imageKey),
    availableCliCapabilityIdsForImage("deepsonar-base").filter((id) => id !== "file.discovery.fd"));
});

test("admission freezes id/version/image/config fingerprint; pack fingerprint is stable", () => {
  const admitted = admitCliCapability({
    capabilityId: "json.query.jq",
    imageKey: "deepsonar-audit",
  });
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;

  const frozen = FrozenCliCapability.parse(admitted.frozen);
  assert.equal(frozen.id, "json.query.jq");
  assert.equal(frozen.tool, "jq");
  assert.equal(frozen.image_key, "deepsonar-audit");
  assert.match(frozen.config_fingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(frozen.network, "disabled");

  const module = findCliCapability("json.query.jq")!;
  const again = freezeCliCapability({ module, imageKey: "deepsonar-audit" });
  assert.equal(again.config_fingerprint, frozen.config_fingerprint);

  const set = admitCliCapabilities({
    ids: ["text.search.rg", "json.query.jq", "source.control.git"],
    imageKey: "deepsonar-base",
  });
  assert.equal(set.ok, true);
  if (!set.ok) return;
  const pack = FrozenCliCapabilityPack.parse(set.pack);
  assert.equal(pack.capabilities.length, 3);
  assert.match(pack.pack_fingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(cliPackFingerprint(set.frozen), pack.pack_fingerprint);
  assert.equal(cliPackFingerprint([...set.frozen].reverse()), pack.pack_fingerprint);
});

test("Hub-facing available ids for base/audit include shipped CLI capabilities only", () => {
  const base = availableCliCapabilityIdsForImage("deepsonar-base");
  assert.ok(base.includes("text.search.rg"));
  assert.ok(base.includes("json.query.jq"));
  assert.ok(base.includes("source.control.git"));
  assert.ok(base.includes("archive.extract"));
  assert.ok(base.includes("file.discovery.fd"));
  assert.ok(!base.includes("yaml.query.yq"));
  assert.ok(!base.includes("patch.diff"));
  assert.deepEqual(
    availableCliCapabilityIdsForImage("deepsonar-audit").sort(),
    base.sort(),
  );
});


test("CLI catalogs use unlimited call quotas", () => {
  for (const module of listCliCapabilities()) assert.equal(module.limits.max_calls_per_job, 0);
  const safety = { timeout_ms: 30_000, max_output_bytes: 262_144 };
  assert.equal(CliLimits.parse(safety).max_calls_per_job, 0);
  assert.equal(CliLimits.parse({ ...safety, max_calls_per_job: 32 }).max_calls_per_job, 32);
  for (const value of [-1, 1.5, null, "32", 10_001]) {
    assert.equal(CliLimits.safeParse({ ...safety, max_calls_per_job: value }).success, false);
  }
});
