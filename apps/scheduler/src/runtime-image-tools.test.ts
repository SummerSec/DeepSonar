import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  enrichRegistryVersionsWithBundledTools,
  formatRuntimeImageToolNames,
  normalizeRuntimeImageTools,
  parseRegistryVersionTools,
  summarizeRuntimeImageTools,
} from "./runtime-image-tools.js";
import { parseRuntimeImageRegistry } from "./runtime-image-registry-contract.js";
import { toHubRuntimeImageCatalogEntry, toHubStartupImage } from "./hub-runtime-image-capability.js";

test("normalizeRuntimeImageTools 统一对象与字符串清单并剔除内部 dsh 子包噪音", () => {
  const normalized = normalizeRuntimeImageTools([
    { name: "git", version: "1:2.39.5", capabilities: ["source-control", "source-control"] },
    { name: "@deepseek-ai/dsh-tool-bash", version: "0.2.2-rc.1" },
    { name: "@deepseek-ai/dsh", version: "0.2.2-rc.1", capabilities: ["agent-runtime"] },
    { name: "python", default: "3.14.6", versions: ["3.10.20", "3.14.6"], capabilities: ["python-runtime"] },
    "chromium@151.0.7922.71",
    "playwright-core@1.66.1",
    "jadx",
    "git@ignored-dup",
    { name: "jadx", version: "1.5.1", capabilities: ["apk-decompile"] },
  ]);

  assert.equal(normalized.some((item) => item.name.startsWith("@deepseek-ai/dsh-")), false);
  assert.deepEqual(
    normalized.find((item) => item.name === "git"),
    { name: "git", version: "1:2.39.5", capabilities: ["source-control"] },
  );
  assert.deepEqual(
    normalized.find((item) => item.name === "python"),
    { name: "python", version: "3.14.6", capabilities: ["python-runtime"] },
  );
  assert.deepEqual(
    normalized.find((item) => item.name === "chromium"),
    { name: "chromium", version: "151.0.7922.71" },
  );
  assert.deepEqual(
    normalized.find((item) => item.name === "jadx"),
    { name: "jadx", version: "1.5.1", capabilities: ["apk-decompile"] },
  );
  assert.ok(normalized.some((item) => item.name === "@deepseek-ai/dsh"));
});

test("parseRegistryVersionTools 对合法工具数组通过并对非法结构 fail closed", () => {
  const fail = (message: string): never => {
    throw new Error(message);
  };
  assert.equal(parseRegistryVersionTools(undefined, "deepsonar-base", "0.9.0", fail), undefined);

  const parsed = parseRegistryVersionTools(
    [{ name: "ripgrep", version: "13.0.0", capabilities: ["search"] }],
    "deepsonar-base",
    "0.9.0",
    fail,
  );
  assert.deepEqual(parsed, [{ name: "ripgrep", version: "13.0.0", capabilities: ["search"] }]);

  assert.throws(() => parseRegistryVersionTools([], "deepsonar-base", "0.9.0", fail), /non-empty array/);
  assert.throws(
    () => parseRegistryVersionTools([{ name: "git", version: "2.39", unknown: true }], "deepsonar-base", "0.9.0", fail),
    /unknown fields/,
  );
  assert.throws(
    () => parseRegistryVersionTools([{ name: "git", version: "2.39" }, { name: "GIT", version: "2.40" }], "deepsonar-base", "0.9.0", fail),
    /duplicate name/,
  );
  assert.throws(
    () => parseRegistryVersionTools([{ name: " git ", version: "2.39" }], "deepsonar-base", "0.9.0", fail),
    /\.name is invalid/,
  );
});

test("deploy/runtime-image-registry.json 全部 12 个官方镜像通过解析契约，已发布版本均声明有效非空 tools", () => {
  const raw = JSON.parse(
    readFileSync(new URL("../../../deploy/runtime-image-registry.json", import.meta.url), "utf8"),
  ) as unknown;
  const parsed = parseRuntimeImageRegistry(raw);
  assert.equal(parsed.images.length, 12);
  for (const image of parsed.images) {
    if (image.versions.length === 0) {
      assert.equal(image.image_key, "deepsonar-chrome-asan", `${image.image_key} must have at least one version`);
      continue;
    }
    for (const version of image.versions) {
      assert.ok(Array.isArray(version.tools) && version.tools.length > 0, `${image.image_key}@${version.version} must declare non-empty tools`);
      const names = formatRuntimeImageToolNames(version.tools);
      assert.ok(names.length > 0, `${image.image_key} must format non-empty tool names`);
    }
  }
  const chromeTest = parsed.images.find((item) => item.image_key === "deepsonar-chrome-test")!;
  assert.ok(chromeTest.versions[0]!.tools!.some((tool) => tool.name === "chromium"));
  const reverse = parsed.images.find((item) => item.image_key === "deepsonar-reverse")!;
  assert.ok(reverse.versions[0]!.tools!.some((tool) => tool.name === "rea"));
  const mobile = parsed.images.find((item) => item.image_key === "deepsonar-mobile")!;
  assert.ok(mobile.versions[0]!.tools!.some((tool) => tool.name === "jadx"));
});

test("deepsonar-kali-minimal 的 dpkg apt 工具在发布清单中均声明真实版本号而非占位值", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../../../agent-harness/kali-minimal-runtime.json", import.meta.url), "utf8"),
  ) as { apt?: Record<string, { version?: string }> };
  const dpkgAptNames = Object.entries(contract.apt ?? {})
    .filter(([, meta]) => meta.version === "dpkg")
    .map(([name]) => name);
  assert.ok(dpkgAptNames.length > 0, "kali-minimal-runtime.json must declare dpkg apt packages");

  const raw = JSON.parse(
    readFileSync(new URL("../../../deploy/runtime-image-registry.json", import.meta.url), "utf8"),
  ) as unknown;
  const parsed = parseRuntimeImageRegistry(raw);
  const kaliMinimal = parsed.images.find((item) => item.image_key === "deepsonar-kali-minimal");
  assert.ok(kaliMinimal, "deepsonar-kali-minimal must exist in runtime-image-registry.json");
  assert.ok(kaliMinimal.versions.length >= 1, "deepsonar-kali-minimal must have at least one version");

  for (const version of kaliMinimal.versions) {
    const toolsByName = new Map((version.tools ?? []).map((tool) => [tool.name, tool]));
    for (const pkgName of dpkgAptNames) {
      const tool = toolsByName.get(pkgName);
      assert.ok(tool, `deepsonar-kali-minimal@${version.version} missing dpkg apt tool: ${pkgName}`);
      assert.ok(
        tool.version.trim().length > 0 && tool.version !== "bundled" && tool.version !== "dpkg",
        `deepsonar-kali-minimal@${version.version} tool ${pkgName} must declare a real dpkg version, got: ${tool.version}`,
      );
    }
  }
});

test("enrichRegistryVersionsWithBundledTools 为缺少 tools 的远端同 digest/sha256 版本补齐随包工具清单", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const remote: Array<{
    image_key: string;
    versions: Array<{ digest?: string; tools_manifest_sha256?: string; tools?: Array<{ name: string; version: string }> }>;
  }> = [{
    image_key: "deepsonar-chrome-test",
    versions: [{ digest, tools_manifest_sha256: "b".repeat(64) }],
  }];
  const bundled = [{
    image_key: "deepsonar-chrome-test",
    versions: [{ digest, tools_manifest_sha256: "b".repeat(64), tools: [{ name: "chromium", version: "151.0" }] }],
  }];
  const enriched = enrichRegistryVersionsWithBundledTools(remote, bundled);
  assert.deepEqual(enriched[0]!.versions[0]!.tools, [{ name: "chromium", version: "151.0" }]);
});

test("toHubRuntimeImageCatalogEntry 暴露来自 tools_json 的非空 tools 列表与工具名规范化", () => {
  const entry = toHubRuntimeImageCatalogEntry({
    image_key: "deepsonar-chrome-test",
    name: "DeepSonar Chrome Test",
    description: "browser runtime",
    official: true,
    project_opt_in: true,
    source_kind: "official",
    tools_json: [
      { name: "chromium", version: "151.0.7922.71" },
      { name: "playwright-core", version: "1.66.1" },
      { name: "ripgrep", version: "13.0.0" },
    ],
  });
  assert.ok(entry);
  assert.deepEqual(entry.tools, ["chromium", "playwright-core", "rg"]);
  assert.equal(summarizeRuntimeImageTools([{ name: "netcat-openbsd", version: "1.0" }, { name: "golang-go", version: "1.24" }]), "nc, go");
});

test("Hub 启动目录保留镜像状态，清单工具名与动态摘要只在显式查询时返回", () => {
  const entry = toHubRuntimeImageCatalogEntry({
    image_key: "deepsonar-base",
    name: "基础镜像",
    tools_json: [{ name: "catalog-marker", version: "1.0" }],
  });
  assert.ok(entry);
  const catalog = { ...entry, tool_summary: "catalog-marker" };
  const startup = toHubStartupImage(catalog);
  assert.ok(!("tools" in startup));
  assert.equal(startup.tool_summary, entry.tool_summary);
  assert.equal(startup.readiness, entry.readiness);
  assert.equal(catalog.tool_summary, "catalog-marker");
  assert.deepEqual(catalog.tools, ["catalog-marker"]);
});
