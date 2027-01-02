#!/bin/sh
# Load the baked traffic-audit addon when transparent auditing or explicit capture is enabled.
# Official mitmdump always loads /var/egress/mitmscripts/system.py via -s.
# OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT is not in the upstream allowlist.
set -eu
addon=/var/egress/mitmscripts/deepsonar_traffic_audit_addon.py
if [ -f "$addon" ] && {
  [ -n "${DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR:-}" ] ||
  [ -n "${DEEPSONAR_TRAFFIC_AUDIT_INGEST_URL:-}" ] ||
  [ -n "${DEEPSONAR_TRAFFIC_AUDIT_CONFIG_PATH:-}" ] ||
  [ "${OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT:-}" = "true" ];
}; then
  set -- "$@" --set "stream_large_bodies=${DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES:-16m}" -s "$addon"
  if [ -n "${DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE:-}" ]; then
    dns_mode="${DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE}"
    dns_port=""
    dns_ok=0
    if [ "$dns_mode" = "dns" ]; then
      dns_ok=1
    elif printf '%s' "$dns_mode" | grep -Eq '^dns@[0-9]{1,5}$'; then
      dns_port="${dns_mode#dns@}"
    elif printf '%s' "$dns_mode" | grep -Eq '^dns@\[[0-9A-Fa-f:]+\]:[0-9]{1,5}$'; then
      dns_port="${dns_mode##*:}"
    elif printf '%s' "$dns_mode" | grep -Eq '^dns@[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?:[0-9]{1,5}$'; then
      dns_port="${dns_mode##*:}"
    fi
    if [ -n "$dns_port" ] && [ "$dns_port" -ge 1 ] && [ "$dns_port" -le 65535 ] 2>/dev/null; then
      dns_ok=1
    fi
    if [ "$dns_ok" -eq 1 ]; then
      set -- "$@" --mode "$dns_mode"
    else
      printf '%s\n' "[deepsonar-egress-entrypoint] ignoring invalid DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE" >&2
    fi
  fi
  if [ -n "${DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG:-}" ]; then
    mkdir -p "$(dirname "${DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG}")" 2>/dev/null || \
      printf '%s\n' "[deepsonar-egress-entrypoint] warning: cannot create egress-trace log directory" >&2
  fi
fi
exec /usr/local/bin/mitmdump-real "$@"
