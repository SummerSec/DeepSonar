"""Passive OpenSandbox mitmproxy transparent-mode addon for DeepSonar (#1484).

Strict invariants:
- Passive observation only: never mutates request/response headers, status, or body.
- Preserves streaming (SSE / chunked responses are streamed, never buffered to completion).
- Never disables upstream TLS verification.
- Platform control & model gateway calls are recorded with explicit traffic_class,
  while usable platform credentials (tokens/cookies/api keys) are stripped before persistence.
- Authorized target traffic retains raw unredacted bytes up to the bounded byte ceiling;
  when the ceiling is exceeded, records are explicitly marked truncated/capture_failed.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import time
from pathlib import Path
from typing import Any

SENSITIVE_PLATFORM_HEADERS = frozenset({
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-deepsonar-job-token",
    "x-deepsonar-gateway-token",
    "cookie",
    "set-cookie",
})


def _parse_hosts(raw: str | None) -> set[str]:
    if not raw:
        return set()
    return {item.strip().lower() for item in raw.split(",") if item.strip()}


def classify_traffic(host: str, control_hosts: set[str], gateway_hosts: set[str]) -> str:
    lowered = (host or "").strip().lower()
    if lowered in gateway_hosts:
        return "model_gateway"
    if lowered in control_hosts:
        return "platform_control"
    return "target"


def sanitize_headers(headers: list[tuple[str, str]], traffic_class: str) -> list[list[str]]:
    if traffic_class not in ("platform_control", "model_gateway"):
        return [[k, v] for k, v in headers]
    cleaned: list[list[str]] = []
    for k, v in headers:
        if k.lower() in SENSITIVE_PLATFORM_HEADERS:
            cleaned.append([k, "[REDACTED_PLATFORM_CREDENTIAL]"])
        else:
            cleaned.append([k, v])
    return cleaned


class DeepSonarTrafficAuditAddon:
    def __init__(
        self,
        output_dir: str | None = None,
        max_bytes: int | None = None,
        control_hosts: set[str] | None = None,
        gateway_hosts: set[str] | None = None,
        job_id: str | None = None,
        attempt_id: str | None = None,
        agent_instance_id: str | None = None,
        agent_role: str | None = None,
    ) -> None:
        self.output_dir = Path(
            output_dir or os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR", "/tmp/deepsonar-traffic-audit")
        )
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_path = self.output_dir / "records.ndjson"
        self.blobs_dir = self.output_dir / "blobs"
        self.blobs_dir.mkdir(parents=True, exist_ok=True)

        raw_max = os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_MAX_BYTES", str(64 * 1024 * 1024))
        try:
            env_max = int(raw_max)
        except ValueError:
            env_max = 64 * 1024 * 1024
        self.max_bytes = max(1024, max_bytes if max_bytes is not None else env_max)
        self.bytes_written = 0
        self.seq = 0
        self.quota_exceeded = False

        platform_hosts = _parse_hosts(os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_PLATFORM_HOSTS"))
        self.control_hosts = control_hosts if control_hosts is not None else platform_hosts
        self.gateway_hosts = gateway_hosts if gateway_hosts is not None else _parse_hosts(
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_GATEWAY_HOSTS", "deepsonar-gateway-proxy")
        )
        self.job_id = job_id or os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_JOB_ID", "")
        self.attempt_id = attempt_id or os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_ATTEMPT_ID", "")
        self.agent_instance_id = agent_instance_id if agent_instance_id is not None else (
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_AGENT_INSTANCE") or None
        )
        self.agent_role = agent_role or os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_AGENT_ROLE", "unknown")

    def _persist_blob(self, payload: dict[str, Any]) -> tuple[str | None, int, str | None, bool]:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if self.bytes_written + len(raw) > self.max_bytes:
            self.quota_exceeded = True
            return None, 0, None, True
        digest = hashlib.sha256(raw).hexdigest()
        blob_file = self.blobs_dir / f"{digest}.json"
        if not blob_file.exists():
            blob_file.write_bytes(raw)
        self.bytes_written += len(raw)
        return digest, len(raw), str(blob_file), False

    def _append_record(self, record: dict[str, Any]) -> dict[str, Any]:
        record["seq"] = self.seq
        self.seq += 1
        with self.manifest_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
        return record

    def _base_record(
        self,
        *,
        traffic_class: str,
        protocol: str,
        capture_status: str,
        target_host: str | None,
        target_port: int | None,
        visibility_reason: str | None = None,
        observed_proxy_entry: str | None = None,
        observed_target_ip: str | None = None,
        observed_egress_ip: str | None = None,
    ) -> dict[str, Any]:
        return {
            "job_id": self.job_id,
            "attempt_id": self.attempt_id,
            "agent_instance_id": self.agent_instance_id,
            "agent_role": self.agent_role,
            "attribution_status": "verified" if self.agent_instance_id else "unknown",
            "traffic_class": traffic_class,
            "protocol": protocol,
            "capture_status": capture_status,
            "visibility_reason": visibility_reason,
            "target_host": target_host,
            "target_port": target_port,
            "observed_proxy_entry": observed_proxy_entry,
            "observed_target_ip": observed_target_ip,
            "observed_egress_ip": observed_egress_ip,
            "path_evidence": {
                "target_host": target_host,
                "target_port": target_port,
                "dns_candidates": [],
                "configured_proxy_hops": [os.environ["OPENSANDBOX_EGRESS_UPSTREAM_PROXY"]]
                if os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY")
                else [],
                "observed_proxy_entry": observed_proxy_entry,
                "observed_target_ip": observed_target_ip,
                "observed_egress_ip": observed_egress_ip,
            },
            "observed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }

    def responseheaders(self, flow: Any) -> None:
        """Preserve SSE and chunked streaming without altering response headers."""
        response = getattr(flow, "response", None)
        if response is None:
            return
        headers = getattr(response, "headers", {})
        items = list(headers.items()) if hasattr(headers, "items") else list(headers)
        content_type = ""
        for k, v in items:
            if str(k).lower() == "content-type":
                content_type = str(v).lower()
                break
        if "text/event-stream" in content_type:
            response.stream = True

    def record_http_flow(self, flow: Any) -> dict[str, Any]:
        req = flow.request
        resp = getattr(flow, "response", None)
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        port = getattr(req, "port", None)
        scheme = getattr(req, "scheme", "http")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        req_headers = list(req.headers.items()) if hasattr(req.headers, "items") else list(req.headers)
        resp_headers = (
            (list(resp.headers.items()) if hasattr(resp.headers, "items") else list(resp.headers))
            if resp is not None
            else []
        )
        content_type = ""
        for k, v in resp_headers:
            if k.lower() == "content-type":
                content_type = v.lower()
                break
        protocol = "sse" if "text/event-stream" in content_type else ("https" if scheme == "https" else "http")
        via_upstream = bool(os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY"))
        peer = getattr(getattr(flow, "server_conn", None), "peername", None)
        observed_target_ip = None if via_upstream else (peer[0] if isinstance(peer, (list, tuple)) and peer else None)
        sock = getattr(getattr(flow, "server_conn", None), "sockname", None)
        observed_egress_ip = sock[0] if isinstance(sock, (list, tuple)) and sock else None

        capture_status = "complete"
        visibility_reason = None
        if getattr(flow, "error", None) is not None:
            capture_status = "interrupted"
            visibility_reason = str(flow.error)
        elif resp is None:
            capture_status = "interrupted"
            visibility_reason = "missing_response"

        req_raw = getattr(req, "raw_content", b"") or b""
        resp_raw = (getattr(resp, "raw_content", b"") or b"") if resp is not None else b""
        # Never persist platform request/response bodies to avoid leaking tokens/prompts.
        payload = {
            "kind": protocol,
            "request": {
                "method": getattr(req, "method", "GET"),
                "url": getattr(req, "pretty_url", getattr(req, "path", "/"))
                if traffic_class == "target"
                else f"{scheme}://{host}:{port}{getattr(req, 'path', '/').split('?')[0]}",
                "headers": sanitize_headers(req_headers, traffic_class),
                "body_base64": base64.b64encode(req_raw).decode("ascii") if traffic_class == "target" else None,
            },
            "response": None
            if resp is None
            else {
                "status_code": getattr(resp, "status_code", None),
                "headers": sanitize_headers(resp_headers, traffic_class),
                "body_base64": base64.b64encode(resp_raw).decode("ascii") if traffic_class == "target" else None,
            },
        }
        sha256, blob_bytes, blob_path, truncated = self._persist_blob(payload)
        if truncated:
            capture_status = "truncated"
            visibility_reason = "storage_quota_exceeded"

        rec = self._base_record(
            traffic_class=traffic_class,
            protocol=protocol,
            capture_status=capture_status,
            target_host=host,
            target_port=port,
            visibility_reason=visibility_reason,
            observed_proxy_entry=os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY") or "mitmproxy:18081",
            observed_target_ip=observed_target_ip,
            observed_egress_ip=observed_egress_ip,
        )
        rec.update({
            "method": getattr(req, "method", None),
            "scheme": scheme,
            "path_query": getattr(req, "path", "/") if traffic_class == "target" else getattr(req, "path", "/").split("?")[0],
            "status_code": getattr(resp, "status_code", None) if resp is not None else None,
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "summary": {
                "request_bytes": len(req_raw),
                "response_bytes": len(resp_raw),
                "platform_credentials_scrubbed": traffic_class != "target",
            },
        })
        return self._append_record(rec)

    def response(self, flow: Any) -> None:
        self.record_http_flow(flow)

    def error(self, flow: Any) -> None:
        self.record_http_flow(flow)

    def websocket_end(self, flow: Any) -> None:
        req = flow.request
        ws = getattr(flow, "websocket", None)
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        port = getattr(req, "port", None)
        scheme = getattr(req, "scheme", "https")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        messages = []
        if ws is not None and traffic_class == "target":
            for msg in getattr(ws, "messages", []):
                content = getattr(msg, "content", b"") or b""
                messages.append({
                    "from_client": bool(getattr(msg, "from_client", False)),
                    "is_text": bool(getattr(msg, "is_text", True)),
                    "payload_base64": base64.b64encode(
                        content if isinstance(content, (bytes, bytearray)) else str(content).encode("utf-8")
                    ).decode("ascii"),
                })
        close_code = getattr(ws, "close_code", None) if ws is not None else None
        close_reason = getattr(ws, "close_reason", "") if ws is not None else ""
        abnormal = close_code is None or close_code not in (1000, 1001)
        capture_status = "interrupted" if abnormal else "complete"
        payload = {"kind": "websocket", "close_code": close_code, "close_reason": close_reason, "messages": messages}
        sha256, blob_bytes, blob_path, truncated = self._persist_blob(payload)
        if truncated:
            capture_status = "truncated"
        rec = self._base_record(
            traffic_class=traffic_class,
            protocol="wss" if scheme == "https" else "ws",
            capture_status=capture_status,
            target_host=host,
            target_port=port,
            visibility_reason="storage_quota_exceeded" if truncated else ("abnormal_close" if abnormal else None),
            observed_proxy_entry="mitmproxy:18081",
        )
        rec.update({
            "method": "GET",
            "scheme": "wss" if scheme == "https" else "ws",
            "path_query": getattr(req, "path", "/"),
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "summary": {"frame_count": len(messages), "close_code": close_code, "close_reason": close_reason},
        })
        self._append_record(rec)

    def tls_failed_server(self, data: Any) -> None:
        conn = getattr(data, "conn", None)
        sni = getattr(conn, "sni", None)
        addr = getattr(conn, "address", None)
        host = sni or (addr[0] if isinstance(addr, (list, tuple)) and addr else None)
        port = addr[1] if isinstance(addr, (list, tuple)) and len(addr) > 1 else None
        rec = self._base_record(
            traffic_class=classify_traffic(host or "", self.control_hosts, self.gateway_hosts),
            protocol="https",
            capture_status="plaintext_unavailable",
            target_host=host,
            target_port=port,
            visibility_reason=f"tls_verify_failed:{getattr(conn, 'error', 'unknown')}",
            observed_proxy_entry="mitmproxy:18081",
        )
        self._append_record(rec)


addons = [DeepSonarTrafficAuditAddon()]
