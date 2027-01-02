"""Passive OpenSandbox mitmproxy transparent-mode addon for DeepSonar (#1484).

Strict invariants:
- Passive observation only: never mutates request/response headers, status, or body.
- Preserves streaming (SSE / chunked responses are streamed, never buffered to completion).
- Never disables upstream TLS verification.
- Every traffic class is recorded as captured. Headers, query strings, bodies, and
  WebSocket frames are not redacted.
- All traffic within the configured retention window is saved regardless of payload size;
  large request/response bodies spill to disk and stream directly to `/blobs` in O(1) RAM.
- Optional DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_CIPHERS / _MIN / _MAX configure
  mitmproxy's upstream server-side TLS options (ciphers_server / tls_version_server_*).
"""

from __future__ import annotations

import asyncio
import base64
from collections import deque
import errno
import hashlib
from http import HTTPStatus
import http.client
import json
import os
import re
import secrets
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable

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


_PLATFORM_CREDENTIAL_REDACTION = "[REDACTED_PLATFORM_CREDENTIAL]"
_PLATFORM_CREDENTIAL_REDACTION_BYTES = _PLATFORM_CREDENTIAL_REDACTION.encode("ascii")
_PLATFORM_CREDENTIAL_HEADERS = frozenset({
    "x-deepsonar-bridge-token",
    "x-deepsonar-job-token",
    "x-deepsonar-control-token",
    "x-deepsonar-ingest-token",
    "x-deepsonar-gateway-token",
    "x-deepsonar-token",
    "x-deepsonar-api-key",
})
_PLATFORM_CREDENTIAL_PATTERNS_TEXT = (
    re.compile(r"(?<![A-Za-z0-9_-])deepsonar_[a-z0-9]+_[0-9a-f]{8}_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])"),
    re.compile(r"(?<![A-Za-z0-9_-])deepsonar_user_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])"),
    re.compile(r"(?<![A-Za-z0-9_-])deepsonarjob_[0-9a-f]{8}_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])"),
    re.compile(r"(?<![A-Za-z0-9_-])ds_ta_[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])"),
    re.compile(r"(?<![A-Za-z0-9_-])ds_(?:job|gw|ctl|tok|api)_[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])"),
)
_PLATFORM_CREDENTIAL_PATTERNS_BYTES = tuple(
    re.compile(pattern.pattern.encode("ascii")) for pattern in _PLATFORM_CREDENTIAL_PATTERNS_TEXT
)


def _secret_variants(extra_secrets: frozenset[str] | tuple[str, ...]) -> list[str]:
    variants: list[str] = []
    seen: set[str] = set()
    for secret in extra_secrets:
        s = (secret or "").strip()
        if len(s) < 6:
            continue
        for cand in (s, urllib.parse.quote(s, safe=""), urllib.parse.quote_plus(s)):
            if cand and cand not in seen:
                seen.add(cand)
                variants.append(cand)
    variants.sort(key=len, reverse=True)
    return variants


def scrub_platform_credentials_text(
    text: str,
    extra_secrets: frozenset[str] | tuple[str, ...] = (),
) -> tuple[str, bool]:
    if not text:
        return text, False
    out = text
    for variant in _secret_variants(extra_secrets):
        if variant in out:
            out = out.replace(variant, _PLATFORM_CREDENTIAL_REDACTION)
    for pattern in _PLATFORM_CREDENTIAL_PATTERNS_TEXT:
        out = pattern.sub(_PLATFORM_CREDENTIAL_REDACTION, out)
    return out, out != text


def scrub_platform_credentials_bytes(
    raw: bytes,
    extra_secrets: frozenset[str] | tuple[str, ...] = (),
) -> tuple[bytes, bool]:
    if not raw:
        return raw, False
    out = raw
    for variant in _secret_variants(extra_secrets):
        vb = variant.encode("utf-8", errors="ignore")
        if vb and vb in out:
            out = out.replace(vb, _PLATFORM_CREDENTIAL_REDACTION_BYTES)
    for pattern in _PLATFORM_CREDENTIAL_PATTERNS_BYTES:
        out = pattern.sub(_PLATFORM_CREDENTIAL_REDACTION_BYTES, out)
    return out, out != raw


def scrub_platform_credentials_from_request(
    *,
    url: str,
    path: str,
    headers: list[tuple[str, str]],
    body: bytes,
    extra_secrets: frozenset[str] | tuple[str, ...] = (),
) -> tuple[str, str, list[tuple[str, str]], bytes, bool]:
    scrubbed_url, url_hit = scrub_platform_credentials_text(url, extra_secrets)
    scrubbed_path, path_hit = scrub_platform_credentials_text(path, extra_secrets)
    scrubbed_headers: list[tuple[str, str]] = []
    header_hit = False
    for k, v in headers:
        if k.strip().lower() in _PLATFORM_CREDENTIAL_HEADERS:
            scrubbed_headers.append((k, _PLATFORM_CREDENTIAL_REDACTION))
            header_hit = True
            continue
        clean_v, hit = scrub_platform_credentials_text(v, extra_secrets)
        if hit:
            header_hit = True
        scrubbed_headers.append((k, clean_v))
    scrubbed_body, body_hit = scrub_platform_credentials_bytes(body, extra_secrets)
    return scrubbed_url, scrubbed_path, scrubbed_headers, scrubbed_body, (
        url_hit or path_hit or header_hit or body_hit
    )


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

_TLS_CERT_VERIFY_LIBCURL_ERROR_CODES = frozenset({51, 58, 60, 77, 83, 90, 91})
_TLS_HANDSHAKE_LIBCURL_ERROR_CODES = frozenset({35, 53, 54, 59, 64, 66, 80, 82})
_TLS_TIMEOUT_LIBCURL_ERROR_CODES = frozenset({28})
_TLS_LIBCURL_ERROR_CODES = _TLS_CERT_VERIFY_LIBCURL_ERROR_CODES | _TLS_HANDSHAKE_LIBCURL_ERROR_CODES
_LIBCURL_CODE_RE = re.compile(r"\bcurl:\s*\((\d+)\)", re.IGNORECASE)
_TLS_IMPERSONATE_HEADER = "x-deepsonar-tls-impersonate"
_TLS_JA3_HEADER = "x-deepsonar-tls-ja3"
_TLS_AKAMAI_HEADER = "x-deepsonar-tls-akamai"
_TLS_EXTRA_FP_HEADER = "x-deepsonar-tls-extra-fp"
_TLS_CONTROL_HEADERS = frozenset({
    _TLS_IMPERSONATE_HEADER,
    _TLS_JA3_HEADER,
    _TLS_AKAMAI_HEADER,
    _TLS_EXTRA_FP_HEADER,
})
_TLS_IMPERSONATE_DISABLE_TOKENS = frozenset({"off", "false", "0", "none"})
_TLS_IMPERSONATE_PROFILES = frozenset({
    # Rolling aliases
    "chrome",
    "firefox",
    "edge",
    "safari",
    "safari_ios",
    "safari_beta",
    "safari_ios_beta",
    "chrome_android",
    "tor",
    # Chrome pinned versions (curl_cffi 0.17.1)
    "chrome99",
    "chrome100",
    "chrome101",
    "chrome104",
    "chrome107",
    "chrome110",
    "chrome116",
    "chrome119",
    "chrome120",
    "chrome123",
    "chrome124",
    "chrome131",
    "chrome133a",
    "chrome136",
    "chrome142",
    "chrome145",
    "chrome146",
    "chrome150",
    "chrome151",
    "chrome151_macos",
    "chrome152",
    "chrome152_macos",
    "chrome154",
    "chrome99_android",
    "chrome131_android",
    # Firefox pinned versions
    "firefox133",
    "firefox135",
    "firefox144",
    "firefox147",
    "firefox153",
    "firefox154",
    "firefox155",
    "firefox160",
    # Safari pinned versions & legacy aliases
    "safari153",
    "safari155",
    "safari170",
    "safari172_ios",
    "safari180",
    "safari180_ios",
    "safari184",
    "safari184_ios",
    "safari260",
    "safari2601",
    "safari260_ios",
    "safari270",
    "safari270_ios",
    "safari15_3",
    "safari15_5",
    "safari17_0",
    "safari17_2_ios",
    "safari18_0",
    "safari18_0_ios",
    "safari18_4",
    "safari18_4_ios",
    # Edge & Tor pinned versions
    "edge99",
    "edge101",
    "tor145",
    # Explicit disable tokens
    "off",
    "false",
    "0",
    "none",
})
_TLS_JA3_MAX_LEN = 2048
_TLS_AKAMAI_MAX_LEN = 1024
_TLS_EXTRA_FP_MAX_LEN = 4096
_TLS_JA3_FIELD_RE = re.compile(r"^(?:\d+(?:-\d+)*)?$")
_TLS_ALLOWED_EXTRA_FP_KEYS = frozenset({
    "tls_min_version",
    "tls_grease",
    "tls_grease_sigalgs",
    "tls_permute_extensions",
    "tls_cert_compression",
    "tls_signature_algorithms",
    "tls_delegated_credential",
    "tls_record_size_limit",
    "http2_stream_weight",
    "http2_stream_exclusive",
    "http2_no_priority",
    "header_order",
    "split_cookies",
    "form_boundary",
    "http3_sig_hash_algs",
    "http3_tls_extension_order",
    "quic_initial_packet_number",
})
_STREAM_BODY_TIMEOUT_S = 30
_IMPERSONATE_CONNECT_TIMEOUT_S = 30
_IMPERSONATE_STREAM_IDLE_TIMEOUT_S = 300
_IMPERSONATE_HANDSHAKE_RETRY_DELAYS_S = (0.15, 0.4)
_IMPERSONATE_POOL_MAX_IDLE = 8
_MAX_IMPERSONATED_BODY_BYTES = 16 * 1024 * 1024
_BRIDGE_TOKEN_HEADER = "x-deepsonar-bridge-token"
_BRIDGE_PATH_PREFIX = "/_deepsonar_stream/"
_BRIDGE_CLAIM_TTL_S = 15.0
_INTERNAL_INGEST_PATH_PREFIX = "/internal/traffic-audit/v1/"
_DEFAULT_SIDECAR_CONFIG_PATH = "/run/deepsonar-traffic-audit/ingest.json"
_DEFAULT_STREAM_LARGE_BODIES = "16m"
_STREAM_LARGE_BODIES_RE = re.compile(r"^([1-9]\d*)([kmg]?)$", re.IGNORECASE)
_SHIPPER_MAX_QUEUE = 10000
_SHIPPER_MAX_QUEUE_BYTES = 32 * 1024 * 1024
_SHIPPER_BATCH_SIZE = 20
_SHIPPER_MAX_BATCH_BYTES = 4 * 1024 * 1024
_SHIPPER_MAX_RECORD_BYTES = 22 * 1024 * 1024
_SHIPPER_SPLIT_RETRY_MIN_BYTES = 256 * 1024
_SHIPPER_WRITE_CHUNK_BYTES = 64 * 1024
_SHIPPER_MAX_BATCH_REQUEUES = 3
_SHIPPER_POLL_INTERVAL_S = 0.2
_SHIPPER_HTTP_TIMEOUT_S = 30.0
_SHIPPER_BLOB_UPLOAD_TIMEOUT_S = 120.0
_SHIPPER_RETRY_DELAYS_S = (0.1, 0.3, 0.7)
_BLOB_SPILL_THRESHOLD_BYTES = 1 * 1024 * 1024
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
        prefix_chunks: list[bytes] | None = None,
        chunk_iter: Any = None,
    ) -> None:
        self.status_code = status_code
        self.headers = headers
        self._session = session
        self._response = response
        self._prefix_chunks = list(prefix_chunks or ())
        self._chunk_iter = chunk_iter
        self.primary_ip = primary_ip
        self.local_ip = local_ip
        self.tls_profile = tls_profile
        self.streaming = True
        self.closed = False
        self.completed = False
        self.stream_error: str | None = None
        self.flow_meta: dict[str, Any] | None = None

    async def iter_chunks(self):
        for chunk in self._prefix_chunks:
            if chunk:
                yield bytes(chunk)
        if self._chunk_iter is not None:
            async for chunk in self._chunk_iter:
                if chunk:
                    yield bytes(chunk)
            return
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
            if self._chunk_iter is not None and hasattr(self._chunk_iter, "aclose"):
                await self._chunk_iter.aclose()
        except Exception:
            pass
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


def normalize_stream_large_bodies(raw: str | None) -> str:
    """Validate mitmproxy stream_large_bodies size spec (e.g. '16m', '512k') with safe fallback."""
    text = (raw or "").strip().lower()
    if text and len(text) <= 16 and _STREAM_LARGE_BODIES_RE.match(text):
        return text
    return _DEFAULT_STREAM_LARGE_BODIES


def parse_size_bytes(raw: str | None, default_bytes: int) -> int:
    """Parse a positive byte/size string like '16m', '256k', '1g', or integer bytes."""
    text = (raw or "").strip().lower()
    match = _STREAM_LARGE_BODIES_RE.match(text) if text and len(text) <= 20 else None
    if not match:
        return default_bytes
    value = int(match.group(1))
    unit = match.group(2)
    scale = {"": 1, "k": 1024, "m": 1024 * 1024, "g": 1024 * 1024 * 1024}[unit]
    return max(1024, value * scale)


def apply_stream_large_bodies_option(options: Any, raw: str | None) -> str | None:
    """Configure mitmproxy stream_large_bodies so large HTTP payloads stream without OOMing."""
    if not hasattr(options, "stream_large_bodies"):
        return None
    spec = normalize_stream_large_bodies(raw)
    options.stream_large_bodies = spec
    return spec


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


def _extract_libcurl_code(exc_or_text: BaseException | str) -> int | None:
    if isinstance(exc_or_text, BaseException):
        code = getattr(exc_or_text, "code", None)
        if isinstance(code, int):
            return code
    m = _LIBCURL_CODE_RE.search(str(exc_or_text))
    if m:
        try:
            return int(m.group(1))
        except ValueError:
            return None
    return None


def classify_tls_failure(exc_or_text: BaseException | str) -> tuple[str, str]:
    """Classify TLS/impersonation failures into (reason_prefix, capture_status).

    Distinguishes genuine certificate verification failures (curl 60/51/77/...) from
    TLS handshake resets/IO drops (curl 35 / SSL_ERROR_SYSCALL) and TLS timeouts (curl 28).
    """
    code = _extract_libcurl_code(exc_or_text)
    text = (
        f"{type(exc_or_text).__name__} {exc_or_text}"
        if isinstance(exc_or_text, BaseException)
        else str(exc_or_text)
    ).lower()
    if code in _TLS_CERT_VERIFY_LIBCURL_ERROR_CODES:
        return ("tls_verify_failed", "plaintext_unavailable")
    if code in _TLS_HANDSHAKE_LIBCURL_ERROR_CODES:
        return ("tls_handshake_failed", "interrupted")
    if code in _TLS_TIMEOUT_LIBCURL_ERROR_CODES:
        if "ssl" in text or "tls" in text or "handshake" in text:
            return ("tls_handshake_timeout", "interrupted")
        return ("upstream_error", "interrupted")
    cert_tokens = (
        "certificate",
        "cert_invalid",
        "cert_revoked",
        "cert_untrusted",
        "verify failed",
        "self signed",
        "self-signed",
        "x509",
        "unknown ca",
        "local issuer",
        "hostname mismatch",
        "bad_certificate",
    )
    if any(token in text for token in cert_tokens):
        return ("tls_verify_failed", "plaintext_unavailable")
    if ("ssl" in text or "tls" in text or "handshake" in text) and ("timeout" in text or "timed out" in text):
        return ("tls_handshake_timeout", "interrupted")
    handshake_tokens = (
        "ssl_connect",
        "ssl_error_syscall",
        "tls handshake",
        "handshake",
        "connection closed",
        "connection reset",
        "eof occurred in violation of protocol",
    )
    if any(token in text for token in handshake_tokens):
        return ("tls_handshake_failed", "interrupted")
    return ("upstream_error", "interrupted")


def _is_tls_verify_error(exc: BaseException) -> bool:
    prefix, _status = classify_tls_failure(exc)
    return prefix == "tls_verify_failed"


def _is_retryable_tls_handshake_error(exc: BaseException) -> bool:
    """Retry only transient SSL_connect IO failures where zero HTTP bytes were transmitted."""
    code = _extract_libcurl_code(exc)
    if code == 35:
        return True
    text = str(exc).lower()
    return "ssl_connect" in text and any(
        token in text for token in ("ssl_error_syscall", "connection reset", "connection closed", "eof")
    )


def _is_supported_tls_profile(candidate: str) -> bool:
    if not candidate:
        return False
    if candidate in _TLS_IMPERSONATE_PROFILES:
        return True
    try:
        imp_mod = __import__("curl_cffi.requests.impersonate", fromlist=["BrowserType", "REAL_TARGET_MAP"])
        real_map = getattr(imp_mod, "REAL_TARGET_MAP", None)
        if isinstance(real_map, dict) and candidate in real_map:
            return True
        browser_type = getattr(imp_mod, "BrowserType", None)
        if browser_type is not None and any(getattr(m, "value", None) == candidate for m in browser_type):
            return True
    except Exception:
        pass
    return False


def resolve_tls_impersonate_profile(req: Any, default_profile: str | None) -> str:
    """Allow one internal per-request profile override. Unknown values fall back to the default."""
    override = _header_get(getattr(req, "headers", None), _TLS_IMPERSONATE_HEADER).strip().lower()
    if _is_supported_tls_profile(override):
        return override
    return (default_profile or "chrome").strip().lower()


def _is_printable_ascii(text: str) -> bool:
    return all(0x20 <= ord(ch) <= 0x7E for ch in text)


def resolve_tls_fingerprint_controls(
    req: Any,
    default_profile: str | None,
) -> dict[str, Any]:
    """Parse per-request browser impersonation and optional custom JA3/Akamai/Extra-FP overrides."""
    headers = getattr(req, "headers", None)
    raw_impersonate = _header_get(headers, _TLS_IMPERSONATE_HEADER).strip().lower()
    raw_ja3 = _header_get(headers, _TLS_JA3_HEADER).strip()
    raw_akamai = _header_get(headers, _TLS_AKAMAI_HEADER).strip()
    raw_extra_fp = _header_get(headers, _TLS_EXTRA_FP_HEADER).strip()

    explicit_profile = raw_impersonate if _is_supported_tls_profile(raw_impersonate) else None
    has_custom_fp = bool(raw_ja3 or raw_akamai or raw_extra_fp)

    if explicit_profile in _TLS_IMPERSONATE_DISABLE_TOKENS and has_custom_fp:
        return {
            "profile": explicit_profile,
            "ja3": None,
            "akamai": None,
            "extra_fp": None,
            "error": {
                "code": "CONFLICTING_TLS_HEADERS",
                "header": _TLS_IMPERSONATE_HEADER,
                "reason": "cannot disable TLS impersonation while supplying custom JA3/Akamai/Extra-FP headers",
                "expected_format": "omit X-DeepSonar-TLS-Impersonate or set a browser profile when using custom TLS headers",
                "next_step": "remove X-DeepSonar-TLS-Impersonate: off or remove custom TLS fingerprint headers and retry",
            },
        }

    ja3: str | None = None
    if raw_ja3:
        if len(raw_ja3) > _TLS_JA3_MAX_LEN or not _is_printable_ascii(raw_ja3):
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_JA3",
                    "header": _TLS_JA3_HEADER,
                    "reason": f"JA3 string must be printable ASCII up to {_TLS_JA3_MAX_LEN} bytes",
                    "expected_format": "771,<ciphers>,<extensions>,<curves>,<ec_point_formats>",
                    "next_step": "pass a valid 5-field numeric JA3 string starting with 771 and retry",
                },
            }
        parts = raw_ja3.split(",")
        if (
            len(parts) != 5
            or parts[0] != "771"
            or not parts[1]
            or not all(_TLS_JA3_FIELD_RE.match(p) for p in parts[1:])
        ):
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_JA3",
                    "header": _TLS_JA3_HEADER,
                    "reason": "JA3 must have 5 comma-separated numeric/dash fields starting with TLS 1.2 (771) and non-empty ciphers",
                    "expected_format": "771,<ciphers>,<extensions>,<curves>,<ec_point_formats>",
                    "next_step": "fix the 5 JA3 fields (e.g. 771,4865-4866-4867-49195-49199,0-23-65281-10-11-35-16-5-13-18-51-45-43-27-21,29-23-24,0) and retry",
                },
            }
        ja3 = raw_ja3

    akamai: str | None = None
    if raw_akamai:
        parts = raw_akamai.split("|")
        if (
            len(raw_akamai) > _TLS_AKAMAI_MAX_LEN
            or not _is_printable_ascii(raw_akamai)
            or len(parts) != 4
            or not all(p.strip() for p in parts)
        ):
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_AKAMAI",
                    "header": _TLS_AKAMAI_HEADER,
                    "reason": f"Akamai HTTP/2 fingerprint must be printable ASCII (<= {_TLS_AKAMAI_MAX_LEN} bytes) with 4 non-empty '|'-separated fields",
                    "expected_format": "<settings>|<window_update>|<priorities>|<pseudo_header_order>",
                    "next_step": "fix the 4 '|'-separated Akamai fields (e.g. 1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p) and retry",
                },
            }
        akamai = raw_akamai

    extra_fp: dict[str, Any] | None = None
    if raw_extra_fp:
        if len(raw_extra_fp) > _TLS_EXTRA_FP_MAX_LEN:
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_EXTRA_FP",
                    "header": _TLS_EXTRA_FP_HEADER,
                    "reason": f"Extra-FP JSON exceeds {_TLS_EXTRA_FP_MAX_LEN} bytes",
                    "expected_format": "JSON object with allowlisted curl_cffi ExtraFpDict keys",
                    "next_step": "shrink X-DeepSonar-TLS-Extra-FP JSON and retry",
                },
            }
        try:
            parsed_extra = json.loads(raw_extra_fp)
        except Exception as exc:
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_EXTRA_FP",
                    "header": _TLS_EXTRA_FP_HEADER,
                    "reason": f"invalid JSON in {_TLS_EXTRA_FP_HEADER}: {exc}",
                    "expected_format": "JSON object with allowlisted curl_cffi ExtraFpDict keys",
                    "next_step": "provide valid JSON in X-DeepSonar-TLS-Extra-FP and retry",
                },
            }
        if not isinstance(parsed_extra, dict) or not parsed_extra:
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_EXTRA_FP",
                    "header": _TLS_EXTRA_FP_HEADER,
                    "reason": "X-DeepSonar-TLS-Extra-FP must be a non-empty JSON object",
                    "expected_format": "JSON object with allowlisted curl_cffi ExtraFpDict keys",
                    "next_step": "provide a JSON object (e.g. {\"tls_grease\": true}) and retry",
                },
            }
        disallowed = sorted(str(k) for k in parsed_extra if k not in _TLS_ALLOWED_EXTRA_FP_KEYS)
        if disallowed:
            return {
                "profile": None,
                "ja3": None,
                "akamai": None,
                "extra_fp": None,
                "error": {
                    "code": "INVALID_TLS_EXTRA_FP",
                    "header": _TLS_EXTRA_FP_HEADER,
                    "reason": f"unsupported Extra-FP keys: {', '.join(disallowed)}",
                    "expected_format": f"allowlisted keys: {', '.join(sorted(_TLS_ALLOWED_EXTRA_FP_KEYS))}",
                    "next_step": "remove unsupported keys from X-DeepSonar-TLS-Extra-FP and retry",
                },
            }
        extra_fp = parsed_extra

    if has_custom_fp and explicit_profile is None:
        # Pure custom JA3/Akamai/Extra-FP without an explicit browser profile: avoid default chrome conflict.
        profile: str | None = None
    else:
        profile = resolve_tls_impersonate_profile(req, default_profile)

    return {
        "profile": profile,
        "ja3": ja3,
        "akamai": akamai,
        "extra_fp": extra_fp,
        "error": None,
    }


def strip_tls_impersonate_header(headers: Any) -> None:
    """Drop all internal TLS fingerprint control headers before forwarding upstream."""
    if headers is None:
        return
    if hasattr(headers, "fields"):
        headers.fields = tuple(
            (k, v)
            for k, v in headers.fields
            if (k.decode("latin1") if isinstance(k, (bytes, bytearray)) else str(k)).lower() not in _TLS_CONTROL_HEADERS
        )
        return
    if isinstance(headers, dict):
        for key in list(headers):
            if str(key).lower() in _TLS_CONTROL_HEADERS:
                del headers[key]


def should_impersonate_request(
    req: Any,
    traffic_class: str,
    profile: str | None,
    *,
    has_custom_fp: bool = False,
) -> bool:
    """Use curl_cffi browser TLS only for target HTTPS; keep plain HTTP, upgrades, and SSE on native mitmproxy."""
    if profile and profile.lower() in _TLS_IMPERSONATE_DISABLE_TOKENS:
        return False
    if not profile and not has_custom_fp:
        return False
    if traffic_class != "target":
        return False
    scheme = str(getattr(req, "scheme", "") or "").lower()
    if scheme != "https":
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


async def _close_async_session(raw_sess: Any) -> None:
    if raw_sess is None:
        return
    try:
        if hasattr(raw_sess, "__aexit__"):
            await raw_sess.__aexit__(None, None, None)
        elif hasattr(raw_sess, "aclose"):
            await raw_sess.aclose()
        elif hasattr(raw_sess, "close"):
            raw_sess.close()
    except Exception:
        pass


def _parse_content_length(raw_headers: Any) -> int | None:
    raw = _header_get(raw_headers, "content-length").strip()
    if not raw:
        return None
    try:
        parsed = int(raw)
    except ValueError:
        return None
    return parsed if parsed >= 0 else None


def _clear_session_cookies(entered_sess: Any) -> None:
    cookies = getattr(entered_sess, "cookies", None)
    if cookies is not None and hasattr(cookies, "clear"):
        try:
            cookies.clear()
        except Exception:
            pass


def _checkout_pooled_session(
    session_pool: dict[tuple[int, str, str | None], Any] | None,
    pool_key: tuple[int, str, str | None],
) -> tuple[Any, Any] | None:
    if session_pool is None:
        return None
    bucket = session_pool.get(pool_key)
    if bucket is None:
        return None
    if isinstance(bucket, deque):
        if not bucket:
            session_pool.pop(pool_key, None)
            return None
        pair = bucket.popleft()
        if not bucket:
            session_pool.pop(pool_key, None)
        return pair
    if isinstance(bucket, tuple) and len(bucket) == 2:
        session_pool.pop(pool_key, None)
        return bucket
    session_pool.pop(pool_key, None)
    return None


def _checkin_pooled_session(
    session_pool: dict[tuple[int, str, str | None], Any] | None,
    pool_key: tuple[int, str, str | None],
    raw_sess: Any,
    entered_sess: Any,
) -> bool:
    if session_pool is None:
        return False
    _clear_session_cookies(entered_sess)
    bucket = session_pool.get(pool_key)
    if not isinstance(bucket, deque):
        bucket = deque([bucket]) if isinstance(bucket, tuple) and len(bucket) == 2 else deque()
        session_pool[pool_key] = bucket
    if len(bucket) >= _IMPERSONATE_POOL_MAX_IDLE:
        return False
    bucket.append((raw_sess, entered_sess))
    return True


async def forward_with_tls_impersonation(
    req: Any,
    profile: str | None,
    async_session_factory: Any = None,
    upstream_proxy: str | None = None,
    *,
    session_pool: dict[tuple[int, str, str | None], Any] | None = None,
    handshake_retry_delays_s: tuple[float, ...] = _IMPERSONATE_HANDSHAKE_RETRY_DELAYS_S,
    stream_large_body_bytes: int | None = None,
    ja3: str | None = None,
    akamai: str | None = None,
    extra_fp: dict[str, Any] | None = None,
) -> ImpersonatedResponse | ImpersonatedStreamHandle | None:
    """Send one HTTP/HTTPS request asynchronously via curl_cffi with browser ClientHello and strict TLS verification.

    Non-streaming responses check out an exclusive AsyncSession from session_pool (for keep-alive /
    HTTP/2 / TLS resumption) and clear its cookie jar before returning it so concurrent requests never
    close each other's session or bleed cookies. Custom JA3/Akamai/Extra-FP requests use a dedicated
    ephemeral AsyncSession (never pooled) to avoid fingerprint bleed and unbounded pool growth.
    Streaming and oversized chunked responses detach session ownership into ImpersonatedStreamHandle.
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

    has_custom_fp = bool(ja3 or akamai or extra_fp)
    effective_pool = None if has_custom_fp else session_pool
    effective_profile_label = profile or ("custom" if has_custom_fp else "chrome")
    loop_key = id(asyncio.get_running_loop())
    pool_key = (loop_key, effective_profile_label, proxy)
    max_attempts = len(handshake_retry_delays_s) + 1
    stream_threshold = (
        min(max(1024, int(stream_large_body_bytes)), _MAX_IMPERSONATED_BODY_BYTES)
        if stream_large_body_bytes is not None
        else _MAX_IMPERSONATED_BODY_BYTES
    )

    for attempt in range(max_attempts):
        checked_out = _checkout_pooled_session(effective_pool, pool_key)
        if checked_out is not None:
            raw_sess, entered_sess = checked_out
        else:
            sess_kwargs: dict[str, Any] = {}
            if profile:
                sess_kwargs["impersonate"] = profile
            if ja3:
                sess_kwargs["ja3"] = ja3
            if akamai:
                sess_kwargs["akamai"] = akamai
            if extra_fp:
                sess_kwargs["extra_fp"] = extra_fp
            raw_sess = async_session_factory(**sess_kwargs)
            entered_sess = await raw_sess.__aenter__() if hasattr(raw_sess, "__aenter__") else raw_sess

        resp: Any = None
        chunk_iter: Any = None
        try:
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
            resp_raw_headers = getattr(resp, "headers", None)
            resp_headers, content_type = _collect_impersonated_headers(resp_raw_headers)
            content_length = _parse_content_length(resp_raw_headers)
            primary_ip = str(getattr(resp, "primary_ip", "") or "").strip() or None
            local_ip = str(getattr(resp, "local_ip", "") or "").strip() or None
            is_large_stream = (
                stream_large_body_bytes is not None
                and content_length is not None
                and content_length >= stream_large_body_bytes
            )
            if _is_streaming_content_type(content_type) or is_large_stream:
                # Session is already checked out exclusively; hand ownership directly to the handle.
                return ImpersonatedStreamHandle(
                    status_code=int(resp.status_code),
                    headers=resp_headers,
                    session=raw_sess,
                    response=resp,
                    primary_ip=primary_ip,
                    local_ip=local_ip,
                    tls_profile=effective_profile_label,
                )

            if hasattr(resp, "aiter_content"):
                chunk_iter = resp.aiter_content().__aiter__()
                chunks: list[bytes] = []
                total = 0
                loop = asyncio.get_running_loop()
                deadline = loop.time() + _STREAM_BODY_TIMEOUT_S
                while True:
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        raise asyncio.TimeoutError("impersonated_body_timeout")
                    try:
                        chunk = await asyncio.wait_for(chunk_iter.__anext__(), remaining)
                    except StopAsyncIteration:
                        break
                    if not chunk:
                        continue
                    raw_chunk = bytes(chunk)
                    if total + len(raw_chunk) > stream_threshold:
                        # Seamless promotion for large chunked responses without Content-Length:
                        # keep already-read prefix bytes + live iterator and stream via loopback bridge.
                        chunks.append(raw_chunk)
                        return ImpersonatedStreamHandle(
                            status_code=int(resp.status_code),
                            headers=resp_headers,
                            session=raw_sess,
                            response=resp,
                            primary_ip=primary_ip,
                            local_ip=local_ip,
                            tls_profile=effective_profile_label,
                            prefix_chunks=chunks,
                            chunk_iter=chunk_iter,
                        )
                    chunks.append(raw_chunk)
                    total += len(raw_chunk)
                content = b"".join(chunks)
            elif hasattr(resp, "acontent"):
                content = bytes(await asyncio.wait_for(resp.acontent(), _STREAM_BODY_TIMEOUT_S) or b"")
            else:
                content = bytes(getattr(resp, "content", b"") or b"")

            status_code = int(resp.status_code)
        except Exception as exc:
            try:
                if chunk_iter is not None and hasattr(chunk_iter, "aclose"):
                    await chunk_iter.aclose()
            except Exception:
                pass
            try:
                if resp is not None and hasattr(resp, "aclose"):
                    await resp.aclose()
            except Exception:
                pass
            await _close_async_session(raw_sess)
            if resp is None and attempt < len(handshake_retry_delays_s) and _is_retryable_tls_handshake_error(exc):
                delay = handshake_retry_delays_s[attempt]
                if delay > 0:
                    await asyncio.sleep(delay)
                continue
            raise

        try:
            if hasattr(resp, "aclose"):
                await resp.aclose()
        finally:
            if not _checkin_pooled_session(effective_pool, pool_key, raw_sess, entered_sess):
                await _close_async_session(raw_sess)

        return ImpersonatedResponse(
            status_code=status_code,
            headers=resp_headers,
            content=content,
            primary_ip=primary_ip,
            local_ip=local_ip,
            tls_profile=effective_profile_label,
            streaming=False,
        )
    return None


_DNS_RCODES = {
    0: "NOERROR",
    1: "FORMERR",
    2: "SERVFAIL",
    3: "NXDOMAIN",
    4: "NOTIMP",
    5: "REFUSED",
}
_DNS_QTYPES = {1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA", 33: "SRV", 65: "HTTPS"}
_TRANSPORT_SAMPLE_MAX_BYTES = 4096


def parse_egress_trace_line(line: str) -> dict[str, Any] | None:
    """Parse one plain-text line from OpenSandbox `egress-trace -no-color` into normalized metadata."""
    text = (line or "").strip()
    if not text:
        return None
    parts = text.split()
    if len(parts) < 3:
        return None
    kind = parts[1].upper()
    if kind == "FLOW":
        endpoint = parts[2]
        host = endpoint
        port: int | None = None
        if endpoint.startswith("[") and "]:" in endpoint:
            h, p = endpoint[1:].rsplit("]:", 1)
            host = h
            port = int(p) if p.isdigit() else None
        elif ":" in endpoint:
            h, p = endpoint.rsplit(":", 1)
            host = h
            port = int(p) if p.isdigit() else None
        state = parts[3] if len(parts) > 3 else ""
        detail = " ".join(parts[4:]) if len(parts) > 4 else ""
        return {
            "event": "flow",
            "target_host": host,
            "target_port": port,
            "state": state,
            "detail": detail,
            "protocol": "doh_dot" if port == 853 else "tcp",
        }
    if kind in ("LEASE+", "DENY"):
        detail = " ".join(parts[2:])
        return {
            "event": "lease" if kind == "LEASE+" else "deny",
            "detail": detail,
        }
    return None


def _load_shipper_errors_module() -> Any:
    try:
        import traffic_audit_shipper_errors as mod  # type: ignore[import-not-found]
        return mod
    except ImportError:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "traffic_audit_shipper_errors",
            Path(__file__).resolve().with_name("traffic_audit_shipper_errors.py"),
        )
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod


_SHIPPER_ERRORS = _load_shipper_errors_module()
_http_status_from_error = _SHIPPER_ERRORS._http_status_from_error
_extract_safe_http_error = _SHIPPER_ERRORS._extract_safe_http_error
_is_payload_reset_error = _SHIPPER_ERRORS._is_payload_reset_error
_is_transient_shipper_error = _SHIPPER_ERRORS._is_transient_shipper_error


class _SchedulerIngestShipper:
    """Non-blocking background shipper that hot-loads sidecar ingest.json and pushes batches to Scheduler."""

    def __init__(
        self,
        *,
        ingest_url: str | None = None,
        ingest_token: str | None = None,
        config_path: str | None = None,
        on_config: Callable[[dict[str, Any]], None] | None = None,
        max_queue: int = _SHIPPER_MAX_QUEUE,
        max_queue_bytes: int = _SHIPPER_MAX_QUEUE_BYTES,
        batch_size: int = _SHIPPER_BATCH_SIZE,
        max_batch_bytes: int = _SHIPPER_MAX_BATCH_BYTES,
        max_record_bytes: int = _SHIPPER_MAX_RECORD_BYTES,
        split_retry_min_bytes: int = _SHIPPER_SPLIT_RETRY_MIN_BYTES,
        max_batch_requeues: int = _SHIPPER_MAX_BATCH_REQUEUES,
        poll_interval_s: float = _SHIPPER_POLL_INTERVAL_S,
        retry_delays_s: tuple[float, ...] = _SHIPPER_RETRY_DELAYS_S,
        http_timeout_s: float = _SHIPPER_HTTP_TIMEOUT_S,
    ) -> None:
        self._ingest_url = (ingest_url or "").strip().rstrip("/") or None
        self._ingest_token = (ingest_token or "").strip() or None
        self._config_path = Path(config_path) if config_path else None
        self._on_config = on_config
        self._max_queue = max(1, max_queue)
        self._max_queue_bytes = max(1024, max_queue_bytes)
        self._batch_size = max(1, batch_size)
        self._max_batch_bytes = max(1024, max_batch_bytes)
        self._max_record_bytes = max(1024, max_record_bytes)
        self._split_retry_min_bytes = max(1024, split_retry_min_bytes)
        self._max_batch_requeues = max(0, max_batch_requeues)
        self._poll_interval_s = max(0.02, poll_interval_s)
        self._retry_delays_s = retry_delays_s
        self._http_timeout_s = http_timeout_s

        self._lock = threading.Lock()
        self._wakeup = threading.Event()
        self._stop = threading.Event()
        self._drained = threading.Event()
        self._drained.set()
        self._queue: deque[dict[str, Any]] = deque()
        self._queue_item_bytes: deque[int] = deque()
        self._queue_bytes = 0
        self._item_retries: dict[int, int] = {}
        self._pending_dropped = 0
        self._acked_dropped = 0
        self._total_dropped = 0
        self._total_shipped = 0
        self._last_error: str | None = None
        self._attached = False
        self._revoked = False
        self._config_loaded = bool(self._ingest_url and self._ingest_token)
        self._parsed_host_port: tuple[str, int | None] | None = self._extract_host_port(self._ingest_url)
        self._thread: threading.Thread | None = None

    @staticmethod
    def _extract_host_port(url: str | None) -> tuple[str, int | None] | None:
        if not url:
            return None
        try:
            parsed = urllib.parse.urlparse(url)
            if parsed.hostname:
                return (parsed.hostname.lower(), parsed.port)
        except Exception:
            pass
        return None

    def matches_ingest_endpoint(self, host: str | None, port: int | None, path: str | None) -> bool:
        p = str(path or "")
        if p.startswith(_INTERNAL_INGEST_PATH_PREFIX):
            return True
        with self._lock:
            target = self._parsed_host_port
        if target is None or not host:
            return False
        return host.strip().lower() == target[0] and (target[1] is None or port == target[1]) and _INTERNAL_INGEST_PATH_PREFIX in p

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run_loop, name="deepsonar-traffic-shipper", daemon=True)
            self._thread.start()

    @property
    def queue_bytes(self) -> int:
        with self._lock:
            return self._queue_bytes

    def enqueue(self, record: dict[str, Any], raw_payload: dict[str, Any] | None = None) -> None:
        item = dict(record)
        item.pop("blob_path", None)
        if raw_payload is not None:
            item["raw_payload"] = raw_payload
        est = self._estimate_item_bytes(item)
        if est > self._max_record_bytes and "raw_payload" in item:
            item = self._strip_oversized_raw_payload(item)
            est = self._estimate_item_bytes(item)
        with self._lock:
            if len(self._queue) >= self._max_queue:
                self._pending_dropped += 1
                self._total_dropped += 1
                self._last_error = "shipper_queue_full"
            elif est > self._max_queue_bytes or (self._queue and self._queue_bytes + est > self._max_queue_bytes):
                self._pending_dropped += 1
                self._total_dropped += 1
                self._last_error = "shipper_queue_bytes_full"
            else:
                self._queue.append(item)
                self._queue_item_bytes.append(est)
                self._queue_bytes += est
                self._drained.clear()
        self._wakeup.set()

    def flush(self, timeout_s: float = 3.0) -> bool:
        self._wakeup.set()
        deadline = time.monotonic() + max(0.05, timeout_s)
        while time.monotonic() < deadline:
            with self._lock:
                done = self._revoked or (self._drained.is_set() and not self._queue and self._pending_dropped == 0 and (self._attached or not self._config_loaded))
            if done:
                return True
            self._drained.wait(timeout=min(0.1, max(0.01, deadline - time.monotonic())))
        with self._lock:
            return self._drained.is_set() and not self._queue and self._pending_dropped == 0

    def close(self, flush_timeout_s: float = 3.0) -> None:
        self.flush(timeout_s=flush_timeout_s)
        self._stop.set()
        self._wakeup.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=max(0.5, flush_timeout_s))

    def _try_load_config_file(self) -> bool:
        if self._config_loaded or self._config_path is None:
            return self._config_loaded
        try:
            if not self._config_path.is_file():
                return False
            data = json.loads(self._config_path.read_text(encoding="utf-8"))
        except Exception:
            return False
        if not isinstance(data, dict):
            return False
        url = str(data.get("ingest_url") or "").strip().rstrip("/")
        token = str(data.get("ingest_token") or "").strip()
        if not url or not token:
            return False
        with self._lock:
            self._ingest_url = url
            self._ingest_token = token
            self._parsed_host_port = self._extract_host_port(url)
            self._config_loaded = True
            # Backfill identity fields for any records buffered before ingest.json arrived.
            for queued in self._queue:
                if not queued.get("job_id") and data.get("job_id"):
                    queued["job_id"] = str(data["job_id"])
                if not queued.get("attempt_id") and data.get("attempt_id"):
                    queued["attempt_id"] = str(data["attempt_id"])
                if not queued.get("agent_instance_id") and data.get("agent_instance_id"):
                    queued["agent_instance_id"] = str(data["agent_instance_id"])
                    queued["attribution_status"] = "verified"
                if (not queued.get("agent_role") or queued.get("agent_role") == "unknown") and data.get("agent_role"):
                    queued["agent_role"] = str(data["agent_role"])
        if self._on_config is not None:
            try:
                self._on_config(data)
            except Exception:
                pass
        return True

    def _post_json(
        self,
        suffix: str,
        body: dict[str, Any],
        *,
        retry_delays_s: tuple[float, ...] | None = None,
    ) -> tuple[bool, bool, str | None, int]:
        with self._lock:
            base_url = self._ingest_url
            token = self._ingest_token
        if not base_url or not token:
            return False, False, "missing_config", 0
        url = f"{base_url}/{suffix.lstrip('/')}"
        parsed = urllib.parse.urlparse(url)
        scheme = (parsed.scheme or "http").lower()
        host = parsed.hostname or ""
        if scheme not in ("http", "https") or not host:
            return False, False, "invalid_ingest_url", 0
        port = parsed.port or (443 if scheme == "https" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        delays = self._retry_delays_s if retry_delays_s is None else retry_delays_s
        last_err: str | None = None
        for attempt in range(len(delays) + 1):
            # Direct http.client connection bypasses proxy env vars and lets us read an
            # early HTTP response (e.g. 413/401/502) if the peer closes mid-upload.
            conn: http.client.HTTPConnection = (
                http.client.HTTPSConnection(host, port, timeout=self._http_timeout_s)
                if scheme == "https"
                else http.client.HTTPConnection(host, port, timeout=self._http_timeout_s)
            )
            try:
                conn.putrequest("POST", path)
                conn.putheader("Content-Type", "application/json")
                conn.putheader("Authorization", f"Bearer {token}")
                conn.putheader("Content-Length", str(len(raw)))
                conn.putheader("Connection", "close")
                conn.endheaders()
                early_resp: http.client.HTTPResponse | None = None
                view = memoryview(raw)
                for offset in range(0, len(raw), _SHIPPER_WRITE_CHUNK_BYTES):
                    try:
                        conn.send(view[offset : offset + _SHIPPER_WRITE_CHUNK_BYTES])
                    except OSError as write_exc:
                        is_peer_close = isinstance(
                            write_exc, (BrokenPipeError, ConnectionResetError)
                        ) or getattr(write_exc, "errno", None) in (errno.EPIPE, errno.ECONNRESET)
                        if not is_peer_close:
                            raise
                        try:
                            early_resp = conn.getresponse()
                        except Exception:
                            raise write_exc from None
                        break
                resp = early_resp if early_resp is not None else conn.getresponse()
                status = int(resp.status)
                err_body = b""
                try:
                    err_body = resp.read(4096)
                except Exception:
                    pass
                if 200 <= status < 300:
                    skipped = _SHIPPER_ERRORS._ingest_skipped(err_body, len(body["records"])) if suffix == "ingest" else 0
                    if skipped is None:
                        return False, False, "invalid_ingest_receipt", 0
                    return True, False, None, skipped
                last_err = _extract_safe_http_error(status, err_body)
                if status in (401, 403):
                    return False, True, last_err, 0
                if 400 <= status < 500:
                    return False, False, last_err, 0
            except Exception as exc:
                last_err = f"{type(exc).__name__}:{exc}"
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
            if attempt < len(delays) and not self._stop.is_set():
                time.sleep(delays[attempt])
        return False, False, last_err, 0

    def _post_blob_file(
        self,
        file_path: Path,
        content_type: str,
        *,
        retry_delays_s: tuple[float, ...] | None = None,
    ) -> tuple[dict[str, Any] | None, bool, str | None]:
        """Stream an arbitrarily large spilled body file directly to POST <ingest_url>/blobs in O(1) RAM."""
        with self._lock:
            base_url = self._ingest_url
            token = self._ingest_token
        if not base_url or not token:
            return None, False, "missing_config"
        if not file_path.is_file():
            return None, False, "spill_file_missing"
        file_size = file_path.stat().st_size
        url = f"{base_url}/blobs"
        parsed = urllib.parse.urlparse(url)
        scheme = (parsed.scheme or "http").lower()
        host = parsed.hostname or ""
        if scheme not in ("http", "https") or not host:
            return None, False, "invalid_ingest_url"
        port = parsed.port or (443 if scheme == "https" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        delays = self._retry_delays_s if retry_delays_s is None else retry_delays_s
        last_err: str | None = None
        upload_timeout = max(self._http_timeout_s, _SHIPPER_BLOB_UPLOAD_TIMEOUT_S)
        for attempt in range(len(delays) + 1):
            conn: http.client.HTTPConnection = (
                http.client.HTTPSConnection(host, port, timeout=upload_timeout)
                if scheme == "https"
                else http.client.HTTPConnection(host, port, timeout=upload_timeout)
            )
            try:
                conn.putrequest("POST", path)
                conn.putheader("Content-Type", "application/octet-stream")
                conn.putheader("X-Traffic-Content-Type", content_type or "application/octet-stream")
                conn.putheader("Authorization", f"Bearer {token}")
                conn.putheader("Content-Length", str(file_size))
                conn.putheader("Connection", "close")
                conn.endheaders()
                early_resp: http.client.HTTPResponse | None = None
                with file_path.open("rb") as fh:
                    while True:
                        chunk = fh.read(_SHIPPER_WRITE_CHUNK_BYTES)
                        if not chunk:
                            break
                        try:
                            conn.send(chunk)
                        except OSError as write_exc:
                            is_peer_close = isinstance(
                                write_exc, (BrokenPipeError, ConnectionResetError)
                            ) or getattr(write_exc, "errno", None) in (errno.EPIPE, errno.ECONNRESET)
                            if not is_peer_close:
                                raise
                            try:
                                early_resp = conn.getresponse()
                            except Exception:
                                raise write_exc from None
                            break
                resp = early_resp if early_resp is not None else conn.getresponse()
                status = int(resp.status)
                resp_raw = b""
                try:
                    resp_raw = resp.read() if 200 <= status < 300 else resp.read(4096)
                except Exception:
                    pass
                if 200 <= status < 300:
                    parsed_body = json.loads(resp_raw.decode("utf-8"))
                    blob_key = parsed_body.get("blob_key")
                    sha256 = parsed_body.get("sha256")
                    uploaded_bytes = parsed_body.get("bytes")
                    if isinstance(blob_key, str) and isinstance(sha256, str) and isinstance(uploaded_bytes, int):
                        return {
                            "blob_key": blob_key,
                            "sha256": sha256,
                            "bytes": uploaded_bytes,
                            "content_type": parsed_body.get("content_type") or content_type or "application/octet-stream",
                        }, False, None
                    last_err = "invalid_blob_upload_response"
                else:
                    last_err = _extract_safe_http_error(status, resp_raw)
                    if status in (401, 403):
                        return None, True, last_err
                    if 400 <= status < 500:
                        return None, False, last_err
            except Exception as exc:
                last_err = f"{type(exc).__name__}:{exc}"
            finally:
                try:
                    conn.close()
                except Exception:
                    pass
            if attempt < len(delays) and not self._stop.is_set():
                time.sleep(delays[attempt])
        return None, False, last_err

    @staticmethod
    def _cleanup_item_spills(items: list[dict[str, Any]]) -> None:
        for item in items:
            raw_payload = item.get("raw_payload")
            if not isinstance(raw_payload, dict):
                continue
            for part_key in ("request", "response"):
                part = raw_payload.get(part_key)
                if not isinstance(part, dict):
                    continue
                spill = part.get("_spill_body")
                if isinstance(spill, dict) and isinstance(spill.get("path"), str):
                    try:
                        Path(spill["path"]).unlink(missing_ok=True)
                    except OSError:
                        pass

    def _materialize_batch_spills(
        self,
        batch: list[dict[str, Any]],
    ) -> tuple[bool, bool, str | None]:
        """Upload any spilled large bodies via /blobs and replace them with body_blob references."""
        for item in batch:
            raw_payload = item.get("raw_payload")
            if not isinstance(raw_payload, dict):
                continue
            for part_key in ("request", "response"):
                part = raw_payload.get(part_key)
                if not isinstance(part, dict):
                    continue
                spill = part.get("_spill_body")
                if not isinstance(spill, dict):
                    continue
                spill_path_str = spill.get("path")
                if not isinstance(spill_path_str, str) or not spill_path_str:
                    part.pop("_spill_body", None)
                    continue
                spill_path = Path(spill_path_str)
                ct = str(spill.get("content_type") or "application/octet-stream")
                ref, revoked, err = self._post_blob_file(spill_path, ct)
                if revoked:
                    return False, True, err
                if ref is None:
                    return False, False, err or "blob_upload_failed"
                part.pop("_spill_body", None)
                part.pop("body_base64", None)
                part["body_blob"] = ref
                part["body_bytes"] = ref["bytes"]
                try:
                    spill_path.unlink(missing_ok=True)
                except OSError:
                    pass
        return True, False, None

    def _send_attach(self) -> None:
        if self._attached or self._revoked:
            return
        ok, revoked, err, _ = self._post_json(
            "attach",
            {
                "sidecar_id": os.environ.get("OPENSANDBOX_EGRESS_SANDBOX_ID") or "local-sidecar",
                "capture_mode": "mitmproxy_transparent"
                if os.environ.get("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT") == "true"
                else "metadata_only",
                "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
        )
        with self._lock:
            if ok:
                self._attached = True
            elif revoked:
                self._revoked = True
                self._last_error = err
            else:
                self._last_error = err

    @staticmethod
    def _estimate_item_bytes(item: dict[str, Any]) -> int:
        return len(json.dumps(item, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))

    @staticmethod
    def _strip_oversized_raw_payload(item: dict[str, Any]) -> dict[str, Any]:
        stripped = dict(item)
        stripped.pop("raw_payload", None)
        stripped["capture_status"] = "truncated"
        stripped["visibility_reason"] = "ingest_payload_too_large"
        stripped["blob_sha256"] = None
        stripped["blob_bytes"] = 0
        return stripped

    def _ack_batch(self, batch: list[dict[str, Any]], dropped_delta: int, skipped: int) -> bool:
        with self._lock:
            for item in batch:
                self._item_retries.pop(id(item), None)
            self._attached = True
            self._total_shipped += len(batch) - skipped
            self._acked_dropped += dropped_delta
            if skipped:
                self._pending_dropped += skipped
                self._total_dropped += skipped
                self._last_error = f"scheduler skipped {skipped} record(s)"
            if not self._queue and not self._pending_dropped:
                self._drained.set()
                return False
            return True

    def _drain_once(self) -> bool:
        if not self._try_load_config_file():
            return False
        with self._lock:
            if self._revoked:
                self._drained.set()
                return False
        if not self._attached:
            self._send_attach()
        with self._lock:
            if self._revoked:
                self._drained.set()
                return False
            if not self._queue and self._pending_dropped == 0:
                self._drained.set()
                return False
            self._drained.clear()
            batch: list[dict[str, Any]] = []
            batch_item_bytes: list[int] = []
            batch_bytes = 256
            while self._queue and len(batch) < self._batch_size:
                nxt = self._queue[0]
                tracked_est = self._queue_item_bytes[0] if self._queue_item_bytes else self._estimate_item_bytes(nxt)
                est = tracked_est
                if est > self._max_record_bytes and "raw_payload" in nxt:
                    nxt = self._strip_oversized_raw_payload(nxt)
                    self._queue[0] = nxt
                    est = self._estimate_item_bytes(nxt)
                    if self._queue_item_bytes:
                        self._queue_bytes = max(0, self._queue_bytes - tracked_est + est)
                        self._queue_item_bytes[0] = est
                        tracked_est = est
                if batch and (batch_bytes + est > self._max_batch_bytes):
                    break
                batch.append(self._queue.popleft())
                popped_bytes = self._queue_item_bytes.popleft() if self._queue_item_bytes else tracked_est
                self._queue_bytes = max(0, self._queue_bytes - popped_bytes)
                batch_item_bytes.append(popped_bytes)
                batch_bytes += est + 1
            dropped_delta = self._pending_dropped
            self._pending_dropped = 0
            dropped_total = self._acked_dropped + dropped_delta
            err_msg = self._last_error

        while True:
            spills_ok, spills_revoked, spills_err = self._materialize_batch_spills(batch)
            if spills_revoked:
                self._cleanup_item_spills(batch)
                with self._lock:
                    self._item_retries.clear()
                    self._revoked = True
                    self._last_error = spills_err
                    self._drained.set()
                return False
            payload: dict[str, Any] = {"records": batch}
            if dropped_delta > 0:
                payload["dropped_delta"] = dropped_delta
                payload["dropped_total"] = dropped_total
                payload["alert_code"] = "shipper_dropped"
                payload["alert_message"] = err_msg or f"sidecar shipper dropped {dropped_delta} record(s)"
                payload["session_status"] = "incomplete"
            if not spills_ok:
                revoked, err = False, spills_err
            else:
                ok, revoked, err, skipped = self._post_json("ingest", payload)
                if ok:
                    return self._ack_batch(batch, dropped_delta, skipped)
            if revoked:
                self._cleanup_item_spills(batch)
                with self._lock:
                    self._item_retries.clear()
                    self._revoked = True
                    self._last_error = err
                    self._drained.set()
                return False
            # Recover from 413 Payload Too Large, 409 single-seq conflict, persistent http_500
            # (isolate a single poison record without dropping the whole batch), or large-body
            # 502/Broken pipe/reset by splitting multi-record batches without losing raw_payload.
            err_status = _http_status_from_error(err)
            payload_bytes = self._estimate_item_bytes({"records": batch})
            size_related_reset = _is_payload_reset_error(err) and (
                err_status == 413 or payload_bytes > self._split_retry_min_bytes
            )
            if (size_related_reset or err_status in (409, 500)) and len(batch) > 1:
                mid = max(1, len(batch) // 2)
                overflow = batch[mid:]
                overflow_bytes = batch_item_bytes[mid:]
                batch = batch[:mid]
                batch_item_bytes = batch_item_bytes[:mid]
                with self._lock:
                    for item, item_bytes in zip(reversed(overflow), reversed(overflow_bytes)):
                        self._queue.appendleft(item)
                        self._queue_item_bytes.appendleft(item_bytes)
                        self._queue_bytes += item_bytes
                continue
            if err_status == 413 and len(batch) == 1 and "raw_payload" in batch[0]:
                stripped = self._strip_oversized_raw_payload(batch[0])
                with self._lock:
                    self._item_retries.pop(id(batch[0]), None)
                batch = [stripped]
                batch_item_bytes = [self._estimate_item_bytes(stripped)]
                continue
            if (
                batch
                and _is_transient_shipper_error(err)
                and not self._stop.is_set()
                and self._max_batch_requeues > 0
            ):
                requeued = False
                requeue_total_bytes = sum(batch_item_bytes)
                with self._lock:
                    max_seen = max((self._item_retries.get(id(item), 0) for item in batch), default=0)
                    if (
                        max_seen < self._max_batch_requeues
                        and len(self._queue) + len(batch) <= self._max_queue
                        and self._queue_bytes + requeue_total_bytes <= self._max_queue_bytes
                    ):
                        for item in batch:
                            self._item_retries[id(item)] = self._item_retries.get(id(item), 0) + 1
                        for item, item_bytes in zip(reversed(batch), reversed(batch_item_bytes)):
                            self._queue.appendleft(item)
                            self._queue_item_bytes.appendleft(item_bytes)
                            self._queue_bytes += item_bytes
                        self._pending_dropped += dropped_delta
                        self._last_error = err or "shipper_post_failed"
                        requeued = True
                if requeued:
                    return False
            if size_related_reset and len(batch) == 1 and "raw_payload" in batch[0]:
                # Only after transient retries of the intact single record are exhausted
                # (or during shutdown), probe once with a metadata-only copy so a genuine
                # brief outage never strips raw_payload, while a persistent size-induced
                # 502/reset still preserves the audit record instead of dropping it.
                stripped = self._strip_oversized_raw_payload(batch[0])
                probe_payload = {**payload, "records": [stripped]}
                probe_ok, probe_revoked, probe_err, skipped = self._post_json("ingest", probe_payload, retry_delays_s=())
                if probe_ok:
                    return self._ack_batch(batch, dropped_delta, skipped)
                if probe_revoked:
                    with self._lock:
                        self._item_retries.clear()
                        self._revoked = True
                        self._last_error = probe_err
                        self._drained.set()
                    return False
            self._cleanup_item_spills(batch)
            with self._lock:
                for item in batch:
                    self._item_retries.pop(id(item), None)
                self._pending_dropped += dropped_delta + len(batch)
                self._total_dropped += len(batch)
                self._last_error = err or "shipper_post_failed"
                self._drained.set()
            return False

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            did_work = self._drain_once()
            if did_work:
                continue
            self._wakeup.wait(timeout=self._poll_interval_s)
            self._wakeup.clear()
        # Final best-effort drain on shutdown.
        while self._drain_once():
            pass


class _EgressTraceTailer:
    """Tail an OpenSandbox `egress-trace -no-color` log file and forward lines to a callback."""

    def __init__(
        self,
        log_path: str | Path,
        on_line: Any,
        *,
        poll_interval_s: float = 0.2,
    ) -> None:
        self._path = Path(log_path)
        self._on_line = on_line
        self._poll_interval_s = max(0.02, float(poll_interval_s))
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._run,
            name="deepsonar-egress-trace-tailer",
            daemon=True,
        )
        self._offset = 0
        self._inode: int | None = None
        self._partial = ""
        self._started = False
        self._lock = threading.Lock()

    def start(self) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
        self._thread.start()

    def close(self, timeout_s: float = 2.0) -> None:
        self._stop.set()
        with self._lock:
            started = self._started
        if started and self._thread is not threading.current_thread():
            self._thread.join(timeout=timeout_s)
        self._drain_once()

    def _drain_once(self) -> None:
        try:
            st = self._path.stat()
        except OSError:
            return
        inode = int(getattr(st, "st_ino", 0))
        size = int(st.st_size)
        if self._inode is not None and (inode != self._inode or size < self._offset):
            # Log rotated or truncated; restart from beginning without losing partial prefix from old file.
            self._offset = 0
            self._partial = ""
        self._inode = inode
        if size <= self._offset:
            return
        try:
            with self._path.open("r", encoding="utf-8", errors="replace") as handle:
                handle.seek(self._offset)
                chunk = handle.read()
                self._offset = handle.tell()
        except OSError:
            return
        if not chunk:
            return
        combined = self._partial + chunk
        lines = combined.split("\n")
        self._partial = lines.pop()
        for line in lines:
            if line.strip():
                try:
                    self._on_line(line)
                except Exception:
                    pass

    def _run(self) -> None:
        while not self._stop.is_set():
            self._drain_once()
            self._stop.wait(self._poll_interval_s)
        self._drain_once()


class DeepSonarTrafficAuditAddon:
    def __init__(
        self,
        output_dir: str | None = None,
        control_hosts: set[str] | None = None,
        gateway_hosts: set[str] | None = None,
        job_id: str | None = None,
        attempt_id: str | None = None,
        agent_instance_id: str | None = None,
        agent_role: str | None = None,
        response_factory: Any = None,
        async_session_factory: Any = None,
        ingest_url: str | None = None,
        ingest_token: str | None = None,
        ingest_config_path: str | None = None,
        allow_tls_decryption: bool | None = None,
        shipper_max_queue: int = _SHIPPER_MAX_QUEUE,
        shipper_max_queue_bytes: int | None = None,
        shipper_max_batch_bytes: int = _SHIPPER_MAX_BATCH_BYTES,
        shipper_max_record_bytes: int = _SHIPPER_MAX_RECORD_BYTES,
        shipper_split_retry_min_bytes: int = _SHIPPER_SPLIT_RETRY_MIN_BYTES,
        shipper_max_batch_requeues: int = _SHIPPER_MAX_BATCH_REQUEUES,
        shipper_poll_interval_s: float = _SHIPPER_POLL_INTERVAL_S,
        shipper_retry_delays_s: tuple[float, ...] = _SHIPPER_RETRY_DELAYS_S,
        handshake_retry_delays_s: tuple[float, ...] = _IMPERSONATE_HANDSHAKE_RETRY_DELAYS_S,
        stream_segment_bytes: int | None = None,
        ws_segment_frames: int | None = None,
        ws_segment_bytes: int | None = None,
        blob_spill_threshold_bytes: int | None = None,
        egress_trace_log_path: str | None = None,
    ) -> None:
        self._response_factory = response_factory
        self._async_session_factory = async_session_factory
        self._handshake_retry_delays_s = handshake_retry_delays_s
        self._impersonate_sessions: dict[tuple[int, str, str | None], deque[tuple[Any, Any]]] = {}
        self._stream_bridge = _LoopbackStreamBridge()
        env_out_dir = os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR")
        env_ingest_url = os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_INGEST_URL")
        env_ingest_token = os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_INGEST_TOKEN")
        env_cfg_path = os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_CONFIG_PATH")
        transparent_enabled = os.environ.get("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT") == "true"

        resolved_ingest_url = ingest_url or env_ingest_url
        resolved_ingest_token = ingest_token or env_ingest_token
        explicit_cfg_path = ingest_config_path or env_cfg_path
        resolved_cfg_path = (
            explicit_cfg_path
            or (_DEFAULT_SIDECAR_CONFIG_PATH if transparent_enabled else None)
        )
        # Decouple default-on Egress TLS fingerprint impersonation from traffic-audit capture:
        # transparent mode enables TLS impersonation immediately, while capture stays off until
        # explicit capture output/ingest or a valid per-Attempt sidecar ingest.json is delivered.
        self._capture_enabled = (
            output_dir is not None
            or bool(env_out_dir)
            or bool(resolved_ingest_url)
            or bool(explicit_cfg_path)
        )
        self._impersonation_enabled = transparent_enabled or self._capture_enabled
        # Fail closed: OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT only indicates the proxy is running.
        # TLS-failure decrypted request payload archival requires explicit per-Attempt authorization
        # via allow_tls_decryption=True or a valid sidecar ingest.json with boolean allow_tls_decryption=true.
        self._explicit_tls_decryption_arg = allow_tls_decryption
        self._tls_decryption_authorized = (
            bool(allow_tls_decryption) if allow_tls_decryption is not None else False
        )
        self._tls_decryption_explicitly_denied = allow_tls_decryption is False
        initial_secrets = {
            s.strip()
            for s in (
                resolved_ingest_token,
                os.environ.get("DEEPSONAR_CONTROL_TOKEN"),
                os.environ.get("DEEPSONAR_GATEWAY_TOKEN"),
            )
            if isinstance(s, str) and s.strip()
        }
        self._known_platform_secrets: frozenset[str] = frozenset(initial_secrets)
        self.output_dir = Path(output_dir or env_out_dir or "/tmp/deepsonar-traffic-audit")
        if self._capture_enabled:
            self.output_dir.mkdir(parents=True, exist_ok=True)
        self.manifest_path = self.output_dir / "records.ndjson"
        self.blobs_dir = self.output_dir / "blobs"
        self._spill_dir = self.output_dir / ".spill"
        if self._capture_enabled:
            self.blobs_dir.mkdir(parents=True, exist_ok=True)
            self._spill_dir.mkdir(parents=True, exist_ok=True)

        self._blob_spill_threshold_bytes = (
            max(1024, int(blob_spill_threshold_bytes))
            if blob_spill_threshold_bytes is not None
            else parse_size_bytes(
                os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_BLOB_SPILL_BYTES"),
                _BLOB_SPILL_THRESHOLD_BYTES,
            )
        )
        self.stream_segment_bytes = self._parse_segment_threshold(
            stream_segment_bytes, "DEEPSONAR_TRAFFIC_AUDIT_STREAM_SEGMENT_BYTES", 256 * 1024
        )
        self.ws_segment_frames = self._parse_segment_threshold(
            ws_segment_frames, "DEEPSONAR_TRAFFIC_AUDIT_WS_SEGMENT_FRAMES", 64, minimum=1
        )
        self.ws_segment_bytes = self._parse_segment_threshold(
            ws_segment_bytes, "DEEPSONAR_TRAFFIC_AUDIT_WS_SEGMENT_BYTES", 256 * 1024
        )
        self.bytes_written = 0
        self.seq = 0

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
        if resolved_cfg_path:
            self._try_load_initial_sidecar_config(resolved_cfg_path)

        self._stream_large_bodies_spec = normalize_stream_large_bodies(
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES")
        )
        self._stream_large_body_bytes = parse_size_bytes(
            self._stream_large_bodies_spec, 16 * 1024 * 1024
        )
        resolved_max_queue_bytes = (
            max(1024, int(shipper_max_queue_bytes))
            if shipper_max_queue_bytes is not None
            else parse_size_bytes(
                os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_SHIPPER_MAX_QUEUE_BYTES"),
                _SHIPPER_MAX_QUEUE_BYTES,
            )
        )
        self._egress_trace_log_path: str | None = (
            str(egress_trace_log_path).strip()
            if egress_trace_log_path is not None and str(egress_trace_log_path).strip()
            else (os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG") or "").strip() or None
        )
        self._egress_trace_tailer: _EgressTraceTailer | None = None
        self._shipper: _SchedulerIngestShipper | None = None
        if (self._capture_enabled or self._impersonation_enabled) and (resolved_ingest_url or resolved_cfg_path):
            self._shipper = _SchedulerIngestShipper(
                ingest_url=resolved_ingest_url,
                ingest_token=resolved_ingest_token,
                config_path=resolved_cfg_path,
                on_config=self._apply_sidecar_config,
                max_queue=shipper_max_queue,
                max_queue_bytes=resolved_max_queue_bytes,
                max_batch_bytes=shipper_max_batch_bytes,
                max_record_bytes=shipper_max_record_bytes,
                split_retry_min_bytes=shipper_split_retry_min_bytes,
                max_batch_requeues=shipper_max_batch_requeues,
                poll_interval_s=shipper_poll_interval_s,
                retry_delays_s=shipper_retry_delays_s,
            )
            self._shipper.start()

    def _try_load_initial_sidecar_config(self, cfg_path: str) -> None:
        try:
            path = Path(cfg_path)
            if not path.is_file():
                return
            data = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            return
        if not isinstance(data, dict):
            return
        url = str(data.get("ingest_url") or "").strip()
        token = str(data.get("ingest_token") or "").strip()
        if not url or not token:
            return
        self._apply_sidecar_config(data)

    def _apply_sidecar_config(self, cfg: dict[str, Any]) -> None:
        if not self._capture_enabled:
            self._capture_enabled = True
            try:
                self.output_dir.mkdir(parents=True, exist_ok=True)
                self.blobs_dir.mkdir(parents=True, exist_ok=True)
                self._spill_dir.mkdir(parents=True, exist_ok=True)
            except Exception:
                pass
            self._ensure_egress_trace_tailer()
        if cfg.get("job_id"):
            self.job_id = str(cfg["job_id"])
        if cfg.get("attempt_id"):
            self.attempt_id = str(cfg["attempt_id"])
        if cfg.get("agent_instance_id") is not None:
            self.agent_instance_id = str(cfg["agent_instance_id"]) or None
        if cfg.get("agent_role"):
            self.agent_role = str(cfg["agent_role"])
        if self._explicit_tls_decryption_arg is None:
            self._tls_decryption_authorized = cfg.get("allow_tls_decryption") is True
            self._tls_decryption_explicitly_denied = cfg.get("allow_tls_decryption") is False
        elif isinstance(cfg.get("allow_tls_decryption"), bool):
            self._tls_decryption_authorized = bool(cfg["allow_tls_decryption"])
            self._tls_decryption_explicitly_denied = not bool(cfg["allow_tls_decryption"])
        token = cfg.get("ingest_token")
        if isinstance(token, str) and token.strip():
            self._known_platform_secrets = self._known_platform_secrets | {token.strip()}
        hosts = cfg.get("platform_hosts")
        if isinstance(hosts, list):
            for h in hosts:
                s = str(h).strip().lower()
                if s:
                    self.control_hosts.add(s)
        gw_hosts = cfg.get("gateway_hosts")
        if isinstance(gw_hosts, list):
            for h in gw_hosts:
                s = str(h).strip().lower()
                if s:
                    self.gateway_hosts.add(s)

    def _can_retain_tls_failure_request_payload(self, traffic_class: str) -> bool:
        return (
            self._capture_enabled
            and self._tls_decryption_authorized
            and traffic_class == "target"
        )

    def _is_internal_ingest_request(self, req: Any) -> bool:
        path = str(getattr(req, "path", "") or "")
        if path.startswith(_INTERNAL_INGEST_PATH_PREFIX):
            return True
        if self._shipper is None:
            return False
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        port = getattr(req, "port", None)
        return self._shipper.matches_ingest_endpoint(host, port, path)

    def _write_spill_bytes(self, raw: bytes) -> Path | None:
        try:
            self._spill_dir.mkdir(parents=True, exist_ok=True)
            spill_path = self._spill_dir / f"{secrets.token_hex(12)}.bin"
            spill_path.write_bytes(raw)
            return spill_path
        except OSError:
            return None

    def _persist_blob(self, payload: dict[str, Any]) -> tuple[str | None, int, str | None]:
        if not self._capture_enabled:
            return None, 0, None
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        digest = hashlib.sha256(raw).hexdigest()
        blob_file = self.blobs_dir / f"{digest}.json"
        blob_path_str: str | None = None
        try:
            self.blobs_dir.mkdir(parents=True, exist_ok=True)
            if not blob_file.exists():
                blob_file.write_bytes(raw)
            blob_path_str = str(blob_file)
        except OSError:
            # Local container disk failure must never block shipping to Scheduler.
            blob_path_str = None
        self.bytes_written += len(raw)
        return digest, len(raw), blob_path_str

    def _append_record(
        self,
        record: dict[str, Any],
        *,
        raw_payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        record["seq"] = self.seq
        self.seq += 1
        if not self._capture_enabled:
            return record
        try:
            with self.manifest_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
        except OSError:
            # Local manifest write error must not prevent shipping to Scheduler.
            pass
        if self._shipper is not None:
            self._shipper.enqueue(record, raw_payload=raw_payload)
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

    @staticmethod
    def _parse_segment_threshold(explicit: int | None, env_name: str, default: int, *, minimum: int = 16) -> int:
        if explicit is not None:
            return 0 if explicit <= 0 else max(minimum, int(explicit))
        raw = os.environ.get(env_name)
        if raw is None or not raw.strip():
            return default
        try:
            parsed = int(raw.strip())
        except ValueError:
            return default
        return 0 if parsed <= 0 else max(minimum, parsed)

    def _make_stream_tap(self, flow: Any, *, is_event_stream: bool = False) -> Any:
        meta = _flow_meta(flow)
        chunks: list[bytes] = meta.setdefault("deepsonar_stream_chunks", [])
        use_segments = is_event_stream and self.stream_segment_bytes > 0
        spill_threshold = self._blob_spill_threshold_bytes
        state: dict[str, Any] = {
            "total_bytes": int(meta.get("deepsonar_stream_total_bytes", sum(len(c) for c in chunks))),
            "segment_bytes": sum(len(c) for c in chunks),
            "spill_fh": meta.get("deepsonar_stream_spill_fh"),
            "spill_path": meta.get("deepsonar_stream_spill_path"),
            "spill_hash": meta.get("deepsonar_stream_spill_hash"),
        }

        def _close_spill() -> None:
            fh = state.get("spill_fh")
            if fh is not None:
                try:
                    fh.flush()
                    fh.close()
                except OSError:
                    pass
                state["spill_fh"] = None
                meta["deepsonar_stream_spill_fh"] = None

        def _tap(chunk: bytes) -> bytes:
            if not chunk:
                meta["deepsonar_stream_eof"] = True
                _close_spill()
                return b""
            raw = bytes(chunk)
            state["total_bytes"] += len(raw)
            meta["deepsonar_stream_total_bytes"] = state["total_bytes"]
            if use_segments:
                chunks.append(raw)
                state["segment_bytes"] += len(raw)
                if state["segment_bytes"] >= self.stream_segment_bytes:
                    stream_id = meta.setdefault("deepsonar_stream_id", secrets.token_hex(8))
                    seg_idx = int(meta.get("deepsonar_stream_segment_index", 0))
                    seg_body = b"".join(chunks)
                    chunks.clear()
                    state["segment_bytes"] = 0
                    meta["deepsonar_stream_segment_index"] = seg_idx + 1
                    self.record_http_flow(
                        flow,
                        segment_body=seg_body,
                        segment_index=seg_idx,
                        segment_final=False,
                        stream_id=stream_id,
                    )
                return raw

            # Unlimited non-SSE streaming body: keep small bodies in RAM and spill large ones
            # directly to a temp file so multi-GB downloads stay in O(1) RAM without truncation.
            if state["spill_fh"] is not None:
                try:
                    state["spill_fh"].write(raw)
                    state["spill_hash"].update(raw)
                except OSError:
                    pass
                return raw

            if state["total_bytes"] > spill_threshold:
                try:
                    self._spill_dir.mkdir(parents=True, exist_ok=True)
                    spill_path = self._spill_dir / f"{secrets.token_hex(12)}.bin"
                    fh = spill_path.open("wb")
                    h = hashlib.sha256()
                    for prev in chunks:
                        fh.write(prev)
                        h.update(prev)
                    chunks.clear()
                    fh.write(raw)
                    h.update(raw)
                    state["spill_fh"] = fh
                    state["spill_path"] = str(spill_path)
                    state["spill_hash"] = h
                    meta["deepsonar_stream_spill_fh"] = fh
                    meta["deepsonar_stream_spill_path"] = str(spill_path)
                    meta["deepsonar_stream_spill_hash"] = h
                except OSError:
                    chunks.append(raw)
            else:
                chunks.append(raw)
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
        content_length: int | None = None
        for k, v in headers:
            lk = k.lower()
            if lk == "content-type" and not content_type:
                content_type = v.lower()
            elif lk == "content-length" and content_length is None:
                try:
                    parsed_len = int(v.strip())
                    if parsed_len >= 0:
                        content_length = parsed_len
                except ValueError:
                    pass
        meta = _flow_meta(flow)
        is_event_stream = _is_streaming_content_type(content_type)
        large_body = (
            (content_length is not None and content_length >= min(self._stream_large_body_bytes, self._blob_spill_threshold_bytes))
            or getattr(response, "stream", False) is True
        )
        if is_event_stream or meta.get("deepsonar_streaming") or large_body:
            meta["deepsonar_streaming"] = True
            response.stream = self._make_stream_tap(flow, is_event_stream=is_event_stream)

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

    def record_http_flow(
        self,
        flow: Any,
        *,
        error_override: str | None = None,
        segment_body: bytes | None = None,
        segment_index: int | None = None,
        segment_final: bool = True,
        stream_id: str | None = None,
        capture_status_override: str | None = None,
        scrub_platform_credentials: bool = False,
    ) -> dict[str, Any] | None:
        if not self._capture_enabled:
            return None
        req = flow.request
        if self._is_internal_ingest_request(req):
            return None
        resp = getattr(flow, "response", None)
        meta = _flow_meta(flow)
        is_intermediate_segment = segment_body is not None and not segment_final
        if not is_intermediate_segment:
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
        req_ct = _header_get(req_headers, "content-type").lower()
        req_accept = _header_get(req_headers, "accept").lower()
        is_doh = (
            "application/dns-message" in content_type
            or "application/dns-message" in req_ct
            or "application/dns-message" in req_accept
        )
        if is_doh:
            protocol = "doh_dot"
            traffic_class = "dns"
        elif "text/event-stream" in content_type:
            protocol = "sse"
        else:
            protocol = "https" if scheme == "https" else "http"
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
        visibility_reason = "stream_segment" if is_intermediate_segment else None
        if error_override is not None:
            capture_status = capture_status_override or "interrupted"
            visibility_reason = error_override
        elif not is_intermediate_segment and stream_err:
            capture_status = "capture_failed" if stream_err == "bridge_claim_timeout" else "interrupted"
            visibility_reason = str(stream_err)
        elif not is_intermediate_segment and getattr(flow, "error", None) is not None:
            capture_status = "interrupted"
            flow_err = getattr(flow, "error", None)
            visibility_reason = str(getattr(flow_err, "msg", flow_err))
        elif resp is None:
            capture_status = "interrupted"
            visibility_reason = "missing_response"

        spill_fh = meta.pop("deepsonar_stream_spill_fh", None)
        if spill_fh is not None:
            try:
                spill_fh.flush()
                spill_fh.close()
            except OSError:
                pass
        resp_spill_path: str | None = None
        resp_spill_sha256: str | None = None
        resp_spill_bytes = 0
        if segment_body is not None:
            resp_raw = segment_body
        else:
            raw_spill = meta.pop("deepsonar_stream_spill_path", None)
            spill_hash = meta.pop("deepsonar_stream_spill_hash", None)
            if isinstance(raw_spill, str) and raw_spill and Path(raw_spill).is_file():
                resp_spill_path = raw_spill
                resp_spill_bytes = Path(raw_spill).stat().st_size
                resp_spill_sha256 = spill_hash.hexdigest() if spill_hash is not None else None
                resp_raw = b""
            else:
                stream_chunks = meta.get("deepsonar_stream_chunks")
                if isinstance(stream_chunks, list) and stream_chunks:
                    resp_raw = b"".join(stream_chunks)
                elif meta.get("deepsonar_stream_segment_index", 0) > 0:
                    resp_raw = b""
                else:
                    resp_raw = (getattr(resp, "raw_content", b"") or b"") if resp is not None else b""

        if scrub_platform_credentials:
            req_url, req_path, req_headers, req_raw, _ = scrub_platform_credentials_from_request(
                url=req_url,
                path=req_path,
                headers=req_headers,
                body=req_raw,
                extra_secrets=self._known_platform_secrets,
            )
            if visibility_reason:
                visibility_reason, _ = scrub_platform_credentials_text(
                    visibility_reason,
                    self._known_platform_secrets,
                )

        metadata_only_tls = (
            scheme == "https"
            and self._tls_decryption_explicitly_denied
            and not self._tls_decryption_authorized
        )
        req_total_bytes = 0 if metadata_only_tls else len(req_raw)
        resp_total_bytes = 0 if metadata_only_tls else (resp_spill_bytes if resp_spill_path else len(resp_raw))
        shipper_payload: dict[str, Any] | None = None
        if metadata_only_tls:
            if error_override is None:
                capture_status = "plaintext_unavailable"
                visibility_reason = visibility_reason or "tls_decryption_disabled"
            if resp_spill_path:
                try:
                    Path(resp_spill_path).unlink(missing_ok=True)
                except OSError:
                    pass
            sha256, blob_bytes, blob_path = None, 0, None
            payload = None
            dns_evidence = None
            recorded_path = "/"
        else:
            req_spill_path: str | None = None
            if self._shipper is not None and len(req_raw) > self._blob_spill_threshold_bytes:
                spilled = self._write_spill_bytes(req_raw)
                if spilled is not None:
                    req_spill_path = str(spilled)
            if self._shipper is not None and resp_spill_path is None and len(resp_raw) > self._blob_spill_threshold_bytes:
                spilled = self._write_spill_bytes(resp_raw)
                if spilled is not None:
                    resp_spill_path = str(spilled)
                    resp_spill_bytes = len(resp_raw)
                    resp_spill_sha256 = hashlib.sha256(resp_raw).hexdigest()

            sanitized_req_headers = sanitize_headers(req_headers, traffic_class)
            sanitized_resp_headers = sanitize_headers(resp_headers, traffic_class) if resp is not None else []
            req_ct_clean = req_ct.split(";")[0].strip() if req_ct else "application/octet-stream"
            resp_ct_clean = content_type.split(";")[0].strip() if content_type else "application/octet-stream"

            local_req: dict[str, Any] = {
                "method": req_method,
                "url": req_url,
                "headers": sanitized_req_headers,
            }
            if req_spill_path is not None:
                local_req["body_bytes"] = len(req_raw)
                local_req["body_sha256"] = hashlib.sha256(req_raw).hexdigest()
            else:
                local_req["body_base64"] = base64.b64encode(req_raw).decode("ascii")

            local_resp: dict[str, Any] | None = None
            if resp is not None:
                local_resp = {
                    "status_code": getattr(resp, "status_code", None),
                    "headers": sanitized_resp_headers,
                }
                if resp_spill_path is not None:
                    local_resp["body_bytes"] = resp_spill_bytes
                    if resp_spill_sha256:
                        local_resp["body_sha256"] = resp_spill_sha256
                    if self._shipper is None:
                        # Local disk-only mode: preserve full spilled body under blobs/ with O(1) RAM.
                        try:
                            self.blobs_dir.mkdir(parents=True, exist_ok=True)
                            dest_name = f"{resp_spill_sha256 or secrets.token_hex(12)}.bin"
                            dest_path = self.blobs_dir / dest_name
                            if not dest_path.exists():
                                Path(resp_spill_path).replace(dest_path)
                            else:
                                Path(resp_spill_path).unlink(missing_ok=True)
                            local_resp["body_blob_path"] = str(dest_path)
                        except OSError:
                            local_resp["body_blob_path"] = resp_spill_path
                else:
                    local_resp["body_base64"] = base64.b64encode(resp_raw).decode("ascii")

            payload = {
                "kind": "dns" if is_doh else protocol,
                "request": local_req,
                "response": local_resp,
            }
            dns_evidence = None
            if is_doh:
                dns_evidence = {
                    "query_name": host or "unknown",
                    "query_type": "DOH",
                    "resolver": f"{host}:{port}" if host and port else (host or None),
                    "transport": "doh",
                    "rcode": str(getattr(resp, "status_code", "UNKNOWN")) if resp is not None else "ERROR",
                    "answers": [],
                    "encrypted": True,
                    "error": visibility_reason,
                }
                payload["dns"] = dns_evidence

            sha256, blob_bytes, blob_path = self._persist_blob(payload)
            if resp_spill_path is not None:
                blob_bytes += resp_spill_bytes
            if req_spill_path is not None:
                blob_bytes += len(req_raw)

            if self._shipper is not None:
                ship_req = dict(local_req)
                if req_spill_path is not None:
                    ship_req.pop("body_sha256", None)
                    ship_req["_spill_body"] = {
                        "path": req_spill_path,
                        "bytes": len(req_raw),
                        "content_type": req_ct_clean,
                    }
                ship_resp = dict(local_resp) if local_resp is not None else None
                if ship_resp is not None and resp_spill_path is not None:
                    ship_resp.pop("body_sha256", None)
                    ship_resp.pop("body_blob_path", None)
                    ship_resp["_spill_body"] = {
                        "path": resp_spill_path,
                        "bytes": resp_spill_bytes,
                        "content_type": resp_ct_clean,
                    }
                shipper_payload = {
                    "kind": payload["kind"],
                    "request": ship_req,
                    "response": ship_resp,
                    **({"dns": dns_evidence} if dns_evidence is not None else {}),
                }
            recorded_path = req_path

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
        prior_segments = int(meta.get("deepsonar_stream_segment_index", 0))
        resolved_stream_id = stream_id or meta.get("deepsonar_stream_id")
        segment_summary: dict[str, Any] = {}
        if segment_index is not None:
            segment_summary = {
                "stream_id": resolved_stream_id,
                "segment_index": segment_index,
                "segment_final": segment_final,
            }
        elif prior_segments > 0:
            segment_summary = {
                "stream_id": resolved_stream_id,
                "segment_index": prior_segments,
                "segment_final": True,
            }
        rec.update({
            "method": req_method,
            "scheme": scheme,
            "path_query": recorded_path,
            "status_code": getattr(resp, "status_code", None) if resp is not None else None,
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "tls_profile": meta.get("deepsonar_tls_profile"),
            **({"dns_evidence": dns_evidence} if dns_evidence is not None else {}),
            "summary": {
                "request_bytes": req_total_bytes,
                "response_bytes": resp_total_bytes,
                "platform_credentials_scrubbed": bool(scrub_platform_credentials),
                "tls_profile": meta.get("deepsonar_tls_profile"),
                **({"tls_custom_fp": True} if meta.get("deepsonar_tls_custom_fp") else {}),
                "streaming": bool(meta.get("deepsonar_streaming")),
                **segment_summary,
            },
        })
        return self._append_record(rec, raw_payload=shipper_payload if shipper_payload is not None else payload)

    def _ensure_egress_trace_tailer(self) -> None:
        if not self._capture_enabled or not self._egress_trace_log_path:
            return
        if self._egress_trace_tailer is not None:
            return
        tailer = _EgressTraceTailer(
            self._egress_trace_log_path,
            self.record_egress_trace_line,
        )
        self._egress_trace_tailer = tailer
        tailer.start()

    def _close_egress_trace_tailer(self) -> None:
        tailer = self._egress_trace_tailer
        self._egress_trace_tailer = None
        if tailer is not None:
            tailer.close()

    def running(self) -> None:
        if not (self._capture_enabled or self._impersonation_enabled):
            return
        self._ensure_egress_trace_tailer()
        try:
            options = getattr(__import__("mitmproxy"), "ctx").options
        except Exception:
            return
        apply_stream_large_bodies_option(options, self._stream_large_bodies_spec)
        apply_tls_server_options(
            options,
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_CIPHERS"),
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_MIN"),
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_SERVER_MAX"),
        )

    def _set_flow_response(self, flow: Any, status_code: int, body: bytes, headers: list[tuple[str, str]]) -> None:
        raw_headers = [
            (k.encode("latin1", "replace"), v.encode("latin1", "replace"))
            for k, v in headers
        ]
        try:
            http_mod = __import__("mitmproxy.http", fromlist=["Response"])
            flow.response = http_mod.Response.make(status_code, body, raw_headers)
        except Exception:
            if self._response_factory is not None:
                flow.response = self._response_factory(status_code, body, headers)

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
        reason_prefix, capture_status = classify_tls_failure(exc)
        raw_reason = f"{reason_prefix}:{exc}"
        reason, _ = scrub_platform_credentials_text(raw_reason, self._known_platform_secrets)
        if not self._capture_enabled:
            try:
                flow_mod = __import__("mitmproxy.flow", fromlist=["Error"])
                flow.error = flow_mod.Error(reason)
            except Exception:
                pass
            if hasattr(flow, "kill"):
                flow.kill()
            return
        if reason_prefix in ("tls_verify_failed", "tls_handshake_failed", "tls_handshake_timeout"):
            if self._can_retain_tls_failure_request_payload(traffic_class):
                # Persist the already-decrypted target request (response=None) only when capture and
                # TLS decryption are explicitly authorized, after scrubbing any platform credentials.
                self.record_http_flow(
                    flow,
                    error_override=reason,
                    capture_status_override=capture_status,
                    scrub_platform_credentials=True,
                )
            else:
                scheme = str(getattr(req, "scheme", "https") or "https").lower()
                raw_path = str(getattr(req, "path", "/") or "/")
                clean_path, _ = scrub_platform_credentials_text(raw_path, self._known_platform_secrets)
                rec = self._base_record(
                    traffic_class=traffic_class,
                    protocol="https" if scheme == "https" else "http",
                    capture_status=capture_status,
                    target_host=host,
                    target_port=getattr(req, "port", None),
                    visibility_reason=reason,
                    observed_proxy_entry=os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY") or "mitmproxy:18081",
                )
                rec.update({
                    "method": getattr(req, "method", None),
                    "scheme": scheme,
                    "path_query": clean_path,
                    "summary": {
                        "platform_credentials_scrubbed": True,
                        "tls_profile": meta.get("deepsonar_tls_profile"),
                    },
                })
                self._append_record(rec)
        else:
            try:
                flow_mod = __import__("mitmproxy.flow", fromlist=["Error"])
                flow.error = flow_mod.Error(reason)
            except Exception:
                pass
            self.record_http_flow(
                flow,
                error_override=reason,
                scrub_platform_credentials=True,
            )
        if hasattr(flow, "kill"):
            flow.kill()

    async def request(self, flow: Any) -> None:
        req = getattr(flow, "request", None)
        if req is None or getattr(flow, "response", None) is not None or not (self._capture_enabled or self._impersonation_enabled):
            return
        if self._is_internal_ingest_request(req):
            return
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        controls = resolve_tls_fingerprint_controls(
            req,
            os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_TLS_IMPERSONATE"),
        )
        strip_tls_impersonate_header(getattr(req, "headers", None))
        profile = controls["profile"]
        ja3 = controls["ja3"]
        akamai = controls["akamai"]
        extra_fp = controls["extra_fp"]
        has_custom_fp = bool(ja3 or akamai or extra_fp)
        meta = _flow_meta(flow)
        meta["deepsonar_tls_profile"] = profile or ("custom" if has_custom_fp else None)
        if has_custom_fp:
            meta["deepsonar_tls_custom_fp"] = True
        if controls["error"] is not None:
            if traffic_class == "target" and str(getattr(req, "scheme", "") or "").lower() == "https":
                err_body = json.dumps(
                    {"error": controls["error"]},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ).encode("utf-8")
                self._set_flow_response(
                    flow,
                    400,
                    err_body,
                    [("content-type", "application/json; charset=utf-8"), ("x-deepsonar-repair-feedback", "1")],
                )
            return
        if not should_impersonate_request(req, traffic_class, profile, has_custom_fp=has_custom_fp):
            return
        try:
            fwd_kwargs: dict[str, Any] = {
                "async_session_factory": self._async_session_factory,
                "session_pool": self._impersonate_sessions,
                "handshake_retry_delays_s": self._handshake_retry_delays_s,
                "stream_large_body_bytes": self._stream_large_body_bytes,
            }
            if ja3 is not None:
                fwd_kwargs["ja3"] = ja3
            if akamai is not None:
                fwd_kwargs["akamai"] = akamai
            if extra_fp is not None:
                fwd_kwargs["extra_fp"] = extra_fp
            result = await forward_with_tls_impersonation(
                req,
                profile,
                **fwd_kwargs,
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
        self._set_flow_response(flow, result.status_code, result.content, result.headers)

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

    async def _close_impersonate_sessions(self) -> None:
        buckets = list(self._impersonate_sessions.values())
        self._impersonate_sessions.clear()
        for bucket in buckets:
            if isinstance(bucket, deque):
                while bucket:
                    raw_sess, _entered = bucket.popleft()
                    await _close_async_session(raw_sess)
            elif isinstance(bucket, tuple) and len(bucket) == 2:
                await _close_async_session(bucket[0])

    async def aclose(self) -> None:
        self._close_egress_trace_tailer()
        await self._close_impersonate_sessions()
        await self._stream_bridge.aclose()
        if self._shipper is not None:
            self._shipper.close()

    def done(self) -> None:
        self._close_egress_trace_tailer()
        if self._shipper is not None:
            self._shipper.close()
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self._close_impersonate_sessions())
            loop.create_task(self._stream_bridge.aclose())
        except RuntimeError:
            self._impersonate_sessions.clear()

    def _record_dns_flow(self, flow: Any, *, failed: bool = False) -> dict[str, Any] | None:
        if not self._capture_enabled:
            return None
        req = getattr(flow, "request", None)
        resp = getattr(flow, "response", None)
        questions = getattr(req, "questions", None) or []
        q0 = questions[0] if questions else None
        qname = str(getattr(q0, "name", "") or getattr(req, "question", None) or "unknown").rstrip(".") or "unknown"
        raw_qtype = getattr(q0, "type", None)
        qtype = _DNS_QTYPES.get(int(raw_qtype), str(raw_qtype)) if isinstance(raw_qtype, int) else str(raw_qtype or "A")
        transport_raw = str(getattr(getattr(flow, "server_conn", None), "transport_protocol", "") or "udp").lower()
        transport = "tcp" if "tcp" in transport_raw else "udp"
        protocol = "dns_tcp" if transport == "tcp" else "dns_udp"
        peer = getattr(getattr(flow, "server_conn", None), "peername", None) or getattr(
            getattr(flow, "server_conn", None), "address", None
        )
        resolver_ip = peer[0] if isinstance(peer, (list, tuple)) and peer else None
        resolver_port = int(peer[1]) if isinstance(peer, (list, tuple)) and len(peer) > 1 and isinstance(peer[1], int) else 53
        resolver = f"{resolver_ip}:{resolver_port}" if resolver_ip else None
        answers: list[str] = []
        if resp is not None:
            for ans in getattr(resp, "answers", None) or []:
                val = getattr(ans, "ipv4_address", None) or getattr(ans, "ipv6_address", None) or getattr(ans, "domain_name", None) or getattr(ans, "data", None)
                if val is not None:
                    text = val.decode("utf-8", "replace") if isinstance(val, (bytes, bytearray)) else str(val)
                    if text:
                        answers.append(text[:255])
        raw_rc = getattr(resp, "response_code", None) if resp is not None else None
        rcode = _DNS_RCODES.get(int(raw_rc), str(raw_rc)) if isinstance(raw_rc, int) else ("ERROR" if failed or resp is None else str(raw_rc or "NOERROR"))
        err_obj = getattr(flow, "error", None)
        err_msg = str(getattr(err_obj, "msg", err_obj)) if err_obj is not None else ("dns_no_response" if failed or resp is None else None)
        dns_evidence = {
            "query_name": qname,
            "query_type": qtype,
            "resolver": resolver,
            "transport": transport,
            "rcode": rcode,
            "answers": answers,
            "encrypted": False,
            "error": err_msg,
        }
        capture_status = "interrupted" if (failed or err_obj is not None or resp is None) else "complete"
        payload = {"kind": "dns", "dns": dns_evidence}
        sha256, blob_bytes, blob_path = self._persist_blob(payload)
        rec = self._base_record(
            traffic_class="dns",
            protocol=protocol,
            capture_status=capture_status,
            target_host=qname,
            target_port=resolver_port,
            visibility_reason=err_msg,
            observed_proxy_entry="mitmproxy:dns",
            observed_target_ip=resolver_ip,
        )
        rec["path_evidence"]["dns_candidates"] = answers
        rec.update({
            "dns_evidence": dns_evidence,
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "summary": {"query_name": qname, "query_type": qtype, "rcode": rcode, "answer_count": len(answers)},
        })
        return self._append_record(rec, raw_payload=payload)

    def dns_response(self, flow: Any) -> None:
        self._record_dns_flow(flow, failed=False)

    def dns_error(self, flow: Any) -> None:
        self._record_dns_flow(flow, failed=True)

    def _record_transport_flow(self, flow: Any, *, transport: str) -> dict[str, Any] | None:
        if not self._capture_enabled:
            return None
        server_conn = getattr(flow, "server_conn", None)
        peer = getattr(server_conn, "peername", None) or getattr(server_conn, "address", None)
        sni = getattr(server_conn, "sni", None)
        peer_ip = peer[0] if isinstance(peer, (list, tuple)) and peer else None
        peer_port = int(peer[1]) if isinstance(peer, (list, tuple)) and len(peer) > 1 and isinstance(peer[1], int) else None
        host = sni or peer_ip
        sock = getattr(server_conn, "sockname", None)
        sock_ip = sock[0] if isinstance(sock, (list, tuple)) and sock else None
        bytes_sent = 0
        bytes_received = 0
        sample = bytearray()
        for msg in getattr(flow, "messages", None) or []:
            content = getattr(msg, "content", b"") or b""
            raw = content if isinstance(content, (bytes, bytearray)) else str(content).encode("utf-8", "replace")
            if getattr(msg, "from_client", False):
                bytes_sent += len(raw)
            else:
                bytes_received += len(raw)
            if len(sample) < _TRANSPORT_SAMPLE_MAX_BYTES:
                sample.extend(raw[: _TRANSPORT_SAMPLE_MAX_BYTES - len(sample)])
        is_dot = transport == "tcp" and peer_port == 853
        protocol = "doh_dot" if is_dot else ("udp" if transport == "udp" else "tcp")
        traffic_class = "dns" if is_dot else "other"
        err_obj = getattr(flow, "error", None)
        err_msg = str(getattr(err_obj, "msg", err_obj)) if err_obj is not None else None
        capture_status = "interrupted" if err_obj is not None else ("plaintext_unavailable" if is_dot else "complete")
        payload = {
            "kind": "transport",
            "transport": {
                "protocol_hint": "dot" if is_dot else transport,
                "bytes_sent": bytes_sent,
                "bytes_received": bytes_received,
                "sample_base64": base64.b64encode(bytes(sample)).decode("ascii") if sample else None,
            },
        }
        sha256, blob_bytes, blob_path = self._persist_blob(payload)
        rec = self._base_record(
            traffic_class=traffic_class,
            protocol=protocol,
            capture_status=capture_status,
            target_host=host,
            target_port=peer_port,
            visibility_reason=err_msg or ("dot_encrypted_transport" if is_dot else None),
            observed_proxy_entry="mitmproxy:18081",
            observed_target_ip=peer_ip,
            observed_egress_ip=sock_ip,
        )
        rec.update({
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "summary": {"bytes_sent": bytes_sent, "bytes_received": bytes_received, "transport": transport},
        })
        return self._append_record(rec, raw_payload=payload)

    def tcp_end(self, flow: Any) -> None:
        self._record_transport_flow(flow, transport="tcp")

    def udp_end(self, flow: Any) -> None:
        self._record_transport_flow(flow, transport="udp")

    def record_egress_trace_line(self, line: str) -> dict[str, Any] | None:
        if not self._capture_enabled:
            return None
        parsed = parse_egress_trace_line(line)
        if not parsed or parsed.get("event") != "flow":
            return None
        host = parsed.get("target_host")
        port = parsed.get("target_port")
        protocol = parsed.get("protocol", "tcp")
        rec = self._base_record(
            traffic_class="dns" if protocol == "doh_dot" else "other",
            protocol=protocol,
            capture_status="plaintext_unavailable" if protocol == "doh_dot" else "complete",
            target_host=host,
            target_port=port,
            visibility_reason="egress_trace_metadata_only",
            observed_proxy_entry="opensandbox:egress-trace",
            observed_target_ip=host,
        )
        rec["summary"] = {"egress_trace_state": parsed.get("state"), "egress_trace_detail": parsed.get("detail")}
        return self._append_record(rec)

    @staticmethod
    def _encode_ws_messages(raw_messages: list[Any]) -> list[dict[str, Any]]:
        encoded: list[dict[str, Any]] = []
        for msg in raw_messages:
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
            encoded.append({
                "from_client": bool(getattr(msg, "from_client", False)),
                "opcode": opcode,
                "payload_base64": base64.b64encode(
                    content if isinstance(content, (bytes, bytearray)) else str(content).encode("utf-8")
                ).decode("ascii"),
            })
        return encoded

    def _advance_ws_window(self, flow: Any, raw_messages: Any) -> tuple[int, int, int, int]:
        """Inspect only newly arrived WS frames in O(delta) time without copying history or imposing byte caps."""
        meta = _flow_meta(flow)
        total = len(raw_messages) if raw_messages is not None else 0
        seen = int(meta.get("deepsonar_ws_seen_count", 0))
        flushed = int(meta.get("deepsonar_ws_flushed_count", 0))
        accepted_end = int(meta.get("deepsonar_ws_accepted_count", flushed))
        pending_bytes = int(meta.get("deepsonar_ws_pending_bytes", 0))
        total_bytes = int(meta.get("deepsonar_ws_total_bytes", 0))

        for idx in range(seen, total):
            msg = raw_messages[idx]
            content = getattr(msg, "content", b"") or b""
            frame_bytes = len(content) if isinstance(content, (bytes, bytearray)) else len(str(content).encode("utf-8"))
            total_bytes += frame_bytes
            pending_bytes += frame_bytes
            accepted_end = idx + 1

        meta["deepsonar_ws_seen_count"] = total
        meta["deepsonar_ws_accepted_count"] = accepted_end
        meta["deepsonar_ws_pending_bytes"] = pending_bytes
        meta["deepsonar_ws_total_bytes"] = total_bytes
        return flushed, accepted_end, pending_bytes, total_bytes

    def websocket_message(self, flow: Any) -> None:
        if not self._capture_enabled:
            return
        ws = getattr(flow, "websocket", None)
        if ws is None:
            return
        raw_messages = getattr(ws, "messages", None)
        if not raw_messages:
            return
        meta = _flow_meta(flow)
        flushed, accepted_end, pending_bytes, _total_bytes = self._advance_ws_window(flow, raw_messages)
        pending_count = max(0, accepted_end - flushed)
        if pending_count == 0:
            return
        hit_frames = self.ws_segment_frames > 0 and pending_count >= self.ws_segment_frames
        hit_bytes = self.ws_segment_bytes > 0 and pending_bytes >= self.ws_segment_bytes
        if not (hit_frames or hit_bytes):
            return
        req = flow.request
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        port = getattr(req, "port", None)
        scheme = getattr(req, "scheme", "https")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        stream_id = meta.setdefault("deepsonar_stream_id", secrets.token_hex(8))
        seg_idx = int(meta.get("deepsonar_ws_segment_index", 0))
        encoded = self._encode_ws_messages(raw_messages[flushed:accepted_end])
        payload = {
            "kind": "wss" if scheme == "https" else "ws",
            "ws_frames": encoded,
        }
        sha256, blob_bytes, blob_path = self._persist_blob(payload)
        rec = self._base_record(
            traffic_class=traffic_class,
            protocol="wss" if scheme == "https" else "ws",
            capture_status="complete",
            target_host=host,
            target_port=port,
            visibility_reason="ws_segment",
            observed_proxy_entry="mitmproxy:18081",
        )
        rec.update({
            "method": "GET",
            "scheme": "wss" if scheme == "https" else "ws",
            "path_query": getattr(req, "path", "/"),
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "summary": {
                "frame_count": len(encoded),
                "stream_id": stream_id,
                "segment_index": seg_idx,
                "segment_final": False,
            },
        })
        meta["deepsonar_ws_flushed_count"] = accepted_end
        meta["deepsonar_ws_pending_bytes"] = 0
        meta["deepsonar_ws_segment_index"] = seg_idx + 1
        self._append_record(rec, raw_payload=payload)

    def websocket_end(self, flow: Any) -> None:
        if not self._capture_enabled:
            return
        req = flow.request
        ws = getattr(flow, "websocket", None)
        host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        port = getattr(req, "port", None)
        scheme = getattr(req, "scheme", "https")
        traffic_class = classify_traffic(host, self.control_hosts, self.gateway_hosts)
        meta = _flow_meta(flow)
        seg_idx = int(meta.get("deepsonar_ws_segment_index", 0))
        raw_messages = getattr(ws, "messages", None) if ws is not None else None
        flushed, accepted_end, _pending_bytes, _total_bytes = self._advance_ws_window(flow, raw_messages)
        messages = self._encode_ws_messages(raw_messages[flushed:accepted_end]) if raw_messages and accepted_end > flushed else []
        close_code = getattr(ws, "close_code", None) if ws is not None else None
        close_reason = getattr(ws, "close_reason", "") if ws is not None else ""
        abnormal = close_code is None or close_code not in (1000, 1001)
        capture_status = "interrupted" if abnormal else "complete"
        payload = {
            "kind": "wss" if scheme == "https" else "ws",
            "ws_frames": messages,
            "ws_close": {"code": close_code, "reason": close_reason or "", "abnormal": abnormal},
        }
        sha256, blob_bytes, blob_path = self._persist_blob(payload)
        visibility_reason = "abnormal_close" if abnormal else None
        rec = self._base_record(
            traffic_class=traffic_class,
            protocol="wss" if scheme == "https" else "ws",
            capture_status=capture_status,
            target_host=host,
            target_port=port,
            visibility_reason=visibility_reason,
            observed_proxy_entry="mitmproxy:18081",
        )
        segment_summary: dict[str, Any] = {}
        if seg_idx > 0:
            segment_summary = {
                "stream_id": meta.get("deepsonar_stream_id"),
                "segment_index": seg_idx,
                "segment_final": True,
            }
        rec.update({
            "method": "GET",
            "scheme": "wss" if scheme == "https" else "ws",
            "path_query": getattr(req, "path", "/"),
            "blob_sha256": sha256,
            "blob_bytes": blob_bytes,
            "blob_path": blob_path,
            "summary": {
                "frame_count": len(messages),
                "close_code": close_code,
                "close_reason": close_reason,
                **segment_summary,
            },
        })
        meta["deepsonar_ws_flushed_count"] = accepted_end
        meta["deepsonar_ws_pending_bytes"] = 0
        self._append_record(rec, raw_payload=payload)

    def tls_failed_server(self, data: Any) -> None:
        if not self._capture_enabled:
            return
        conn = getattr(data, "conn", None)
        sni = getattr(conn, "sni", None)
        addr = getattr(conn, "address", None)
        host = sni or (addr[0] if isinstance(addr, (list, tuple)) and addr else None)
        port = addr[1] if isinstance(addr, (list, tuple)) and len(addr) > 1 else None
        raw_err = str(getattr(conn, "error", "unknown"))
        reason_prefix, capture_status = classify_tls_failure(raw_err)
        if reason_prefix == "upstream_error":
            reason_prefix = "tls_handshake_failed"
            capture_status = "plaintext_unavailable"
        rec = self._base_record(
            traffic_class=classify_traffic(host or "", self.control_hosts, self.gateway_hosts),
            protocol="https",
            capture_status=capture_status,
            target_host=host,
            target_port=port,
            visibility_reason=f"{reason_prefix}:{raw_err}",
            observed_proxy_entry="mitmproxy:18081",
        )
        self._append_record(rec)


addons = [DeepSonarTrafficAuditAddon()]
