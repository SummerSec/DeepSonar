"""仅在 #1485 隔离试验的 1.3.0 runner 中更新工作区。"""

import re
from pathlib import Path

# 发布清单：release-1.3.0/docs/releases/1.3.0.yaml；SDK 完整性来自 npm。
DIGESTS = {
    "server": "7b7b314cc7e5e9c04f315d7b159ea2fd23cf473b09e9a50079991062a422c160",
    "execd": "98b148fd299dd1b806692a9fcedc489e6ce1eaf69bf6e55d41b79cf4f6a52167",
    "egress": "754647d1dd87a177b53e724bfab15ca1d631251489b44283f3296e5423bcb67d",
}
root = Path(__file__).resolve().parents[2]
runtime = root / "packages/runtime-sandbox"
package = runtime / "package.json"
text = package.read_text()
old = '"@alibaba-group/opensandbox": "1.2.0"'
assert text.count(old) == 1
package.write_text(text.replace(old, old.replace("1.2.0", "1.3.0")))

lock = root / "pnpm-lock.yaml"
text = lock.read_text()
text, n = re.subn(r"('@alibaba-group/opensandbox':\n        specifier: )1\.2\.0(\n        version: )1\.2\.0", r"\g<1>1.3.0\g<2>1.3.0", text)
assert n == 1 and text.count("'@alibaba-group/opensandbox@1.2.0'") == 2
text = text.replace("'@alibaba-group/opensandbox@1.2.0'", "'@alibaba-group/opensandbox@1.3.0'")
text, n = re.subn(r"('@alibaba-group/opensandbox@1\.3\.0':\n    resolution: \{integrity: )sha512-[^}]+", r"\g<1>sha512-eFdrs2/jHsr04lLpbMDKLXAMMUyFD3JazEmR4vCV0p3IOQlh8po8s2zQycpncQ+NQD1Z1v6Lp9IVHInKjLvqXA==", text)
assert n == 1
lock.write_text(text)

for path in [
    runtime / "src/opensandbox-version.ts",
    *runtime.glob("src/fixtures/opensandbox-config/*.toml"),
    *(root / "deploy/opensandbox").glob("config*.toml"),
    *(root / "deploy").glob("docker-compose.opensandbox*.yml"),
    root / "deploy/docker-compose.worker.yml",
]:
    text = path.read_text()
    for image, digest in DIGESTS.items():
        prefix = f"docker.io/opensandbox/{image}@sha256:"
        text = re.sub(prefix + r"[0-9a-f]{64}", prefix + digest, text)
    if path.name == "opensandbox-version.ts":
        assert text.count('OPENSANDBOX_SDK_VERSION = "1.2.0"') == 1
        text = text.replace('OPENSANDBOX_SDK_VERSION = "1.2.0"', 'OPENSANDBOX_SDK_VERSION = "1.3.0"')
    if path.parent == root / "deploy/opensandbox":
        assert text.count("[runtime]\n") == 1
        text = text.replace("[runtime]\n", "[runtime]\nexecd_run_as_init = false\n")
    path.write_text(text)
