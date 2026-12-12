#!/bin/sh
# Load the baked traffic-audit addon only when this sidecar has a capture dir.
# Official mitmdump always loads /var/egress/mitmscripts/system.py via -s.
# OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT is not in the upstream allowlist.
set -eu
addon=/var/egress/mitmscripts/deepsonar_traffic_audit_addon.py
if [ -n "${DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR:-}" ] && [ -f "$addon" ]; then
  set -- "$@" -s "$addon"
fi
exec /usr/local/bin/mitmdump-real "$@"
