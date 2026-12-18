// #1474 评审：status / logs / check 只读运行中的 compose 项目，不能改写磁盘上的
// OpenSandbox 运行配置。这里用真实 deploy.sh 入口 + 假 docker 验证文件字节不变。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const deployDir = dirname(fileURLToPath(import.meta.url));
const SENTINEL = "port_range_min = 41234\nport_range_max = 43210\n";

const FAKE_DOCKER = `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
exit 0
`;

function makeCopy() {
  const root = mkdtempSync(join(tmpdir(), "ds-runtime-config-"));
  const dir = join(root, "deploy");
  const bin = join(root, "bin");
  cpSync(join(deployDir, ".."), dir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(dir, ".env"), readFileSync(join(dir, ".env.example"), "utf8"));
  const runtimeConfig = join(dir, "opensandbox", "config.runtime.toml");
  writeFileSync(runtimeConfig, SENTINEL, "utf8");
  return {
    root, dir, bin, log: join(root, "docker.log"), runtimeConfig,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function runAction(copy, action) {
  const env = { ...process.env, PATH: `${copy.bin}:${process.env.PATH ?? ""}`, DOCKER_LOG: copy.log, SANDBOX_PROVIDER: "opensandbox" };
  delete env.OPENSANDBOX_CONFIG_FILE;
  return spawnSync("/bin/bash", [join(copy.dir, "deploy.sh"), action, "real"], {
    encoding: "utf8", env, cwd: copy.dir, timeout: 60_000,
  });
}

for (const action of ["status", "logs", "check"]) {
  test(`deploy.sh ${action} real 不改写 OpenSandbox 运行配置`, { timeout: 90_000 }, () => {
    const copy = makeCopy();
    try {
      const result = runAction(copy, action);
      // 只关心「有没有动文件」：动作本身可能因假 docker 或缺少运行中的项目而非零退出。
      assert.equal(existsSync(copy.runtimeConfig), true, `${action} 不得删除运行配置：${result.stdout}${result.stderr}`);
      assert.equal(readFileSync(copy.runtimeConfig, "utf8"), SENTINEL, `${action} 不得改写运行配置内容：${result.stdout}${result.stderr}`);
    } finally {
      copy.cleanup();
    }
  });
}