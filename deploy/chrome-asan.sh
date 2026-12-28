#!/usr/bin/env bash
# Governed Chromium ASAN launcher with required container flags and symbolized
# AddressSanitizer defaults. Do not omit --no-sandbox inside restricted sandboxes.
set -euo pipefail

export ASAN_OPTIONS="${ASAN_OPTIONS:-detect_leaks=0:abort_on_error=1:symbolize=1}"
export ASAN_SYMBOLIZER_PATH="${ASAN_SYMBOLIZER_PATH:-/usr/bin/llvm-symbolizer}"

chrome_bin="${CHROME_ASAN_BIN:-/opt/chromium-asan/chrome}"
if [[ ! -x "$chrome_bin" ]]; then
  printf 'Chromium ASAN binary not executable: %s\n' "$chrome_bin" >&2
  exit 1
fi

user_data_dir="${CHROME_USER_DATA_DIR:-/workspace/.deepsonar-chrome-asan-profile}"
mkdir -p "$user_data_dir"

exec "$chrome_bin" \
  --headless=new \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --disable-background-networking \
  --disable-component-update \
  --disable-default-apps \
  --no-first-run \
  --user-data-dir="$user_data_dir" \
  "$@"
