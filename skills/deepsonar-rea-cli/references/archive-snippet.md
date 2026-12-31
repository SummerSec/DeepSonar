# REA 观察归档与 Control API 上报脚本示例

下方示例把一次 `rea function` 调用打包为版本化、agent-reported 观察文件，并生成 `publish_shared_asset` 与 `emit_fact` 的请求体。执行前先将 `/workspace/sample` 与 `main` 替换为当前目标样本路径与有效符号或地址。

```bash
mkdir -p /workspace/evidence
set +e
timeout --signal=TERM --kill-after=10s 180s rea function /workspace/sample main --provider ghidra --json > /workspace/evidence/rea.stdout 2> /workspace/evidence/rea.stderr
printf '%s' "$?" > /workspace/evidence/rea.exit
set -e
python3 - <<'PYARCHIVE'
import hashlib, json, os, subprocess
from pathlib import Path
w = Path('/workspace')
m = json.loads((w / '.deepsonar/runtime-manifest.json').read_text())
c = next(x for x in m['cli_capabilities'] if x['id'] == 'binary.rea.cli')
assert m['job_id'] and m['attempt_id'] and c['image_key'] == 'deepsonar-reverse'
assert c['limits']['timeout_ms'] >= 180000
cap = min(c['limits']['max_output_bytes'], 4194304)
def capture(name):
    with (w / ('evidence/rea.' + name)).open('rb') as f:
        raw = f.read(cap + 1)
    truncated = len(raw) > cap
    text = raw[:cap].decode('utf-8', errors='replace')
    for key in ('DEEPSONAR_API_TOKEN', 'DEEPSONAR_GATEWAY_TOKEN'):
        if os.environ.get(key): text = text.replace(os.environ[key], '[REDACTED]')
    return text, truncated
stdout, out_cut = capture('stdout')
stderr, err_cut = capture('stderr')
code = int((w / 'evidence/rea.exit').read_text())
java = subprocess.run(['java', '-version'], capture_output=True, text=True, check=True)
archive = {
  'schema': 'deepsonar.rea-observation/v1', 'job_id': m['job_id'], 'attempt_id': m['attempt_id'],
  'operation': 'function', 'sample_path': '/workspace/sample',
  'sample_sha256': hashlib.sha256((w / 'sample').read_bytes()).hexdigest(),
  'image_digest': m['runtime_image']['digest'],
  'tool_versions': {'rea': '7.2.0', 'ghidra': '12.2', 'java': (java.stderr + java.stdout).splitlines()[0][:100]},
  'argv': ['rea', 'function', '/workspace/sample', 'main', '--provider', 'ghidra', '--json'],
  'exit_code': code, 'stdout': stdout, 'stderr': stderr,
  'stdout_truncated': out_cut, 'stderr_truncated': err_cut, 'timed_out': code == 124, 'cancelled': False,
  'analysis_limits': {'timeout_ms': 180000, 'max_output_bytes': cap, 'note': 'Static function observation only; no dynamic exploit or independent verification.'}
}
(w / 'evidence/observation.json').write_text(json.dumps(archive))
key = 'rea/' + m['job_id'] + '/observation.json'
(w / 'evidence/publish.json').write_text(json.dumps({'scope': 'project', 'source_path': '/workspace/evidence/observation.json', 'key': key, 'content_type': 'application/json', 'role': 'evidence', 'lifecycle': 'canvas_artifact', 'tags': ['rea', 'binary', 'static-analysis']}))
(w / 'evidence/fact.json').write_text(json.dumps({'title': 'REA static observation', 'description': 'Static output archived for independent evaluation.', 'artifact': {'extensions': {'binary.rea-cli': {'evidence_key': key}}}}))
PYARCHIVE
```

归档前必须同步清除输出与 `argv` 中的其他已知敏感信息，不得把 token、凭据或完整进程环境写入 Evidence。长任务应在 Job 仍运行时主动发布前缀 checkpoint（`exit_code: null`、真实截断标记与限制），成功后再发布完整版本。
