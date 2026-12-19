import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const deploy = new URL("../../", import.meta.url);
const read = path => readFileSync(new URL(path, deploy), "utf8");

test("#1691 Server and sidecar use the same probe inside the target engine", () => {
  for (const file of ["opensandbox", "opensandbox.prod", "worker"]) {
    const compose = read("docker-compose." + file + ".yml");
    assert.ok(compose.includes("OPENSANDBOX_CHECK_IMAGE: ${OPENSANDBOX_SERVER_IMAGE:-}"));
    assert.ok(compose.includes('entrypoint: ["/app/.venv/bin/python3", "-I", "/etc/opensandbox/ipv6_support.py"]'));
    assert.ok(compose.includes("./opensandbox/ipv6_support.py:/etc/opensandbox/ipv6_support.py:ro"));
    assert.doesNotMatch(compose, /config\.runtime-ipv4/);
  }
  const dockerfile = read("Dockerfile.opensandbox-egress");
  assert.ok(dockerfile.includes("COPY deploy/opensandbox/ipv6_support.py deploy/opensandbox/egress/redirect.py"));
  assert.doesNotMatch(dockerfile, /(?:ip6tables|nft) --version/);
  assert.ok(dockerfile.includes('test -x "$root/$tool"'));
  assert.ok(read("opensandbox/config.toml").includes("disable_ipv6 = true"));
});

test("#1691 exercise both kernel decisions, config integrity and redirect policy", () => {
  const script = fileURLToPath(new URL("opensandbox/ipv6_support.test.py", deploy));
  const run = spawnSync(process.platform === "win32" ? "python" : "python3", ["-B", script], { encoding: "utf8" });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
});
