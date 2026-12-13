import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const piPackage = "@earendil-works/pi-coding-agent";
const lifecycle = ["preinstall", "install", "postinstall"];
const fail = (code, detail) => { throw new Error(`${code}: ${detail}`); };
const equal = (actual, expected, code, detail) => {
  if (!isDeepStrictEqual(actual, expected)) fail(code, detail);
};
async function json(path, code) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch { fail(code, path); }
}
async function digest(path, code) {
  try {
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    return hash.digest("hex");
  } catch { fail(code, path); }
}

// Only JSON, filesystem metadata and streamed bytes are inspected; no package code is loaded.
export async function verifyBaseCliInstall({ globalRoot, lock, binRoot, targetarch, frozen, runtime }) {
  const arch = targetarch === "amd64" ? "x64" : targetarch === "arm64" ? "arm64" : undefined;
  if (!arch || runtime.platform !== "linux" || runtime.arch !== arch || !runtime.glibc) {
    fail("BASE_CLI_PLATFORM_MISMATCH", `${targetarch}/${runtime.platform}/${runtime.arch}`);
  }
  const packages = lock.packages;
  const hooks = frozen.hooks;
  equal(Object.keys(packages).filter(path => packages[path].hasInstallScript).sort(),
    Object.keys(hooks).map(name => `node_modules/${name}`).sort(), "BASE_CLI_HOOK_MISMATCH", "lock hook inventory");
  for (const [name, hook] of Object.entries(hooks)) {
    equal(packages[`node_modules/${name}`]?.version, hook.version, "BASE_CLI_VERSION_MISMATCH", name);
  }
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue;
    if (entry.optional && [["os", "linux"], ["cpu", arch], ["libc", "glibc"]]
      .some(([key, value]) => entry[key] && !entry[key].includes(value))) continue;
    const name = path.split("node_modules/").at(-1);
    const directory = join(globalRoot, path.slice("node_modules/".length));
    const manifest = await json(join(directory, "package.json"), "BASE_CLI_MANIFEST_INVALID");
    equal(manifest.name, name, "BASE_CLI_NAME_MISMATCH", path);
    equal(manifest.version, entry.version, "BASE_CLI_VERSION_MISMATCH", path);
    const scripts = Object.fromEntries(lifecycle.filter(key => Object.hasOwn(manifest.scripts ?? {}, key))
      .map(key => [key, manifest.scripts[key]]));
    const hook = hooks[name];
    equal(scripts, hook?.scripts ?? {}, "BASE_CLI_HOOK_MISMATCH", path);
    for (const [file, hash] of Object.entries(hook?.files ?? {})) {
      equal(await digest(join(directory, file), "BASE_CLI_SCRIPT_MISSING"), hash, "BASE_CLI_SCRIPT_HASH_MISMATCH", `${name}/${file}`);
    }
  }
  const piLock = packages[`node_modules/${piPackage}`];
  const piBin = typeof piLock?.bin === "string" ? piLock.bin : piLock?.bin?.pi;
  if (typeof piBin !== "string" || !piBin) fail("BASE_CLI_ENTRY_INVALID", "pi bin");
  const expectedPath = join(await realpath(globalRoot), piPackage, piBin);
  for (const link of [join(globalRoot, ".bin/pi"), join(binRoot, "pi")]) {
    let actual;
    try { actual = await realpath(link); } catch { fail("BASE_CLI_LINK_INVALID", link); }
    equal(actual, expectedPath, "BASE_CLI_LINK_INVALID", link);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 6) fail("BASE_CLI_ARGUMENTS_INVALID", "GLOBAL_ROOT LOCK_PATH BIN_ROOT TARGETARCH");
    const [, , globalRoot, lockPath, binRoot, targetarch] = process.argv;
    await verifyBaseCliInstall({ globalRoot, binRoot, targetarch,
      lock: await json(lockPath, "BASE_CLI_LOCK_INVALID"),
      frozen: await json(new URL("./base-cli-lifecycle.json", import.meta.url), "BASE_CLI_FROZEN_INVALID"),
      runtime: { platform: process.platform, arch: process.arch, glibc: process.report.getReport().header.glibcVersionRuntime },
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
