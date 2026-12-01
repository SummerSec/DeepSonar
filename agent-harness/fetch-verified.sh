#!/bin/sh
# 下载并对校验和验证，单一层重试（#1350）：
# 调用方只传一处次数与间隔，脚本内部不叠加 curl --retry，避免「3×3=12 次」的放大。
# 用法：fetch-verified.sh <url> <out> <sha256> [attempts] [sleep-seconds]
set -eu
url=${1:?url}; out=${2:?out}; sha=${3:?sha256}; attempts=${4:-3}; backoff=${5:-15}
i=1
while :; do
  if curl -fsSL --max-time 60 "$url" -o "$out"; then
    break
  fi
  if [ "$i" -ge "$attempts" ]; then
    echo "download failed permanently after $i attempt(s): $url" >&2
    exit 1
  fi
  echo "download attempt $i failed, retrying: $url" >&2
  i=$((i + 1))
  sleep "$backoff"
done
echo "$sha  $out" | sha256sum -c - >/dev/null
echo "downloaded and verified: $out"
