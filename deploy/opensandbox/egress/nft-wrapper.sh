#!/bin/sh
# When the Linux kernel genuinely lacks an IPv6 stack (/proc/sys/net/ipv4 exists and
# /proc/sys/net/ipv6 is absent, e.g. ipv6.disable=1), strip only the ip6
# opensandbox_{dns,mitm}_redirect lines from `nft -f -` stdin so IPv4 DNS/transparent
# redirect installs cleanly. On dual-stack kernels or any other invocation, delegate
# verbatim to real nft (#1691).
set -eu
REAL_BIN="${DEEPSONAR_EGRESS_REAL_NFT:-/usr/local/libexec/deepsonar-egress/nft}"
PROC_NET="${DEEPSONAR_EGRESS_PROC_NET:-/proc/sys/net}"
if [ "$#" -eq 2 ] && [ "$1" = "-f" ] && [ "$2" = "-" ] \
   && [ -d "$PROC_NET/ipv4" ] && [ -r "$PROC_NET" ] && [ ! -e "$PROC_NET/ipv6" ]; then
  filtered="$(awk '
    /^[[:space:]]*(delete|add)[[:space:]]+(table|chain|rule)[[:space:]]+ip6[[:space:]]+opensandbox_(dns|mitm)_redirect([[:space:]]|$)/ { next }
    { print }
  ')"
  if [ -z "$(printf '%s' "$filtered" | tr -d '[:space:]')" ]; then
    exit 0
  fi
  printf '%s\n' "$filtered" | "$REAL_BIN" -f -
  exit $?
fi
exec "$REAL_BIN" "$@"
