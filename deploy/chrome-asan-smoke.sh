#!/usr/bin/env bash
set -euo pipefail

export ASAN_OPTIONS="${ASAN_OPTIONS:-detect_leaks=0:abort_on_error=1:symbolize=1}"
export ASAN_SYMBOLIZER_PATH="${ASAN_SYMBOLIZER_PATH:-/usr/bin/llvm-symbolizer}"

echo "[chrome-asan-smoke] chrome --version"
version_output="$(/opt/chromium-asan/chrome --version)"
echo "$version_output"
test -n "$version_output"

echo "[chrome-asan-smoke] llvm-symbolizer --version"
llvm-symbolizer --version

echo "[chrome-asan-smoke] gdb --version"
gdb --version

echo "[chrome-asan-smoke] headless dump-dom about:blank"
dump_output="$(/opt/deepsonar/bin/chromium-asan --dump-dom about:blank)"
grep -q '<html' <<<"$dump_output"

echo "[chrome-asan-smoke] minimal ASAN symbolization check"
tmpdir="$(mktemp -d /tmp/chrome-asan-smoke.XXXXXX)"
trap 'rm -rf "$tmpdir"' EXIT

cat >"${tmpdir}/uaf.c" <<'EOF'
#include <stdlib.h>
__attribute__((noinline))
static int trigger_uaf(void) {
  int *p = (int *)malloc(sizeof(int));
  *p = 42;
  free(p);
  return *p;
}
int main(void) {
  return trigger_uaf();
}
EOF

clang -fsanitize=address -g -O1 -fno-omit-frame-pointer "${tmpdir}/uaf.c" -o "${tmpdir}/uaf"
set +e
asan_output="$("${tmpdir}/uaf" 2>&1)"
asan_status=$?
set -e
echo "$asan_output"
test "$asan_status" -ne 0
grep -q 'ERROR: AddressSanitizer: heap-use-after-free' <<<"$asan_output"
grep -Eq 'trigger_uaf .*uaf\.c:[0-9]+' <<<"$asan_output"

echo "[chrome-asan-smoke] offline gdb symbol check (no ptrace required)"
gdb_output="$(gdb -q --batch -ex 'info functions trigger_uaf' "${tmpdir}/uaf")"
echo "$gdb_output"
grep -q 'trigger_uaf' <<<"$gdb_output"

echo "[chrome-asan-smoke] PASS"
