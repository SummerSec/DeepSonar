#!/bin/sh
# Skip ip6tables only when the Linux kernel genuinely lacks an IPv6 stack
# (/proc/sys/net/ipv4 exists and /proc/sys/net/ipv6 is absent, e.g. ipv6.disable=1).
# On dual-stack kernels or unreadable /proc, fail closed by delegating to real ip6tables (#1691).
set -eu
REAL_BIN="${DEEPSONAR_EGRESS_REAL_IP6TABLES:-/usr/local/libexec/deepsonar-egress/ip6tables}"
PROC_NET="${DEEPSONAR_EGRESS_PROC_NET:-/proc/sys/net}"
case "${1:-}" in
  -V|--version|-h|--help)
    exec "$REAL_BIN" "$@"
    ;;
esac
if [ -d "$PROC_NET/ipv4" ] && [ -r "$PROC_NET" ] && [ ! -e "$PROC_NET/ipv6" ]; then
  exit 0
fi
exec "$REAL_BIN" "$@"
