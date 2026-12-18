// #1691：验证 deepsonar-egress 的 ip6tables / nft 包装脚本在纯 IPv4 与双栈内核下的行为边界。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ip6tablesWrapper = join(here, "ip6tables-wrapper.sh");
const nftWrapper = join(here, "nft-wrapper.sh");
const dockerfilePath = join(here, "..", "..", "Dockerfile.opensandbox-egress");

function withFakeEnv(body) {
  const root = mkdtempSync(join(tmpdir(), "ds-egress-ipv4-"));
  const procNet = join(root, "proc-net");
  const binDir = join(root, "bin");
  const logFile = join(root, "calls.log");
  const stdinFile = join(root, "stdin.txt");
  mkdirSync(join(procNet, "ipv4"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const fakeReal = join(binDir, "fake-real");
  writeFileSync(fakeReal, `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
if [ "$1" = "-f" ] && [ "$2" = "-" ]; then
  cat > ${JSON.stringify(stdinFile)}
fi
exit "\${FAKE_EXIT_CODE:-0}"
`, { mode: 0o755 });

  try {
    return body({ root, procNet, fakeReal, logFile, stdinFile });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("#1691 ip6tables 包装器在纯 IPv4 内核跳过规则安装，版本探针与双栈/异常 /proc 透传真程序", () => {
  withFakeEnv(({ procNet, fakeReal, logFile }) => {
    const baseEnv = {
      ...process.env,
      DEEPSONAR_EGRESS_REAL_IP6TABLES: fakeReal,
      DEEPSONAR_EGRESS_PROC_NET: procNet,
    };

    // 纯 IPv4（有 ipv4 无 ipv6）：规则安装直接 0 退出且不输出 stdout，不调用真 ip6tables。
    const skip = spawnSync("/bin/sh", [
      ip6tablesWrapper, "-t", "nat", "-A", "OUTPUT", "-p", "udp", "--dport", "53", "-j", "REDIRECT", "--to-port", "15353",
    ], { encoding: "utf8", env: baseEnv });
    assert.equal(skip.status, 0, skip.stderr);
    assert.equal(skip.stdout, "");
    assert.throws(() => readFileSync(logFile, "utf8"), /ENOENT/);

    // --version 始终走真程序（用于 Dockerfile 构建期校验 argv[0]）。
    const version = spawnSync("/bin/sh", [ip6tablesWrapper, "--version"], { encoding: "utf8", env: baseEnv });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(readFileSync(logFile, "utf8").trim(), "--version");

    // 双栈（ipv4 与 ipv6 均存在）：必须透传真程序，不得绕过。
    mkdirSync(join(procNet, "ipv6"), { recursive: true });
    const dual = spawnSync("/bin/sh", [ip6tablesWrapper, "-t", "nat", "-A", "OUTPUT"], {
      encoding: "utf8",
      env: { ...baseEnv, FAKE_EXIT_CODE: "7" },
    });
    assert.equal(dual.status, 7, "双栈宿主必须如实返回真 ip6tables 退出码");
    assert.match(readFileSync(logFile, "utf8"), /-t nat -A OUTPUT/);

    // 缺少 ipv4 目录（/proc 异常）：fail closed，透传真程序。
    rmSync(join(procNet, "ipv4"), { recursive: true, force: true });
    rmSync(join(procNet, "ipv6"), { recursive: true, force: true });
    const brokenProc = spawnSync("/bin/sh", [ip6tablesWrapper, "-t", "nat", "-S", "OUTPUT"], {
      encoding: "utf8",
      env: { ...baseEnv, FAKE_EXIT_CODE: "4" },
    });
    assert.equal(brokenProc.status, 4);
  });
});

test("#1691 nft 包装器在纯 IPv4 内核仅剥离 ip6 opensandbox_{dns,mitm}_redirect 行，双栈与其他表保持原样", () => {
  withFakeEnv(({ procNet, fakeReal, logFile, stdinFile }) => {
    const baseEnv = {
      ...process.env,
      DEEPSONAR_EGRESS_REAL_NFT: fakeReal,
      DEEPSONAR_EGRESS_PROC_NET: procNet,
    };

    const dnsScript = [
      "delete table ip opensandbox_dns_redirect",
      "delete table ip6 opensandbox_dns_redirect",
      "add table ip opensandbox_dns_redirect",
      "add chain ip opensandbox_dns_redirect output { type nat hook output priority -100; policy accept; }",
      "add table ip6 opensandbox_dns_redirect",
      "add chain ip6 opensandbox_dns_redirect output { type nat hook output priority -100; policy accept; }",
      "add rule ip opensandbox_dns_redirect output udp dport 53 redirect to :15353",
      "add rule ip6 opensandbox_dns_redirect output udp dport 53 redirect to :15353",
      "",
    ].join("\n");

    const res = spawnSync("/bin/sh", [nftWrapper, "-f", "-"], {
      encoding: "utf8",
      input: dnsScript,
      env: baseEnv,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(readFileSync(logFile, "utf8").trim().split("\n"), ["-f -"], "只调用一次真 nft");
    const passed = readFileSync(stdinFile, "utf8");
    assert.match(passed, /add table ip opensandbox_dns_redirect/);
    assert.match(passed, /add rule ip opensandbox_dns_redirect output udp dport 53 redirect to :15353/);
    assert.doesNotMatch(passed, /\bip6\b/);

    // 真 nft 返回非零退出码时必须原样透传失败状态。
    const failRes = spawnSync("/bin/sh", [nftWrapper, "-f", "-"], {
      encoding: "utf8",
      input: dnsScript,
      env: { ...baseEnv, FAKE_EXIT_CODE: "9" },
    });
    assert.equal(failRes.status, 9);

    // 透明代理脚本同样只剥离 ip6 opensandbox_mitm_redirect。
    const mitmScript = [
      "delete table ip opensandbox_mitm_redirect",
      "delete table ip6 opensandbox_mitm_redirect",
      "add table ip opensandbox_mitm_redirect",
      "add table ip6 opensandbox_mitm_redirect",
      "add rule ip opensandbox_mitm_redirect output tcp dport { 80, 443 } redirect to :18081",
      "add rule ip6 opensandbox_mitm_redirect output tcp dport { 80, 443 } redirect to :18081",
      "",
    ].join("\n");
    const mitmRes = spawnSync("/bin/sh", [nftWrapper, "-f", "-"], {
      encoding: "utf8",
      input: mitmScript,
      env: baseEnv,
    });
    assert.equal(mitmRes.status, 0, mitmRes.stderr);
    const mitmPassed = readFileSync(stdinFile, "utf8");
    assert.match(mitmPassed, /add table ip opensandbox_mitm_redirect/);
    assert.doesNotMatch(mitmPassed, /\bip6\b/);

    // 单独删除 ip6 表时剥离后为空脚本，直接 0 退出且不调用真 nft。
    rmSync(logFile, { force: true });
    const deleteOnly = spawnSync("/bin/sh", [nftWrapper, "-f", "-"], {
      encoding: "utf8",
      input: "delete table ip6 opensandbox_dns_redirect\n",
      env: baseEnv,
    });
    assert.equal(deleteOnly.status, 0, deleteOnly.stderr);
    assert.throws(() => readFileSync(logFile, "utf8"), /ENOENT/);

    // inet opensandbox 策略表不得被剥离。
    const policyScript = "add table inet opensandbox\nadd set inet opensandbox allow_v6 { type ipv6_addr; }\n";
    const policyRes = spawnSync("/bin/sh", [nftWrapper, "-f", "-"], {
      encoding: "utf8",
      input: policyScript,
      env: baseEnv,
    });
    assert.equal(policyRes.status, 0, policyRes.stderr);
    assert.equal(readFileSync(stdinFile, "utf8"), policyScript);

    // 双栈内核必须原样透传全部 ip + ip6 行。
    mkdirSync(join(procNet, "ipv6"), { recursive: true });
    const dualRes = spawnSync("/bin/sh", [nftWrapper, "-f", "-"], {
      encoding: "utf8",
      input: dnsScript,
      env: baseEnv,
    });
    assert.equal(dualRes.status, 0, dualRes.stderr);
    assert.equal(readFileSync(stdinFile, "utf8"), dnsScript);
  });
});

test("#1691 Dockerfile.opensandbox-egress 保留 ip6tables/nft 基名并在构建期校验版本命令", () => {
  const dockerfile = readFileSync(dockerfilePath, "utf8");
  assert.match(dockerfile, /COPY deploy\/opensandbox\/egress\/ip6tables-wrapper\.sh \/usr\/local\/bin\/deepsonar-egress-ip6tables/);
  assert.match(dockerfile, /COPY deploy\/opensandbox\/egress\/nft-wrapper\.sh \/usr\/local\/bin\/deepsonar-egress-nft/);
  assert.match(dockerfile, /\/usr\/local\/libexec\/deepsonar-egress\/ip6tables/);
  assert.match(dockerfile, /\/usr\/local\/libexec\/deepsonar-egress\/nft/);
  assert.match(dockerfile, /ip6tables --version >\/dev\/null/);
  assert.match(dockerfile, /nft --version >\/dev\/null/);
});
