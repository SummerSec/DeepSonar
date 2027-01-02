#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" != "--check" || $# -ne 1 ]]; then
  echo '用法：chrome-asan-env.sh --check' >&2
  exit 2
fi

for command_name in /opt/chromium-asan/chrome llvm-symbolizer clang gdb node jq pi; do
  if [[ "$command_name" == /* ]]; then
    [[ -x "$command_name" ]] || {
      printf 'Chrome ASAN 环境检查失败：缺少可执行文件 %s\n' "$command_name" >&2
      exit 1
    }
  else
    command -v "$command_name" >/dev/null 2>&1 || {
      printf 'Chrome ASAN 环境检查失败：缺少命令 %s\n' "$command_name" >&2
      exit 1
    }
  fi
done

jq -e '
  .contract == "deepsonar.runtime.contract/v1"
  and .imageKey == "deepsonar-chrome-asan"
  and .browser.binary == "/opt/chromium-asan/chrome"
  and .browser.symbolizer == "/usr/bin/llvm-symbolizer"
  and .browser.pinnedPosition == "1739884"
  and .browser.minMemoryMiB >= 4096
  and (.tools | index("gdb") != null)
' /opt/deepsonar/tool-manifest.json >/dev/null

/opt/chromium-asan/chrome --version >/dev/null
llvm-symbolizer --version >/dev/null
gdb --version >/dev/null
printf 'Chrome ASAN 环境检查通过：Chromium ASAN + llvm-symbolizer + gdb 已就绪\n'
