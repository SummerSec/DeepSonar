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

test("#1691 deploy.sh 无 node 纯 IPv4 Linux shell 回退路径生成并核验 config.runtime-ipv4.toml", { timeout: 90_000 }, () => {
  const copy = makeCopy();
  try {
    const procNet = join(copy.root, "proc-net");
    mkdirSync(join(procNet, "ipv4"), { recursive: true });
    // 构造不含 /ipv6 的伪 /proc/sys/net，并构造只响应 context / inspect / ps / exec 的假 docker。
    const targetConfig = join(copy.dir, "opensandbox", "config.runtime-ipv4.toml");
    writeFileSync(join(copy.bin, "docker"), `#!/bin/sh
if [ "$1" = "context" ] && [ "$2" = "show" ]; then
  echo "default"
  exit 0
fi
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  if [ "\${FAKE_MOUNTED:-0}" = "1" ]; then
    printf '/etc/opensandbox/config.toml=%s\\n' "${targetConfig}"
    exit 0
  fi
  echo "Error: No such object: deepsonar-opensandbox" >&2
  exit 1
fi
if [ "$1" = "ps" ]; then
  exit 0
fi
if [ "$1" = "exec" ]; then
  cat "${targetConfig}"
  exit 0
fi
exit 0
`, { mode: 0o755 });

    // 从 deploy.sh 提取纯 shell 辅助函数，在隔离无 node 场景下直接执行 prepare + verify。
    const deploySh = readFileSync(join(copy.dir, "deploy.sh"), "utf8");
    const startIdx = deploySh.indexOf("ds_docker_endpoint_is_local()");
    const endIdx = deploySh.indexOf("prepare_opensandbox_runtime_config()");
    assert.ok(startIdx > 0 && endIdx > startIdx, "deploy.sh must define shell IPv4 fallback functions");
    const snippet = deploySh.slice(startIdx, endIdx);
    const runner = `
set -eu
SCRIPT_DIR=${JSON.stringify(copy.dir)}
OS_RANGE_CONTAINER="deepsonar-opensandbox"
OS_RANGE_PROJECT="deepsonar"
OS_RANGE_PATH=""
${snippet}
prepare_opensandbox_ipv4_config_shell
test "$OPENSANDBOX_CONFIG_FILE" = ${JSON.stringify(targetConfig)}
FAKE_MOUNTED=1 verify_opensandbox_ipv4_config_shell
`;
    const result = spawnSync("/bin/bash", ["-c", runner], {
      encoding: "utf8",
      env: {
        PATH: `${copy.bin}:/usr/bin:/bin`,
        DEEPSONAR_PROC_NET_ROOT: procNet,
      },
      timeout: 30_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /disable_ipv6=false \(IPv4-only host\)/);
    const written = readFileSync(targetConfig, "utf8");
    assert.match(written, /\[egress\][\s\S]*disable_ipv6 = false/);
    // 双栈（存在 ipv6/conf/{all,default,lo}/disable_ipv6）必须跳过且不生成运行配置。
    for (const key of ["all", "default", "lo"]) {
      mkdirSync(join(procNet, "ipv6", "conf", key), { recursive: true });
      writeFileSync(join(procNet, "ipv6", "conf", key, "disable_ipv6"), "0\n");
    }
    rmSync(targetConfig, { force: true });
    const dualRes = spawnSync("/bin/bash", ["-c", `
set -eu
SCRIPT_DIR=${JSON.stringify(copy.dir)}
OS_RANGE_CONTAINER="deepsonar-opensandbox"
OS_RANGE_PROJECT="deepsonar"
OS_RANGE_PATH=""
${snippet}
prepare_opensandbox_ipv4_config_shell
test -z "\${OPENSANDBOX_CONFIG_FILE:-}"
`], {
      encoding: "utf8",
      env: {
        PATH: `${copy.bin}:/usr/bin:/bin`,
        DEEPSONAR_PROC_NET_ROOT: procNet,
      },
      timeout: 30_000,
    });
    assert.equal(dualRes.status, 0, `${dualRes.stdout}\n${dualRes.stderr}`);
    assert.equal(existsSync(targetConfig), false, "双栈宿主不得生成 config.runtime-ipv4.toml");
  } finally {
    copy.cleanup();
  }
});