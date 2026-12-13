import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { verifyBaseCliInstall } from "./base-cli-install.mjs";

const frozen = JSON.parse(readFileSync(new URL("./base-cli-lifecycle.json", import.meta.url), "utf8"));
const productionLock = JSON.parse(readFileSync(new URL("./base-cli-runtime/package-lock.json", import.meta.url), "utf8"));
const piPackage = "@earendil-works/pi-coding-agent";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const write = (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); };
const writeJson = (path, value) => write(path, JSON.stringify(value));

function fixture(t, targetarch = "amd64") {
  const arch = targetarch === "arm64" ? "arm64" : "x64";
  const directory = mkdtempSync(join(tmpdir(), "deepsonar-base-cli-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const globalRoot = join(directory, "global");
  const binRoot = join(directory, "bin");
  const input = structuredClone(frozen);
  const piLockEntry = productionLock.packages[`node_modules/${piPackage}`];
  const piBin = typeof piLockEntry.bin === "string" ? piLockEntry.bin : piLockEntry.bin.pi;
  const packages = {
    "": { name: "fixture", dependencies: { [piPackage]: piLockEntry.version } },
    [`node_modules/${piPackage}`]: { version: piLockEntry.version, bin: piLockEntry.bin },
  };
  for (const [name, hook] of Object.entries(input.hooks)) {
    packages[`node_modules/${name}`] = { version: hook.version, hasInstallScript: true };
    for (const file of Object.keys(hook.files)) {
      const bytes = `throw new Error("must never execute fixture ${name}/${file}");\n`;
      hook.files[file] = hash(bytes);
      write(join(globalRoot, name, file), bytes);
    }
  }
  for (const path of ["node_modules/plain", "node_modules/plain/node_modules/nested"]) packages[path] = { version: "1.0.0" };
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    const name = path.split("node_modules/").at(-1);
    const manifest = { name, version: entry.version };
    if (input.hooks[name]) manifest.scripts = structuredClone(input.hooks[name].scripts);
    writeJson(join(globalRoot, path.slice("node_modules/".length), "package.json"), manifest);
  }
  const piEntry = join(globalRoot, piPackage, piBin);
  write(piEntry, "#!/usr/bin/env node\n");
  mkdirSync(join(globalRoot, ".bin"), { recursive: true });
  mkdirSync(binRoot, { recursive: true });
  symlinkSync(piEntry, join(globalRoot, ".bin/pi"));
  symlinkSync(join(globalRoot, ".bin/pi"), join(binRoot, "pi"));
  const options = { globalRoot, binRoot, targetarch, frozen: input, lock: { lockfileVersion: 3, packages },
    runtime: { platform: "linux", arch, glibc: "2.36" } };
  return { ...options, options,
    verify: () => verifyBaseCliInstall(options),
    manifest(name, change) {
      const path = join(globalRoot, name, "package.json");
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      change(manifest);
      writeJson(path, manifest);
    },
  };
}

const rejects = (f, code) => assert.rejects(f.verify(), error => {
  assert.ok(error.message.startsWith(`${code}: `), error.message);
  return true;
});

test("production lifecycle identities match all install-script entries in the complete lock", () => {
  assert.deepEqual(frozen.hooks, {
    protobufjs: { version: "7.6.6", scripts: { postinstall: "node scripts/postinstall" },
      files: { "scripts/postinstall.js": "5af8463b97ee8e309b4a2111f9479bacdf0c180de0ca0155527679b1fc6d9e6c" } },
  });
  assert.equal(productionLock.lockfileVersion, 3);
  assert.deepEqual(Object.entries(productionLock.packages).filter(([, entry]) => entry.hasInstallScript)
    .map(([path]) => path).sort(), Object.keys(frozen.hooks).map(name => `node_modules/${name}`).sort());
  for (const [name, hook] of Object.entries(frozen.hooks)) {
    assert.equal(productionLock.packages[`node_modules/${name}`].version, hook.version);
  }
  const root = JSON.parse(readFileSync(new URL("./base-cli-runtime/package.json", import.meta.url), "utf8"));
  assert.equal(root.private, true);
  assert.equal(root.scripts, undefined, "registry installs must not run root prepare/publish scripts");
  assert.equal(root.dependencies["@anthropic-ai/claude-code"], undefined);
  assert.equal(root.dependencies[piPackage], productionLock.packages[`node_modules/${piPackage}`].version);
});

for (const targetarch of ["amd64", "arm64"]) {
  test(`offline ${targetarch} metadata succeeds`, async t => {
    const f = fixture(t, targetarch);
    f.manifest("plain", manifest => { manifest.scripts = { prepare: "not run", prepublish: "not run", publish: "not run" }; });
    await f.verify();
  });
}

for (const [label, change] of [
  ["unknown target", f => { f.options.targetarch = "riscv64"; }],
  ["unknown prototype target", f => { f.options.targetarch = "__proto__"; }],
  ["target/runtime arch mismatch", f => { f.runtime.arch = "arm64"; }],
  ["non-linux", f => { f.runtime.platform = "darwin"; }],
  ["musl or missing glibc", f => { delete f.runtime.glibc; }],
]) {
  test(`rejects ${label}`, async t => {
    const f = fixture(t); change(f); await rejects(f, "BASE_CLI_PLATFORM_MISMATCH");
  });
}

for (const [label, change, code] of [
  ["new lock hook", f => { f.lock.packages["node_modules/plain"].hasInstallScript = true; }, "BASE_CLI_HOOK_MISMATCH"],
  ["changed locked hook version", f => { f.lock.packages["node_modules/protobufjs"].version = "0.0.0"; }, "BASE_CLI_VERSION_MISMATCH"],
  ["removed hook command", f => f.manifest("protobufjs", m => { delete m.scripts.postinstall; }), "BASE_CLI_HOOK_MISMATCH"],
  ["extra hook command", f => f.manifest("protobufjs", m => { m.scripts.install = "echo unexpected"; }), "BASE_CLI_HOOK_MISMATCH"],
  ["new installed hook without lock flag", f => f.manifest("plain", m => { m.scripts = { preinstall: "echo unexpected" }; }), "BASE_CLI_HOOK_MISMATCH"],
  ["changed protobuf hook bytes", f => writeFileSync(join(f.globalRoot, "protobufjs/scripts/postinstall.js"), "changed"), "BASE_CLI_SCRIPT_HASH_MISMATCH"],
  ["missing audited script", f => rmSync(join(f.globalRoot, "protobufjs/scripts/postinstall.js")), "BASE_CLI_SCRIPT_MISSING"],
  ["changed nested manifest version", f => f.manifest("plain/node_modules/nested", m => { m.version = "0.0.0"; }), "BASE_CLI_VERSION_MISMATCH"],
]) {
  test(`rejects ${label}`, async t => {
    const f = fixture(t); change(f); await rejects(f, code);
  });
}

for (const which of ["global", "PATH"]) {
  test(`rejects ${which} link to deleted staging`, async t => {
    const f = fixture(t);
    const link = which === "global" ? join(f.globalRoot, ".bin/pi") : join(f.binRoot, "pi");
    rmSync(link);
    symlinkSync(join(f.globalRoot, "deleted-staging/pi"), link);
    await rejects(f, "BASE_CLI_LINK_INVALID");
  });
}
