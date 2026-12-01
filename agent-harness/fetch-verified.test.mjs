import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = join(dirname(fileURLToPath(import.meta.url)), "fetch-verified.sh");
const payload = "fixture-payload";
const sha = createHash("sha256").update(payload).digest("hex");

/** 受控夹具：用假 curl 精确控制失败次数与写出内容。 */
function fixture(failTimes, body = payload) {
  const dir = mkdtempSync(join(tmpdir(), "fetch-"));
  const calls = join(dir, "calls");
  writeFileSync(calls, "0");
  const fakeCurl = join(dir, "curl");
  writeFileSync(fakeCurl, `#!/bin/sh
set -eu
n=$(cat "${calls}")
n=$((n + 1))
echo "$n" > "${calls}"
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    *) shift ;;
  esac
done
if [ "$n" -le ${failTimes} ]; then echo "curl: (22) synthetic failure" >&2; exit 22; fi
printf '%s' '${body}' > "$out"
`);
  chmodSync(fakeCurl, 0o755);
  return { dir, calls, count: () => Number(readFileSync(calls, "utf8")) };
}

test("#1350 首次失败后成功，只重试一次", async () => {
  const f = fixture(1), out = join(f.dir, "out");
  const { stdout } = await run("sh", [script, "https://example.invalid/x", out, sha, "3", "0"],
    { env: { ...process.env, PATH: `${f.dir}:${process.env.PATH}` } });
  assert.equal(f.count(), 2, "第一次失败 + 第二次成功 = 2 次请求");
  assert.match(stdout, /downloaded and verified/u);
  assert.equal(readFileSync(out, "utf8"), payload);
  rmSync(f.dir, { recursive: true, force: true });
});

test("#1350 连续失败时在指定次数停止，不会放大请求", async () => {
  const f = fixture(10), out = join(f.dir, "out");
  await assert.rejects(run("sh", [script, "https://example.invalid/x", out, sha, "3", "0"],
    { env: { ...process.env, PATH: `${f.dir}:${process.env.PATH}` } }));
  assert.equal(f.count(), 3, "恰好尝试 3 次即永久失败");
  rmSync(f.dir, { recursive: true, force: true });
});

test("#1350 校验和不符时拒绝", async () => {
  const f = fixture(0, "tampered"), out = join(f.dir, "out");
  await assert.rejects(run("sh", [script, "https://example.invalid/x", out, sha, "3", "0"],
    { env: { ...process.env, PATH: `${f.dir}:${process.env.PATH}` } }));
  rmSync(f.dir, { recursive: true, force: true });
});
