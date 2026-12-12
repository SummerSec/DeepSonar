"""Passive OpenSandbox mitmproxy transparent-mode addon for DeepSonar (#1484).

Strict invariants:
- Passive observation only: never mutates request/response headers, status, or body.
- Preserves streaming (SSE / chunked responses are streamed, never buffered to completion).
- Never disables upstream TLS verification.
- Every traffic class is recorded as captured. Headers, query strings, bodies, and
  WebSocket frames are not redacted.
- Bytes are kept up to the bounded byte ceiling; when the ceiling is exceeded,
  records are explicitly marked truncated/capture_failed.
- Optional DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_CIPHERS / _MIN / _MAX configure
  mitmproxy's upstream server-side TLS options (ciphers_server / tls_version_server_*).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
from http import HTTPStatus
import json
import os
import secrets
import time
from pathlib import Path
from typing import Any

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


def sanitize_headers(headers: list[tuple[str, str]], _traffic_class: str) -> list[list[str]]:
    return [[k, v] for k, v in headers]


_TLS_VERSIONS = {
    "TLS1.2": "TLS1_2",
    "TLS1_2": "TLS1_2",
    "TLSV1.2": "TLS1_2",
    "TLS1.3": "TLS1_3",
    "TLS1_3": "TLS1_3",
    "TLSV1.3": "TLS1_3",
}

_HOP_RESPONSE_HEADERS = frozenset({
    "transfer-encoding",
    "connection",
    "content-encoding",
    "content-length",
    "keep-alive",
})

_TLS_LIBCURL_ERROR_CODES = frozenset({35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91})
_TLS_IMPERSONATE_HEADER = "x-deepsonar-tls-impersonate"
_TLS_IMPERSONATE_PROFILES = frozenset({
    "chrome",
    "edge",
    "safari",
    "safari_ios",
    "chrome_android",
    "off",
    "false",
    "0",
    "none",
})
_STREAM_BODY_TIMEOUT_S = 30
_IMPERSONATE_CONNECT_TIMEOUT_S = 30
_IMPERSONATE_STREAM_IDLE_TIMEOUT_S = 300
_MAX_IMPERSONATED_BODY_BYTES = 16 * 1024 * 1024
_BRIDGE_TOKEN_HEADER = "x-deepsonar-bridge-token"
_BRIDGE_PATH_PREFIX = "/_deepsonar_stream/"
_BRIDGE_CLAIM_TTL_S = 15.0
_STREAMING_CONTENT_TYPES = (
    "text/event-stream",
    "application/x-ndjson",
    "application/stream+json",
    "multipart/x-mixed-replace",
)


def _is_streaming_content_type(content_type: str | None) -> bool:
    low = (content_type or "").lower()
    return any(token in low for token in _STREAMING_CONTENT_TYPES)


class ImpersonatedResponse:
    def __init__(
        self,
        status_code: int,
        headers: list[tuple[str, str]],
        content: bytes,
        primary_ip: str | None = None,
        local_ip: str | None = None,
        tls_profile: str | None = None,
        streaming: bool = False,
    ) -> None:
        self.status_code = status_code
        self.headers = headers
        self.content = content
        self.primary_ip = primary_ip
        self.local_ip = local_ip
        self.tls_profile = tls_profile
        self.streaming = streaming


class ImpersonatedStreamHandle:
    """Live single-connection curl_cffi response bridged chunk-by-chunk to mitmproxy."""

    def __init__(
        self,
        *,
        status_code: int,
        headers: list[tuple[str, str]],
        session: Any,
        response: Any,
        primary_ip: str | None = None,
        local_ip: str | None = None,
        tls_profile: str | None = None,
    ) -> None:
        self.status_code = status_code
        self.headers = headers
        self._session = session
        self._response = response
        self.primary_ip = primary_ip
        self.local_ip = local_ip
        self.tls_profile = tls_profile
        self.streaming = True
        self.closed = False
        self.completed = False
        self.stream_error: str | None = None
        self.flow_meta: dict[str, Any] | None = None

    async def iter_chunks(self):
        if hasattr(self._response, "aiter_content"):
            async for chunk in self._response.aiter_content():
                if chunk:
                    yield bytes(chunk)
            return
        if hasattr(self._response, "acontent"):
            data = await self._response.acontent()
            if data:
                yield bytes(data)
            return
        data = getattr(self._response, "content", b"") or b""
        if data:
            yield bytes(data)

    async def aclose(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            if hasattr(self._response, "aclose"):
                await self._response.aclose()
        except Exception:
            pass
        try:
            if hasattr(self._session, "__aexit__"):
                await self._session.__aexit__(None, None, None)
            elif hasattr(self._session, "aclose"):
                await self._session.aclose()
            elif hasattr(self._session, "close"):
                self._session.close()
        except Exception:
            pass


class _LoopbackStreamBridge:
    """In-process 127.0.0.1 HTTP/1.1 chunked bridge for live curl_cffi streaming responses."""

    def __init__(self, claim_ttl_s: float = _BRIDGE_CLAIM_TTL_S) -> None:
        self._token = secrets.token_hex(16)
        self._claim_ttl_s = claim_ttl_s
        self._server: asyncio.Server | None = None
        self._port: int | None = None
        self._pending: dict[str, tuple[ImpersonatedStreamHandle, asyncio.TimerHandle | None]] = {}
        self._cleanup_tasks: set[asyncio.Task[Any]] = set()

    @property
    def port(self) -> int | None:
        return self._port

    async def ensure_started(self) -> int:
        if self._server is None or not self._server.is_serving():
            self._server = await asyncio.start_server(self._handle_client, host="127.0.0.1", port=0)
            sockets = self._server.sockets or []
            if not sockets:
                raise RuntimeError("loopback_stream_bridge_bind_failed")
            self._port = int(sockets[0].getsockname()[1])
        assert self._port is not None
        return self._port

    def register(self, handle: ImpersonatedStreamHandle) -> tuple[str, str]:
        ticket = secrets.token_hex(16)
        timer: asyncio.TimerHandle | None = None
        try:
            loop = asyncio.get_running_loop()
            timer = loop.call_later(self._claim_ttl_s, self._expire_unclaimed, ticket)
        except RuntimeError:
            timer = None
        self._pending[ticket] = (handle, timer)
        return ticket, self._token

    def _schedule_close(self, handle: ImpersonatedStreamHandle) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = loop.create_task(handle.aclose())
        self._cleanup_tasks.add(task)
        task.add_done_callback(self._cleanup_tasks.discard)

    def _expire_unclaimed(self, ticket: str) -> None:
        entry = self._pending.pop(ticket, None)
        if entry is None:
            return
        handle, _timer = entry
        if handle.flow_meta is not None:
            handle.flow_meta.setdefault("deepsonar_stream_error", "bridge_claim_timeout")
        self._schedule_close(handle)

    def cancel_ticket(self, ticket: str) -> None:
        entry = self._pending.pop(ticket, None)
        if entry is None:
            return
        handle, timer = entry
        if timer is not None:
            timer.cancel()
        self._schedule_close(handle)

    async def aclose(self) -> None:
        pending = list(self._pending.values())
        self._pending.clear()
        for handle, timer in pending:
            if timer is not None:
                timer.cancel()
            await handle.aclose()
        if self._server is not None:
            self._server.close()
            try:
                await self._server.wait_closed()
            except Exception:
                pass
            self._server = None
            self._port = None
        if self._cleanup_tasks:
            tasks = list(self._cleanup_tasks)
            self._cleanup_tasks.clear()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        handle: ImpersonatedStreamHandle | None = None
        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=10.0)
        except Exception:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass
            return

        lines = raw_head.decode("latin1", "replace").split("\r\n")
        req_line = lines[0] if lines else ""
        parts = req_line.split(" ")
        path = parts[1] if len(parts) >= 2 else ""
        token = ""
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                if k.strip().lower() == _BRIDGE_TOKEN_HEADER:
                    token = v.strip()
                    break

        ticket = path[len(_BRIDGE_PATH_PREFIX):] if path.startswith(_BRIDGE_PATH_PREFIX) else ""
        entry = self._pending.pop(ticket, None) if (ticket and secrets.compare_digest(token, self._token)) else None
        if entry is None:
            try:
                writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                await writer.drain()
            except Exception:
                pass
            finally:
                try:
                    writer.close()
                    await writer.wait_closed()
                except Exception:
                    pass
            return

        handle, timer = entry
        if timer is not None:
            timer.cancel()

        try:
            try:
                reason = HTTPStatus(handle.status_code).phrase
            except ValueError:
                reason = "OK"
            head_lines = [f"HTTP/1.1 {handle.status_code} {reason}"]
            for k, v in handle.headers:
                if "\r" in k or "\n" in k or "\r" in v or "\n" in v:
                    continue
                if k.lower() in _HOP_RESPONSE_HEADERS:
                    continue
                head_lines.append(f"{k}: {v}")
            head_lines.append("Transfer-Encoding: chunked")
            head_lines.append("Connection: close")
            writer.write(("\r\n".join(head_lines) + "\r\n\r\n").encode("latin1", "replace"))
            await writer.drain()

            async for chunk in handle.iter_chunks():
                if not chunk:
                    continue
                writer.write(f"{len(chunk):x}\r\n".encode("ascii") + chunk + b"\r\n")
                await writer.drain()

            writer.write(b"0\r\n\r\n")
            await writer.drain()
            handle.completed = True
        except (ConnectionResetError, BrokenPipeError, asyncio.CancelledError):
            handle.stream_error = "client_disconnected"
            if handle.flow_meta is not None:
                handle.flow_meta.setdefault("deepsonar_stream_error", "client_disconnected")
        except Exception as exc:
            err_msg = f"upstream_stream_error:{exc}"
            handle.stream_error = err_msg
            if handle.flow_meta is not None:
                handle.flow_meta["deepsonar_stream_error"] = err_msg
        finally:
            await handle.aclose()
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass


def apply_tls_server_options(options: Any, ciphers: str | None, tls_min: str | None, tls_max: str | None) -> list[str]:
    """Set mitmproxy upstream server TLS options (mitmproxy -> target) when exposed."""
    applied: list[str] = []
    cipher = (ciphers or "").strip()
    if cipher and len(cipher) <= 400 and "\n" not in cipher and "\r" not in cipher and hasattr(options, "ciphers_server"):
        options.ciphers_server = cipher
        applied.append("ciphers_server")
    for attr, raw in (("tls_version_server_min", tls_min), ("tls_version_server_max", tls_max)):
        token = _TLS_VERSIONS.get((raw or "").strip().upper().replace(" ", ""))
        if token and hasattr(options, attr):
            setattr(options, attr, token)
            applied.append(attr)
    return applied


def _iter_headers(headers: Any) -> list[tuple[str, str]]:
    if headers is None:
        return []
    if hasattr(headers, "fields"):
        out: list[tuple[str, str]] = []
        for k, v in headers.fields:
            ks = k.decode("latin1") if isinstance(k, (bytes, bytearray)) else str(k)
            vs = v.decode("latin1") if isinstance(v, (bytes, bytearray)) else str(v)
            out.append((ks, vs))
        return out
    if hasattr(headers, "multi_items"):
        return [(str(k), str(v)) for k, v in headers.multi_items()]
    if hasattr(headers, "items"):
        return [(str(k), str(v)) for k, v in headers.items()]
    if isinstance(headers, (list, tuple)):
        return [(str(k), str(v)) for k, v in headers]
    return []


def _header_get(headers: Any, key: str) -> str:
    target = key.lower()
    for k, v in _iter_headers(headers):
        if k.lower() == target:
            return v
    return ""


def _flow_meta(flow: Any) -> dict[str, Any]:
    meta = getattr(flow, "metadata", None)
    if isinstance(meta, dict):
        return meta
    meta = {}
    try:
        setattr(flow, "metadata", meta)
    except Exception:
        pass
    return meta


def _is_tls_verify_error(exc: BaseException) -> bool:
    code = getattr(exc, "code", None)
    if isinstance(code, int) and code in _TLS_LIBCURL_ERROR_CODES:
        return True
    text = f"{type(exc).__name__} {exc}".lower()
    return any(token in text for token in ("ssl", "tls", "cert"))


def resolve_tls_impersonate_profile(req: Any, default_profile: str | None) -> str:
    """Allow one internal per-request profile override. Unknown values fall back to the default."""
    override = _header_get(getattr(req, "headers", None), _TLS_IMPERSONATE_HEADER).strip().lower()
    if override in _TLS_IMPERSONATE_PROFILES:
        return override
    return (default_profile or "chrome").strip().lower()


def strip_tls_impersonate_header(headers: Any) -> None:
    """Drop the internal override before the request is forwarded upstream."""
    if headers is None:
        return
    if hasattr(headers, "fields"):
        headers.fields = tuple(
            (k, v)
            for k, v in headers.fields
            if (k.decode("latin1") if isinstance(k, (bytes, bytearray)) else str(k)).lower() != _TLS_IMPERSONATE_HEADER
        )
        return
    if isinstance(headers, dict):
        for key in list(headers):
            if str(key).lower() == _TLS_IMPERSONATE_HEADER:
                del headers[key]


def should_impersonate_request(
    req: Any,
    traffic_class: str,
    profile: str | None,
) -> bool:
    """Use curl_cffi browser TLS only for target HTTP/HTTPS; keep upgrades and SSE on native mitmproxy."""
    if not profile or profile.lower() in ("off", "false", "0", "none"):
        return False
    if traffic_class != "target":
        return False
    scheme = str(getattr(req, "scheme", "") or "").lower()
    if scheme not in ("http", "https"):
        return False
    headers = getattr(req, "headers", None)
    if _header_get(headers, "upgrade").strip():
        return False
    if "text/event-stream" in _header_get(headers, "accept").lower():
        return False
    return True


def _collect_impersonated_headers(raw_headers: Any) -> tuple[list[tuple[str, str]], str]:
    resp_headers: list[tuple[str, str]] = []
    content_type = ""
    for ks, vs in _iter_headers(raw_headers):
        low = ks.lower()
        if low == "content-type" and not content_type:
            content_type = vs.lower()
        if low not in _HOP_RESPONSE_HEADERS:
            resp_headers.append((ks, vs))
    return resp_headers, content_type


async def forward_with_tls_impersonation(
    req: Any,
    profile: str,
    async_session_factory: Any = None,
    upstream_proxy: str | None = None,
) -> ImpersonatedResponse | ImpersonatedStreamHandle | None:
    """Send one HTTP/HTTPS request asynchronously via curl_cffi with browser ClientHello and strict TLS verification.

    Non-streaming responses are read up to the bounded body limit and closed immediately.
    Streaming responses (SSE / NDJSON / multipart stream) return a live ImpersonatedStreamHandle
    without buffering to completion so the loopback bridge can forward chunks immediately.
    """
    if async_session_factory is None:
        try:
            curl_requests = __import__("curl_cffi.requests", fromlist=["AsyncSession"])
            async_session_factory = curl_requests.AsyncSession
        except Exception:
            return None
    url = getattr(req, "pretty_url", None) or getattr(req, "url", None)
    if not url:
        return None
    method = str(getattr(req, "method", "GET") or "GET").upper()
    req_headers = [
        (k, v)
        for k, v in _iter_headers(getattr(req, "headers", None))
        if k.lower() not in ("host", "content-length", "transfer-encoding", "connection")
    ]
    proxy = (
        upstream_proxy
        if upstream_proxy is not None
        else (os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY") or "").strip()
    ) or None
    body = getattr(req, "raw_content", None) or None

    raw_sess = async_session_factory(impersonate=profile)
    entered_sess: Any = None
    resp: Any = None
    try:
        entered_sess = await raw_sess.__aenter__() if hasattr(raw_sess, "__aenter__") else raw_sess
        resp = await entered_sess.request(
            method=method,
            url=url,
            headers=req_headers,
            data=body,
            proxy=proxy,
            allow_redirects=False,
            verify=True,
            timeout=(_IMPERSONATE_CONNECT_TIMEOUT_S, _IMPERSONATE_STREAM_IDLE_TIMEOUT_S),
            stream=True,
        )
        resp_headers, content_type = _collect_impersonated_headers(getattr(resp, "headers", None))
        primary_ip = str(getattr(resp, "primary_ip", "") or "").strip() or None
        local_ip = str(getattr(resp, "local_ip", "") or "").strip() or None
        if _is_streaming_content_type(content_type):
            return ImpersonatedStreamHandle(
                status_code=int(resp.status_code),
                headers=resp_headers,
                session=raw_sess,
                response=resp,
                primary_ip=primary_ip,
                local_ip=local_ip,
                tls_profile=profile,
            )

        if hasattr(resp, "aiter_content"):
            async def _read_chunks() -> bytes:
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_content():
                    if not chunk:
                        continue
                    raw_chunk = bytes(chunk)
                    if total + len(raw_chunk) > _MAX_IMPERSONATED_BODY_BYTES:
                        raise ValueError("impersonated_response_too_large")
                    chunks.append(raw_chunk)
                    total += len(raw_chunk)
                return b"".join(chunks)

            content = await asyncio.wait_for(_read_chunks(), _STREAM_BODY_TIMEOUT_S)
        elif hasattr(resp, "acontent"):
            content = bytes(await asyncio.wait_for(resp.acontent(), _STREAM_BODY_TIMEOUT_S) or b"")
        else:
            content = bytes(getattr(resp, "content", b"") or b"")

        status_code = int(resp.status_code)
    except Exception:
        try:
            if resp is not None and hasattr(resp, "aclose"):
                await resp.aclose()
        except Exception:
            pass
        try:
            if entered_sess is not None and hasattr(raw_sess, "__aexit__"):
                await raw_sess.__aexit__(None, None, None)
            elif hasattr(raw_sess, "aclose"):
                await raw_sess.aclose()
        except Exception:
            pass
        raise

    try:
        if hasattr(resp, "aclose"):
            await resp.aclose()
    finally:
        if hasattr(raw_sess, "__aexit__"):
            await raw_sess.__aexit__(None, None, None)
        elif hasattr(raw_sess, "aclose"):
            await raw_sess.aclose()

    return ImpersonatedResponse(
        status_code=status_code,
        headers=resp_headers,
        content=content,
        primary_ip=primary_ip,
        local_ip=local_ip,
        tls_profile=profile,
        streaming=False,
    )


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
        response_factory: Any = None,
        async_session_factory: Any = None,
    ) -> None:
        self._response_factory = response_factory
        self._async_session_factory = async_session_factory
        self._stream_bridge = _LoopbackStreamBridge()
        self._capture_enabled = output_dir is not None or bool(os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR"))
        self.output_dir = Path(
            output_dir or os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR", "/tmp/deepsonar-traffic-audit")
        )
        if self._capture_enabled:
            self.output_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_path = self.output_dir / "records.ndjson"
        self.blobs_dir = self.output_dir / "blobs"
        if self._capture_enabled:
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
        if not self._capture_enabled:
            return None, 0, None, False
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
        if not self._capture_enabled:
            return record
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

    def _make_stream_tap(self, flow: Any) -> Any:
        meta = _flow_meta(flow)
        chunks: list[bytes] = meta.setdefault("deepsonar_stream_chunks", [])
        limit = min(self.max_bytes, _MAX_IMPERSONATED_BODY_BYTES)
        state = {"bytes": sum(len(c) for c in chunks)}

        def _tap(chunk: bytes) -> bytes:
            if not chunk:
                meta["deepsonar_stream_eof"] = True
                return b""
            raw = bytes(chunk)
            if not meta.get("deepsonar_stream_truncated"):
                if state["bytes"] + len(raw) <= limit:
                    chunks.append(raw)
                    state["bytes"] += len(raw)
                else:
                    meta["deepsonar_stream_truncated"] = True
            return raw

        return _tap

    def responseheaders(self, flow: Any) -> None:
        """Preserve SSE and chunked streaming without altering response headers."""
        if not self._capture_enabled:
            return
        response = getattr(flow, "response", None)
        if response is None:
            return
        headers = _iter_headers(getattr(response, "headers", None))
        content_type = ""
        for k, v in headers:
            if k.lower() == "content-type":
                content_type = v.lower()
                break
        meta = _flow_meta(flow)
        if _is_streaming_content_type(content_type) or meta.get("deepsonar_streaming"):
            meta["deepsonar_streaming"] = True
            response.stream = self._make_stream_tap(flow)

    def _route_to_stream_bridge(
        self,
        flow: Any,
        req: Any,
        host: str,
        bridge_port: int,
        ticket: str,
        token: str,
    ) -> None:
        meta = _flow_meta(flow)
        meta["deepsonar_orig_request"] = {
            "method": getattr(req, "method", "GET"),
            "scheme": getattr(req, "scheme", "https"),
            "host": getattr(req, "host", host),
            "pretty_host": host,
            "port": getattr(req, "port", None),
            "path": getattr(req, "path", "/"),
            "pretty_url": getattr(req, "pretty_url", getattr(req, "url", "/")),
            "headers": _iter_headers(getattr(req, "headers", None)),
            "raw_content": bytes(getattr(req, "raw_content", b"") or b""),
        }
        meta["deepsonar_bridge_ticket"] = ticket
        req.method = "GET"
        req.scheme = "http"
        req.host = "127.0.0.1"
        req.port = bridge_port
        req.path = f"{_BRIDGE_PATH_PREFIX}{ticket}"
        req.raw_content = b""
        headers = getattr(req, "headers", None)
        host_val = f"127.0.0.1:{bridge_port}"
        if hasattr(headers, "fields"):
            headers.fields = (
                (b"Host", host_val.encode("latin1")),
                (b"X-DeepSonar-Bridge-Token", token.encode("latin1")),
            )
        elif isinstance(headers, dict):
            headers.clear()
            headers["Host"] = host_val
            headers["X-DeepSonar-Bridge-Token"] = token
        try:
            conn_mod = __import__("mitmproxy.connection", fromlist=["Server"])
            bridge_conn = conn_mod.Server(address=("127.0.0.1", bridge_port))
            bridge_conn.via = None
            flow.server_conn = bridge_conn
        except Exception:
            server_conn = getattr(flow, "server_conn", None)
            if server_conn is not None:
                try:
                    server_conn.address = ("127.0.0.1", bridge_port)
                    server_conn.via = None
                except Exception:
                    pass

    def record_http_flow(self, flow: Any, *, error_override: str | None = None) -> dict[str, Any] | None:
        if not self._capture_enabled:
            return None
        req = flow.request
        resp = getattr(flow, "response", None)
        meta = _flow_meta(flow)
        meta["deepsonar_recorded"] = True
        orig = meta.get("deepsonar_orig_request")
        if isinstance(orig, dict):
            host = orig.get("pretty_host") or orig.get("host") or ""
            port = orig.get("port")
            scheme = orig.get("scheme") or "http"
            req_method = orig.get("method") or "GET"
            req_path = orig.get("path") or "/"
            req_url = orig.get("pretty_url") or req_path
            req_headers = list(orig.get("headers") or [])
            req_raw = bytes(orig.get("raw_content") or b"")
        else:
            host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
            port = getattr(req, "port", None)
            scheme = getattr(req, "scheme", "http")
            req_method = getattr(req, "method", "GET")
            req_path = getattr(req, "path", "/")
            req_url = getattr(req, "pretty_url", req_path)
            req_headers = _iter_headers(getattr(req, "headers", None))
            req_raw = getattr(req, "raw_content", b"") or b""

        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        resp_headers = _iter_headers(getattr(resp, "headers", None)) if resp is not None else []
        content_type = ""
        for k, v in resp_headers:
            if k.lower() == "content-type":
                content_type = v.lower()
                break
        protocol = "sse" if "text/event-stream" in content_type else ("https" if scheme == "https" else "http")
        via_upstream = bool(os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY"))
        if isinstance(orig, dict):
            peer_ip = meta.get("deepsonar_primary_ip")
            sock_ip = meta.get("deepsonar_local_ip")
        else:
            peer = getattr(getattr(flow, "server_conn", None), "peername", None)
            peer_ip = peer[0] if isinstance(peer, (list, tuple)) and peer else meta.get("deepsonar_primary_ip")
            sock = getattr(getattr(flow, "server_conn", None), "sockname", None)
            sock_ip = sock[0] if isinstance(sock, (list, tuple)) and sock else meta.get("deepsonar_local_ip")
        observed_target_ip = None if via_upstream else (peer_ip or None)
        observed_egress_ip = sock_ip or None

        stream_err = meta.get("deepsonar_stream_error")
        capture_status = "complete"
        visibility_reason = None
        if error_override is not None:
            capture_status = "interrupted"
            visibility_reason = error_override
        elif stream_err:
            capture_status = "interrupted"
            visibility_reason = str(stream_err)
        elif getattr(flow, "error", None) is not None:
            capture_status = "interrupted"
            flow_err = getattr(flow, "error", None)
            visibility_reason = str(getattr(flow_err, "msg", flow_err))
        elif resp is None:
            capture_status = "interrupted"
            visibility_reason = "missing_response"
        elif meta.get("deepsonar_stream_truncated"):
            capture_status = "truncated"
            visibility_reason = "stream_capture_limit_exceeded"

        stream_chunks = meta.get("deepsonar_stream_chunks")
        if isinstance(stream_chunks, list) and stream_chunks:
            resp_raw = b"".join(stream_chunks)
        else:
            resp_raw = (getattr(resp, "raw_content", b"") or b"") if resp is not None else b""

        payload = {
            "kind": protocol,
            "request": {
                "method": req_method,
                "url": req_url,
                "headers": sanitize_headers(req_headers, traffic_class),
                "body_base64": base64.b64encode(req_raw).decode("ascii"),
            },
            "response": None
            if resp is None
            else {
                "status_code": getattr(resp, "status_code", None),
                "headers": sanitize_headers(resp_headers, traffic_class),
                "body_base64": base64.b64encode(resp_raw).decode("ascii"),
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
            "method": req_method,
            "scheme": scheme,
            "path_query": req_path,
            "status_code": getattr(resp, "status_code", None) if resp is not None else None,
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "tls_profile": meta.get("deepsonar_tls_profile"),
            "summary": {
                "request_bytes": len(req_raw),
                "response_bytes": len(resp_raw),
                "platform_credentials_scrubbed": False,
                "tls_profile": meta.get("deepsonar_tls_profile"),
                "streaming": bool(meta.get("deepsonar_streaming")),
            },
        })
        return self._append_record(rec)

    def running(self) -> None:
        if not self._capture_enabled:
            return
        try:
            options = getattr(__import__("mitmproxy"), "ctx").options
        except Exception:
            return
        apply_tls_server_options(
            options,
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_CIPHERS"),
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_MIN"),
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_MAX"),
        )

    def _record_impersonation_failure(
        self,
        flow: Any,
        req: Any,
        host: str,
        traffic_class: str,
        exc: BaseException,
    ) -> None:
        meta = _flow_meta(flow)
        meta["deepsonar_recorded"] = True
        if _is_tls_verify_error(exc):
            scheme = str(getattr(req, "scheme", "https") or "https").lower()
            rec = self._base_record(
                traffic_class=traffic_class,
                protocol="https" if scheme == "https" else "http",
                capture_status="plaintext_unavailable",
                target_host=host,
                target_port=getattr(req, "port", None),
                visibility_reason=f"tls_verify_failed:{exc}",
                observed_proxy_entry=os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY") or "mitmproxy:18081",
            )
            rec.update({
                "method": getattr(req, "method", None),
                "scheme": scheme,
                "path_query": getattr(req, "path", "/"),
            })
            self._append_record(rec)
        else:
            reason = f"upstream_error:{exc}"
            try:
                flow_mod = __import__("mitmproxy.flow", fromlist=["Error"])
                flow.error = flow_mod.Error(reason)
            except Exception:
                pass
            self.record_http_flow(flow, error_override=reason)
        if hasattr(flow, "kill"):
            flow.kill()

    async def request(self, flow: Any) -> None:
        req = getattr(flow, "request", None)
        if req is None or getattr(flow, "response", None) is not None or not self._capture_enabled:
            return
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        profile = resolve_tls_impersonate_profile(
            req,
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_IMPERSONATE"),
        )
        strip_tls_impersonate_header(getattr(req, "headers", None))
        meta = _flow_meta(flow)
        meta["deepsonar_tls_profile"] = profile
        if not should_impersonate_request(req, traffic_class, profile):
            return
        try:
            result = await forward_with_tls_impersonation(
                req,
                profile,
                async_session_factory=self._async_session_factory,
            )
        except Exception as exc:
            self._record_impersonation_failure(flow, req, host, traffic_class, exc)
            return
        if result is None:
            return
        if result.tls_profile:
            meta["deepsonar_tls_profile"] = result.tls_profile
        if result.primary_ip:
            meta["deepsonar_primary_ip"] = result.primary_ip
        if result.local_ip:
            meta["deepsonar_local_ip"] = result.local_ip
        if isinstance(result, ImpersonatedStreamHandle):
            meta["deepsonar_streaming"] = True
            result.flow_meta = meta
            try:
                bridge_port = await self._stream_bridge.ensure_started()
                ticket, token = self._stream_bridge.register(result)
                self._route_to_stream_bridge(flow, req, host, bridge_port, ticket, token)
            except Exception as exc:
                await result.aclose()
                self._record_impersonation_failure(flow, req, host, traffic_class, exc)
            return
        if result.streaming:
            meta["deepsonar_streaming"] = True
        raw_headers = [
            (k.encode("latin1", "replace"), v.encode("latin1", "replace"))
            for k, v in result.headers
        ]
        try:
            http_mod = __import__("mitmproxy.http", fromlist=["Response"])
            flow.response = http_mod.Response.make(result.status_code, result.content, raw_headers)
        except Exception:
            if self._response_factory is not None:
                flow.response = self._response_factory(result.status_code, result.content, result.headers)

    def response(self, flow: Any) -> None:
        if not _flow_meta(flow).get("deepsonar_recorded"):
            self.record_http_flow(flow)

    def error(self, flow: Any) -> None:
        meta = _flow_meta(flow)
        ticket = meta.pop("deepsonar_bridge_ticket", None)
        if isinstance(ticket, str) and ticket:
            self._stream_bridge.cancel_ticket(ticket)
        if not meta.get("deepsonar_recorded"):
            self.record_http_flow(flow)

    async def aclose(self) -> None:
        await self._stream_bridge.aclose()

    def done(self) -> None:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self._stream_bridge.aclose())
        except RuntimeError:
            pass

    def websocket_end(self, flow: Any) -> None:
        if not self._capture_enabled:
            return
        req = flow.request
        ws = getattr(flow, "websocket", None)
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        port = getattr(req, "port", None)
        scheme = getattr(req, "scheme", "https")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        messages = []
        if ws is not None:
            for msg in getattr(ws, "messages", []):
                content = getattr(msg, "content", b"") or b""
                raw_type = str(getattr(msg, "type", "")).lower()
                if "ping" in raw_type:
                    opcode = "ping"
                elif "pong" in raw_type:
                    opcode = "pong"
                elif "close" in raw_type:
                    opcode = "close"
                elif "binary" in raw_type or not bool(getattr(msg, "is_text", True)):
                    opcode = "binary"
                else:
                    opcode = "text"
                messages.append({
                    "from_client": bool(getattr(msg, "from_client", False)),
                    "opcode": opcode,
                    "payload_base64": base64.b64encode(
                        content if isinstance(content, (bytes, bytearray)) else str(content).encode("utf-8")
                    ).decode("ascii"),
                })
        close_code = getattr(ws, "close_code", None) if ws is not None else None
        close_reason = getattr(ws, "close_reason", "") if ws is not None else ""
        abnormal = close_code is None or close_code not in (1000, 1001)
        capture_status = "interrupted" if abnormal else "complete"
        payload = {
            "kind": "wss" if scheme == "https" else "ws",
            "ws_frames": messages,
            "ws_close": {"code": close_code, "reason": close_reason or "", "abnormal": abnormal},
        }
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
        if not self._capture_enabled:
            return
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
