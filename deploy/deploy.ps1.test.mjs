import assert from "node:assert/strict";
import { findPowerShell as firstPwsh, spawnPowerShellSync as spawnSync } from "./powershell-test-host.mjs";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "deploy.ps1");
const bytes = readFileSync(scriptPath);
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const SMART_OR_FULLWIDTH = /[\u00ab\u00bb\u2018\u2019\u201c\u201d\u201e\u201f\u300c\u300d\u300e\u300f\u3002\uff01\uff02\uff08\uff09\uff0c\uff1a\uff1b\uff1f]/u;

test("deploy.ps1 is UTF-8 with BOM so Windows PowerShell 5.1 can parse it", () => {
  assert.ok(bytes.length > 3, "deploy.ps1 is empty");
  assert.deepEqual([...bytes.subarray(0, 3)], [...BOM], "deploy.ps1 must start with a UTF-8 BOM");
  const body = bytes.subarray(3);
  assert.doesNotThrow(() => body.toString("utf8"), "body after BOM must be UTF-8");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  assert.equal(text.charCodeAt(0), 35, "first character after BOM must be the comment marker");
});

test("deploy.ps1 stays ASCII-only (no smart quotes or fullwidth punctuation)", () => {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
  assert.match(text, /^[\t\n\r\x20-\x7e]+$/, "deploy.ps1 body must be ASCII so code pages cannot break parsing");
  const hit = SMART_OR_FULLWIDTH.exec(text);
  assert.equal(hit, null, hit ? `fragile punctuation at index ${hit.index}: ${JSON.stringify(hit[0])}` : "");
});

test("only `up` rewrites the OpenSandbox runtime config (#1474 review)", () => {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
  // 生成函数只允许在 up 分支被调用；查询/停机命令不得改写磁盘上的运行配置。
  const calls = text.match(/Initialize-OpenSandboxRuntimeConfig/g) ?? [];
  assert.equal(calls.length, 2, "one definition + one call inside the up branch");
  const upIndex = text.indexOf('"up" {');
  assert.ok(upIndex > 0, "up branch exists");
  const callIndex = text.search(/Initialize-OpenSandboxRuntimeConfig\r?\n/u);
  assert.ok(callIndex > upIndex, "the call sits inside the up branch");
  // 旧实现会先删掉正在被容器挂载的文件；现在交给 apply-port-range 写带范围的新文件。
  assert.doesNotMatch(text, /Remove-Item \$runtimeConfig/);
  assert.match(text, /opensandbox\/apply-port-range\.mjs\"\) prepare/);
  assert.match(text, /Test-OpenSandboxPortRange/);
  assert.match(text, /\$env:OPENSANDBOX_CONFIG_FILE = \$script:OpenSandboxRangeConfig/);

  // deploy.sh 同一契约：生成只在 up 分支调用，并复用同一个脚本做应用与核对。
  const sh = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "deploy.sh"), "utf8");
  assert.equal((sh.match(/prepare_opensandbox_runtime_config/g) ?? []).length, 2, "one definition + one call");
  const shUp = sh.indexOf("  up)");
  assert.ok(shUp > 0, "up branch exists");
  assert.ok(sh.search(/prepare_opensandbox_runtime_config\r?\n/u) > shUp, "the call sits inside the up branch");
  assert.doesNotMatch(sh, /rm -f "\$_os_runtime"/);
  assert.match(sh, /apply-port-range\.mjs" prepare/);
  assert.match(sh, /apply-port-range\.mjs" verify/);
  assert.match(sh, /OPENSANDBOX_CONFIG_FILE="\$_os_path"/);
});

test("deploy.ps1 pins platform images by digest and never derives a platform tag (#740)", () => {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
  for (const key of ["DEEPSONAR_SCHEDULER_IMAGE", "DEEPSONAR_WEB_IMAGE", "DEEPSONAR_IMAGE_ADMISSION_IMAGE"]) {
    assert.match(text, new RegExp(key));
  }
  assert.match(text, /function Assert-PlatformImageContract/);
  assert.match(text, /@sha256:\[0-9a-f\]\{64\}/);
  assert.doesNotMatch(text, /\$registry\.platform_version|Get-DefaultImageTag|images\[0\]\.versions\[0\]\.version/);
});

test("deploy.ps1 pull/up matches deploy.sh app-image and official-image semantics", () => {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
  assert.match(text, /\$Mode = "real"/);
  assert.match(text, /\$Source = "pull"/);
  assert.match(text, /function Pull-AppImages/);
  for (const name of ["deepsonar-scheduler", "deepsonar-web", "deepsonar-image-admission"]) {
    assert.match(text, new RegExp(name));
  }
  assert.match(text, /deepsonar-assets-helper/);
  assert.match(text, /deepsonar-silo/);
  assert.match(text, /function Pull-OfficialSilo/);
  assert.match(text, /function Pull-SharedAssetsHelper/);
  assert.match(text, /falling back to busybox pin/);
  assert.match(text, /pgsty\/silo:RELEASE\.2026-12-16T00-00-00Z/);
  assert.match(text, /"-d", "--pull", "missing"/);
  assert.match(text, /"-d", "--build"/);
  assert.match(text, /Invoke-DockerComposeUpBounded/);
  assert.match(text, /if \(\$NoBuild\) \{ \$Source = "pull" \}/);
  assert.match(text, /IsNullOrWhiteSpace\(\$env:SANDBOX_PROVIDER\)/);
  assert.match(text, /"opensandbox"/);
  assert.match(text, /docker-compose.opensandbox.prod.yml/);
});

test("pwsh parser accepts deploy.ps1 when a PowerShell host is installed", (t) => {
  const cmd = firstPwsh();
  if (!cmd) {
    t.skip("pwsh/powershell is not installed on this runner");
    return;
  }
  const parse = `
    $errs = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(scriptPath)}, [ref]$null, [ref]$errs)
    if ($errs -and $errs.Count -gt 0) {
      $errs | ForEach-Object { $_.ToString() }
      exit 1
    }
    exit 0
  `;
  const result = spawnSync(cmd, ["-NoProfile", "-Command", parse], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("pwsh parser accepts prepare-runtime-images.ps1 and DryRun Build covers official keys without retired ClickHouse images", (t) => {
  const cmd = firstPwsh();
  if (!cmd) {
    t.skip("pwsh/powershell is not installed on this runner");
    return;
  }
  const prepareScriptPath = join(dirname(scriptPath), "prepare-runtime-images.ps1");
  const parse = `
    $errs = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(prepareScriptPath)}, [ref]$null, [ref]$errs)
    if ($errs -and $errs.Count -gt 0) {
      $errs | ForEach-Object { $_.ToString() }
      exit 1
    }
    exit 0
  `;
  const parsed = spawnSync(cmd, ["-NoProfile", "-Command", parse], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stdout + parsed.stderr);

  const dryRun = spawnSync(cmd, ["-NoProfile", "-File", prepareScriptPath, "-Build", "-DryRun"], {
    encoding: "utf8",
  });
  assert.equal(dryRun.status, 0, dryRun.stdout + dryRun.stderr);
  const combined = dryRun.stdout + dryRun.stderr;
  assert.doesNotMatch(combined, /deepsonar-clickhouse-/i);
  assert.doesNotMatch(combined, /Dockerfile not found/i);
  const registry = JSON.parse(readFileSync(join(dirname(scriptPath), "runtime-image-registry.json"), "utf8"));
  for (const image of registry.images) {
    const key = image.image_key;
    assert.match(
      combined,
      new RegExp(`dry-run: docker build --file .+ --tag ${key}:local\\b`),
      `expected dry-run docker build line for ${key}`,
    );
  }
  assert.match(
    combined,
    /dry-run: docker build --file .*Dockerfile\.agent-mobile --tag deepsonar-mobile:local --build-arg BASE_IMAGE=deepsonar-base:local\b/,
  );
  assert.match(
    combined,
    /dry-run: docker build --file .*Dockerfile\.agent-reverse --tag deepsonar-reverse:local --build-arg BASE_IMAGE=deepsonar-base:local\b/,
  );
});

function runFunctions(t, script, options = {}) {
  const cmd = firstPwsh();
  if (!cmd) {
    assert.ok(!process.env.CI, "CI must provide pwsh/powershell for deployment behavior tests");
    t.skip("pwsh/powershell is not installed on this runner");
    return null;
  }
  const loadFunctions = `
$ErrorActionPreference = 'Stop'
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(scriptPath)}, [ref]$null, [ref]$errors)
if ($errors.Count -gt 0) { throw ($errors | Out-String) }
$ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { Invoke-Expression $_.Extent.Text }
`;
  const result = spawnSync(cmd, ["-NoProfile", "-Command", loadFunctions + script], {
    encoding: "utf8", timeout: 20_000, ...options,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr + String(result.error ?? ""));
  return result;
}

test("PowerShell up stops on an unknown mount and keeps an existing custom bind source verbatim", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-range-entry-"));
  try {
    mkdirSync(join(dir, "opensandbox"));
    const retained = join(dir, "custom config.toml");
    writeFileSync(retained, "");
    writeFileSync(join(dir, "opensandbox", "apply-port-range.mjs"), `
      if (process.env.DS_RANGE_FAIL === "1") process.exit(1);
      console.log(process.env.DS_RANGE_PATH);
    `);
    runFunctions(t, `
$DeployDir=$env:DS_RANGE_DIR
$EnvFile=Join-Path $DeployDir ".env"
$openSandboxOverlay=$true
$Mode="real"
$env:DS_RANGE_FAIL="1"
$blocked=$false
try { Initialize-OpenSandboxRuntimeConfig } catch { $blocked=$true }
if (-not $blocked) { throw "compose would have continued after a failed inspection" }
$env:DS_RANGE_FAIL="0"
Initialize-OpenSandboxRuntimeConfig
if ($env:OPENSANDBOX_CONFIG_FILE -ne $env:DS_RANGE_PATH) { throw "existing bind source lost" }
$env:DS_RANGE_FAIL="1"
$blocked=$false
try { Test-OpenSandboxPortRange } catch { $blocked=$true }
if (-not $blocked) { throw "custom mount verification failure ignored" }
`, { env: { ...process.env, DS_RANGE_DIR: dir, DS_RANGE_PATH: retained } });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("PowerShell entry rejects live-only, malformed and string-valued readiness", (t) => {
  runFunctions(t, `
function Invoke-RestMethod { return $script:Health }
foreach ($json in @('{"ok":true}', '{"ok":true,"ready":false}', '{"ok":true,"ready":"true"}', '{"ok":true,"nested":{"ready":true}}', '{"ok":false,"ready":true}')) {
  $script:Health = $json | ConvertFrom-Json
  if (Wait-EntryReady -Url 'http://127.0.0.1:8080/api/health' -TimeoutSec 1) { throw "Accepted $json" }
}
$script:Health = '{"ok":true,"ready":true}' | ConvertFrom-Json
if (-not (Wait-EntryReady -Url 'http://127.0.0.1:8080/api/health' -TimeoutSec 1)) { throw 'Rejected ready response' }
`);
});

test("PowerShell dependencies and required containers fail closed", (t) => {
  runFunctions(t, `
$script:Calls = @()
$script:FailSilo = $false
$script:Created = $false
function Invoke-DockerBounded {
  param([string[]]$DockerArgs, [int]$TimeoutSec = 3)
  $line = $DockerArgs -join ' '
  $script:Calls += $line
  $rc = 0
  $output = ''
  if ($line -match 'silo healthcheck' -and $script:FailSilo) { $rc = 1 }
  if ($line -match 'ps -a -q') { $output = 'test-container' }
  if ($line -match '^inspect') { $output = if ($script:Created) { 'created' } else { 'running' } }
  return [pscustomobject]@{ExitCode=$rc; Output=$output}
}
if (-not (Wait-InfraReady -ComposeArgs @('compose') -TimeoutSec 3)) { throw 'Healthy dependencies rejected' }
if (-not (($script:Calls -join ';') -match 'exec -T postgres bash /usr/local/bin/deepsonar-postgres-ready.sh')) { throw 'Postgres not probed' }
if (-not (($script:Calls -join ';') -match 'exec -T silo silo healthcheck ready')) { throw 'Silo not probed' }
$script:FailSilo = $true
if (Wait-InfraReady -ComposeArgs @('compose') -TimeoutSec 2) { throw 'Failed Silo accepted' }
if (-not (Test-RequiredServicesRunning -ComposeArgs @('compose'))) { throw 'Running containers rejected' }
$script:Created = $true
if (Test-RequiredServicesRunning -ComposeArgs @('compose')) { throw 'Created containers accepted' }
`);
});

test("PowerShell diagnostics redact secrets and pass bounded command budgets", (t) => {
  const result = runFunctions(t, `
function Invoke-DockerBounded {
  param([string[]]$DockerArgs, [int]$TimeoutSec)
  if ($TimeoutSec -ne 3) { throw 'Diagnostic command is not bounded' }
  return [pscustomobject]@{ExitCode=0; Output='PASSWORD=fake-secret {"token":"fake-token"} Authorization: Bearer fake-bearer postgresql://u:fake-password@h/db'}
}
Write-DeployDiagnostics -ComposeArgs @('compose')
`);
  if (result) assert.doesNotMatch(result.stdout + result.stderr, /fake-secret|fake-token|fake-bearer|fake-password/);
});

function withFakeDocker(t, check) {
  if (process.platform === "win32") { t.skip("Unix fake docker fixture; exercised by Ubuntu pwsh CI"); return; }
  const dir = mkdtempSync(join(tmpdir(), "ds-pwsh-"));
  const capture = join(dir, "received args.bin");
  try {
    writeFileSync(join(dir, "docker"), `#!/bin/sh
case "$1" in
  fail) exit 29 ;;
  burst) head -c 262144 /dev/zero | tr '\\000' x; head -c 262144 /dev/zero | tr '\\000' y >&2 ;;
  held-stream) sleep 10 & printf '%s' "$!" > "$ARG_CAPTURE_FILE"; exit 0 ;;
  hang) trap '' TERM; while :; do sleep 1; done ;;
  *) printf '%s\\0' "$@" > "$ARG_CAPTURE_FILE"; printf '<%s>' "$@" ;;
esac
`, { mode: 0o755 });
    check({ env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ARG_CAPTURE_FILE: capture } }, capture);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("PowerShell bounded process preserves exact native argv and reports exit zero", (t) => {
  withFakeDocker(t, (options, capture) => {
    const args = ["path with spaces", 'quote"inside', "trailing\\", "  padded  ", "", 'slash\\"quote'];
    const psArgs = args.map(value => `'${value.replaceAll("'", "''")}'`).join(", ");
    const result = runFunctions(t, `
$result = Invoke-DockerBounded -DockerArgs @(${psArgs}) -TimeoutSec 3
if ($null -eq $result.ExitCode) { throw 'Missing native exit code (null)' }
if ($result.ExitCode -ne 0) { throw "Expected exit zero, got $($result.ExitCode)" }
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($result.Output))
`, options);
    if (!result) return;
    // Verify what the executable actually received, independently of stdout capture.
    assert.deepEqual(readFileSync(capture), Buffer.from(args.join("\0") + "\0"), "Native argv bytes changed");
    // Preserve exact native bytes, including output without a trailing newline.
    const capturedOutput = Buffer.from(result.stdout.trim(), "base64").toString("utf8");
    assert.equal(capturedOutput, args.map(value => `<${value}>`).join(""), "Unexpected redirected stdout bytes");
  });
});

test("PowerShell bounded process preserves native exit 29", (t) => {
  withFakeDocker(t, (options) => {
    runFunctions(t, `
$result = Invoke-DockerBounded -DockerArgs @('fail') -TimeoutSec 3
if ($null -eq $result.ExitCode) { throw 'Missing failure exit code (null)' }
if ($result.ExitCode -ne 29) { throw "Lost exit code: $($result.ExitCode)" }
`, options);
  });
});

test("PowerShell bounded process kills a TERM-resistant child and reports 124", (t) => {
  withFakeDocker(t, (options) => {
    runFunctions(t, `
$clock = [Diagnostics.Stopwatch]::StartNew()
$result = Invoke-DockerBounded -DockerArgs @('hang') -TimeoutSec 1
if ($null -eq $result.ExitCode) { throw 'Missing timeout exit code (null)' }
if ($result.ExitCode -ne 124) { throw "Expected timeout 124, got $($result.ExitCode)" }
if ($clock.Elapsed.TotalSeconds -gt 4) { throw "Unbounded child: $($clock.Elapsed.TotalSeconds)s" }
`, options);
  });
});

test("PowerShell bounded process drains both large unterminated streams before reporting success", (t) => {
  withFakeDocker(t, (options) => {
    const result = runFunctions(t, `
$result = Invoke-DockerBounded -DockerArgs @('burst') -TimeoutSec 3
if ($result.ExitCode -ne 0) { throw "Expected exit zero, got $($result.ExitCode)" }
if ($result.Output.Length -ne 524288) { throw "Truncated redirected output: $($result.Output.Length)" }
if ($result.Output.Substring(0,262144) -cne ('x' * 262144)) { throw 'stdout bytes changed' }
if ($result.Output.Substring(262144) -cne ('y' * 262144)) { throw 'stderr bytes changed' }
`, options);
    if (result) assert.equal(result.stdout, "");
  });
});

test("PowerShell bounded process includes inherited-pipe EOF in the original deadline", (t) => {
  withFakeDocker(t, (options, capture) => {
    try {
      runFunctions(t, `
$clock = [Diagnostics.Stopwatch]::StartNew()
$result = Invoke-DockerBounded -DockerArgs @('held-stream') -TimeoutSec 1
if ($result.ExitCode -ne 124) { throw 'Successful parent exit must not bypass missing stream EOF' }
if ($clock.Elapsed.TotalSeconds -gt 2.5) { throw 'EOF drain exceeded the original deadline' }
`, options);
    } finally {
      // This fixture deliberately lets the parent exit; own the surviving child explicitly.
      try { const pid = Number(readFileSync(capture, "utf8")); if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH" && error.code !== "ENOENT") throw error; }
    }
  });
});

// #842 review (P2): the explicit registry-channel migration must be reachable from
// the official Windows entry point, not only from deploy.sh's argv passthrough.
test("deploy.ps1 exposes the explicit registry-channel switch and forwards it", () => {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
  assert.match(text, /\[ValidateSet\("github", "dockerhub", "aliyun-acr"\)\]\s*\n\s*\[string\]\$RegistryChannel/u,
    "RegistryChannel must reject values the Node CLI would reject");
  assert.match(text, /if \(\$RegistryChannel\) \{ \$upgradeArgs \+= @\("--registry-channel", \$RegistryChannel\) \}/u,
    "the switch must be forwarded to platform-upgrade-host.mjs");
  // Forwarding must not bypass the journaled/Frozen target or signature-channel rules.
  assert.match(text, /"--to", \$UpgradeVersion/u);
  assert.doesNotMatch(text, /DEEPSONAR_SCHEDULER_IMAGE\s*=\s*.*RegistryChannel|RegistryChannel.*\|\s*Out-File/u);
});

test("deploy.ps1 forwards -RegistryChannel to the Node upgrade CLI", (t) => {
  const pwsh = firstPwsh();
  if (!pwsh) { t.skip("PowerShell is unavailable in this environment"); return; }
  const dir = mkdtempSync(join(tmpdir(), "ds-pwsh-registry-"));
  const capture = join(dir, "node args.bin");
  try {
    if (process.platform === "win32") {
      writeFileSync(join(dir, "capture.cjs"), 'require("node:fs").writeFileSync(process.env.ARG_CAPTURE_FILE, process.argv.slice(2).join("\\0") + "\\0");');
      writeFileSync(join(dir, "node.cmd"), `@"${process.execPath}" "%~dp0capture.cjs" %*\r\n`);
    } else {
      writeFileSync(join(dir, "node"), `#!/bin/sh
printf '%s\\0' "$@" > "$ARG_CAPTURE_FILE"
exit 0
`, { mode: 0o755 });
    }
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, ARG_CAPTURE_FILE: capture };
    const run = extra => spawnSync(pwsh, ["-NoProfile", "-File", scriptPath, "upgrade", "check", ...extra], { env, encoding: "utf8", timeout: 30_000 });

    const explicit = run(["-RegistryChannel", "dockerhub"]);
    assert.equal(explicit.status, 0, explicit.stdout + explicit.stderr);
    const forwarded = readFileSync(capture).toString("utf8").split("\0").filter(Boolean);
    assert.ok(forwarded.includes("--registry-channel"), forwarded.join(" "));
    assert.equal(forwarded[forwarded.indexOf("--registry-channel") + 1], "dockerhub");

    const implicit = run([]);
    assert.equal(implicit.status, 0, implicit.stdout + implicit.stderr);
    assert.equal(readFileSync(capture).toString("utf8").includes("--registry-channel"), false,
      "omitting the switch must keep the deployment channel, not pick one");

    const invalid = run(["-RegistryChannel", "summersec"]);
    assert.notEqual(invalid.status, 0, "unknown channel must be rejected before the CLI runs");
    assert.match(invalid.stdout + invalid.stderr, /github|dockerhub|aliyun-acr/u);

    const withOverride = run(["-ComposeFile", "docker-compose.prod.yml,docker-compose.override.yml"]);
    assert.equal(withOverride.status, 0, withOverride.stdout + withOverride.stderr);
    const composeForwarded = readFileSync(capture).toString("utf8").split("\0").filter(Boolean);
    assert.deepEqual(
      composeForwarded.filter((arg, idx) => arg === "--compose-file" || composeForwarded[idx - 1] === "--compose-file"),
      ["--compose-file", "docker-compose.prod.yml", "--compose-file", "docker-compose.override.yml"],
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
