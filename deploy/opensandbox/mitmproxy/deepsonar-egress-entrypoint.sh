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
    set -- "$@" --mode "${DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE}"
  fi
  if [ -n "${DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG:-}" ]; then
    mkdir -p "$(dirname "${DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG}")"
  fi
fi
exec /usr/local/bin/mitmdump-real "$@"
