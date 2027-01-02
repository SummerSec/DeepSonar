"""Unit tests for the passive OpenSandbox mitmproxy traffic audit addon (#1484)."""

from __future__ import annotations

import asyncio
import base64
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

_ADDON_PATH = Path(__file__).resolve().with_name("traffic_audit_addon.py")
_SPEC = importlib.util.spec_from_file_location("traffic_audit_addon", _ADDON_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MOD)
DeepSonarTrafficAuditAddon = _MOD.DeepSonarTrafficAuditAddon


class _Headers(dict):
    pass


class TlsServerOptionTests(unittest.TestCase):
    def test_sets_supported_server_options_and_ignores_unknown_versions(self) -> None:
        missing = SimpleNamespace()
        self.assertEqual(_MOD.apply_tls_server_options(missing, "ECDHE", "TLS1.2", "TLS1.3"), [])
        options = SimpleNamespace(ciphers_server="", tls_version_server_min="", tls_version_server_max="")
        applied = _MOD.apply_tls_server_options(
            options, "ECDHE-RSA-AES128-GCM-SHA256", "tls1.2", "TLS1_3"
        )
        self.assertEqual(applied, ["ciphers_server", "tls_version_server_min", "tls_version_server_max"])
        self.assertEqual(options.ciphers_server, "ECDHE-RSA-AES128-GCM-SHA256")
        self.assertEqual(options.tls_version_server_min, "TLS1_2")
        self.assertEqual(options.tls_version_server_max, "TLS1_3")
        rejected = SimpleNamespace(ciphers_server="", tls_version_server_min="keep")
        self.assertEqual(_MOD.apply_tls_server_options(rejected, "bad\ncipher", "ssl3", None), [])
        self.assertEqual(rejected.ciphers_server, "")
        self.assertEqual(rejected.tls_version_server_min, "keep")

    def test_impersonation_filter_and_async_forward_helper(self) -> None:
        req_headers = SimpleNamespace(
            fields=[
                (b"Accept", b"application/json"),
                (b"Host", b"target.local"),
                (b"Cookie", b"a=1"),
                (b"Cookie", b"b=2"),
            ]
        )
        http_req = SimpleNamespace(
            scheme="https",
            method="POST",
            pretty_url="https://target.local/v1/check",
            headers=req_headers,
            raw_content=b'{"a":1}',
        )
        self.assertTrue(_MOD.should_impersonate_request(http_req, "target", "chrome"))
        self.assertFalse(_MOD.should_impersonate_request(http_req, "target", "off"))
        self.assertFalse(_MOD.should_impersonate_request(http_req, "model_gateway", "chrome"))
        plain_http_req = SimpleNamespace(scheme="http", headers={"Accept": "application/json"})
        self.assertFalse(_MOD.should_impersonate_request(plain_http_req, "target", "chrome"))
        ws_req = SimpleNamespace(scheme="https", headers={"Upgrade": "websocket"})
        self.assertFalse(_MOD.should_impersonate_request(ws_req, "target", "chrome"))
        sse_req = SimpleNamespace(scheme="https", headers={"Accept": "text/event-stream"})
        self.assertFalse(_MOD.should_impersonate_request(sse_req, "target", "chrome"))
        override_req = SimpleNamespace(
            scheme="https",
            headers={"X-DeepSonar-TLS-Impersonate": "safari"},
        )
        self.assertEqual(_MOD.resolve_tls_impersonate_profile(override_req, "chrome"), "safari")
        unknown_req = SimpleNamespace(
            scheme="https",
            headers={"X-DeepSonar-TLS-Impersonate": "not-a-profile"},
        )
        self.assertEqual(_MOD.resolve_tls_impersonate_profile(unknown_req, "chrome"), "chrome")
        mutable = {"X-DeepSonar-TLS-Impersonate": "off", "Accept": "application/json"}
        _MOD.strip_tls_impersonate_header(mutable)
        self.assertEqual(mutable, {"Accept": "application/json"})

        seen: dict[str, object] = {}

        class _FakeResponse:
            def __init__(self, content_type: str = "application/json") -> None:
                self.status_code = 200
                self.primary_ip = "203.0.113.10"
                self.local_ip = "10.0.0.2"
                self.headers = SimpleNamespace(
                    fields=[
                        (b"Content-Type", content_type.encode("latin1")),
                        (b"Content-Encoding", b"gzip"),
                        (b"Content-Length", b"999"),
                        (b"Connection", b"keep-alive"),
                        (b"Set-Cookie", b"s1=1"),
                        (b"Set-Cookie", b"s2=2"),
                    ]
                )

            async def acontent(self) -> bytes:
                return b'{"ok":true}'

            async def aclose(self) -> None:
                seen["closed"] = True

        class _FakeAsyncSession:
            def __init__(self, impersonate: str) -> None:
                seen["impersonate"] = impersonate

            async def __aenter__(self) -> "_FakeAsyncSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            async def request(self, **kwargs: object) -> _FakeResponse:
                seen["kwargs"] = kwargs
                return _FakeResponse()

        res = asyncio.run(
            _MOD.forward_with_tls_impersonation(
                http_req,
                "chrome",
                async_session_factory=_FakeAsyncSession,
                upstream_proxy="http://127.0.0.1:8888",
            )
        )
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res.status_code, 200)
        self.assertEqual(
            res.headers,
            [("Content-Type", "application/json"), ("Set-Cookie", "s1=1"), ("Set-Cookie", "s2=2")],
        )
        self.assertEqual(res.content, b'{"ok":true}')
        self.assertEqual(res.primary_ip, "203.0.113.10")
        self.assertEqual(res.local_ip, "10.0.0.2")
        self.assertIs(seen.get("closed"), True)
        self.assertEqual(seen["impersonate"], "chrome")
        kwargs = seen["kwargs"]
        assert isinstance(kwargs, dict)
        self.assertEqual(
            kwargs["headers"],
            [("Accept", "application/json"), ("Cookie", "a=1"), ("Cookie", "b=2")],
        )
        self.assertEqual(kwargs["proxy"], "http://127.0.0.1:8888")
        self.assertIs(kwargs["verify"], True)
        self.assertIs(kwargs["allow_redirects"], False)
        self.assertIs(kwargs["stream"], True)

        class _SseAsyncSession(_FakeAsyncSession):
            async def __aexit__(self, *_args: object) -> None:
                seen["sse_session_closed"] = True

            async def request(self, **kwargs: object) -> _FakeResponse:
                seen["sse_kwargs"] = kwargs
                prev = seen.get("sse_calls")
                seen["sse_calls"] = (prev + 1) if isinstance(prev, int) else 1
                return _FakeResponse(content_type="text/event-stream; charset=utf-8")

        get_req = SimpleNamespace(
            scheme="https",
            method="GET",
            pretty_url="https://target.local/events",
            headers={"Accept": "*/*"},
            raw_content=b"",
        )

        async def _check_live_sse_handle() -> None:
            sse_handle = await _MOD.forward_with_tls_impersonation(
                get_req,
                "chrome",
                async_session_factory=_SseAsyncSession,
            )
            self.assertIsInstance(sse_handle, _MOD.ImpersonatedStreamHandle)
            assert isinstance(sse_handle, _MOD.ImpersonatedStreamHandle)
            self.assertTrue(sse_handle.streaming)
            self.assertFalse(sse_handle.closed)
            self.assertEqual(sse_handle.status_code, 200)
            self.assertEqual(seen["sse_calls"], 1)
            self.assertIsNone(seen.get("sse_session_closed"))
            chunks = [c async for c in sse_handle.iter_chunks()]
            self.assertEqual(chunks, [b'{"ok":true}'])
            await sse_handle.aclose()
            self.assertTrue(sse_handle.closed)
            self.assertIs(seen.get("sse_session_closed"), True)

        asyncio.run(_check_live_sse_handle())

        class _ChunkResponse:
            status_code = 201
            primary_ip = "203.0.113.20"
            local_ip = "10.0.0.9"
            headers = SimpleNamespace(fields=[(b"Content-Type", b"application/octet-stream")])

            async def aiter_content(self):
                yield b"ab"
                yield b"cd"

            async def aclose(self) -> None:
                seen["chunk_closed"] = True

        class _ChunkSession:
            def __init__(self, impersonate: str) -> None:
                seen["chunk_impersonate"] = impersonate

            async def __aenter__(self) -> "_ChunkSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            async def request(self, **kwargs: object) -> _ChunkResponse:
                seen["chunk_kwargs"] = kwargs
                return _ChunkResponse()

        post_req = SimpleNamespace(
            scheme="https",
            method="POST",
            pretty_url="https://target.local/upload",
            headers={"Content-Type": "application/octet-stream"},
            raw_content=b"body",
        )
        chunk_res = asyncio.run(
            _MOD.forward_with_tls_impersonation(
                post_req,
                "safari",
                async_session_factory=_ChunkSession,
            )
        )
        self.assertIsNotNone(chunk_res)
        assert chunk_res is not None
        self.assertEqual(chunk_res.content, b"abcd")
        self.assertEqual(chunk_res.tls_profile, "safari")
        self.assertIs(seen.get("chunk_closed"), True)

    def test_addon_request_records_ips_and_handles_tls_errors(self) -> None:
        class _OkSession:
            def __init__(self, impersonate: str) -> None:
                self.impersonate = impersonate

            async def __aenter__(self) -> "_OkSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            async def request(self, **_kwargs: object) -> SimpleNamespace:
                async def _acontent() -> bytes:
                    return b"impersonated-ok"

                async def _aclose() -> None:
                    return None

                return SimpleNamespace(
                    status_code=200,
                    headers=[("Content-Type", "text/plain")],
                    primary_ip="198.51.100.7",
                    local_ip="10.10.0.5",
                    acontent=_acontent,
                    aclose=_aclose,
                )

        class _TlsFailSession(_OkSession):
            async def request(self, **_kwargs: object) -> SimpleNamespace:
                raise RuntimeError("SSL certificate problem: unable to get local issuer certificate")

        def _mk_resp(status: int, content: bytes, headers: list[tuple[str, str]]) -> SimpleNamespace:
            return SimpleNamespace(status_code=status, raw_content=content, headers=headers, stream=False)

        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                response_factory=_mk_resp,
                async_session_factory=_OkSession,
            )
            flow = SimpleNamespace(
                request=SimpleNamespace(
                    pretty_host="target.local",
                    host="target.local",
                    port=443,
                    scheme="https",
                    method="GET",
                    path="/hello",
                    pretty_url="https://target.local/hello",
                    headers={"Accept": "text/plain"},
                    raw_content=b"",
                ),
                response=None,
                error=None,
                server_conn=None,
                metadata={},
            )
            asyncio.run(addon.request(flow))
            self.assertIsNotNone(flow.response)
            addon.response(flow)
            lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 1)
            first = json.loads(lines[0])
            self.assertEqual(first["observed_target_ip"], "198.51.100.7")
            self.assertEqual(first["observed_egress_ip"], "10.10.0.5")

            fail_addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                response_factory=_mk_resp,
                async_session_factory=_TlsFailSession,
            )
            killed: list[bool] = []
            fail_flow = SimpleNamespace(
                request=flow.request,
                response=None,
                error=None,
                server_conn=None,
                metadata={},
                kill=lambda: killed.append(True),
            )
            asyncio.run(fail_addon.request(fail_flow))
            fail_addon.error(fail_flow)
            lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 2)
            second = json.loads(lines[1])
            self.assertEqual(second["capture_status"], "plaintext_unavailable")
            self.assertIn("tls_verify_failed:", second["visibility_reason"])
            self.assertEqual(killed, [True])

            class _UpstreamFailSession(_OkSession):
                async def request(self, **_kwargs: object) -> SimpleNamespace:
                    raise TimeoutError("connection timed out after 30s")

            up_addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                response_factory=_mk_resp,
                async_session_factory=_UpstreamFailSession,
            )
            up_killed: list[bool] = []
            up_flow = SimpleNamespace(
                request=flow.request,
                response=None,
                error=None,
                server_conn=None,
                metadata={},
                kill=lambda: up_killed.append(True),
            )
            asyncio.run(up_addon.request(up_flow))
            self.assertNotIsInstance(up_flow.error, str)
            up_addon.error(up_flow)
            lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(lines), 3)
            third = json.loads(lines[2])
            self.assertEqual(third["capture_status"], "interrupted")
            self.assertIn("upstream_error:", third["visibility_reason"])
            self.assertEqual(up_killed, [True])


def _make_flow(
    *,
    host: str = "target.local",
    port: int = 443,
    scheme: str = "https",
    path: str = "/api/items?token=keep-for-target",
    req_headers: dict[str, str] | None = None,
    req_body: bytes = b'{"hello":"world"}',
    resp_status: int = 200,
    resp_headers: dict[str, str] | None = None,
    resp_body: bytes = b'{"ok":true}',
    error: str | None = None,
) -> SimpleNamespace:
    req = SimpleNamespace(
        pretty_host=host,
        host=host,
        port=port,
        scheme=scheme,
        method="POST",
        path=path,
        pretty_url=f"{scheme}://{host}:{port}{path}",
        headers=_Headers(req_headers or {"Authorization": "Bearer target-secret"}),
        raw_content=req_body,
    )
    resp = SimpleNamespace(
        status_code=resp_status,
        headers=_Headers(resp_headers or {"Content-Type": "application/json"}),
        raw_content=resp_body,
        stream=False,
    )
    return SimpleNamespace(
        request=req,
        response=resp,
        error=error,
        server_conn=SimpleNamespace(peername=("127.0.0.1", port), sockname=("127.0.0.1", 51234)),
    )


class TrafficAuditAddonTests(unittest.TestCase):
    def test_dormant_without_out_dir(self) -> None:
        old = os.environ.pop("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR", None)
        try:
            addon = DeepSonarTrafficAuditAddon()
            self.assertFalse(addon._capture_enabled)
            flow = _make_flow()
            before = bytes(flow.response.raw_content)
            self.assertIsNone(addon.record_http_flow(flow))
            asyncio.run(addon.request(flow))
            self.assertEqual(flow.response.raw_content, before)
            self.assertFalse(addon.manifest_path.exists())
        finally:
            if old is not None:
                os.environ["DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR"] = old

    def test_target_traffic_retains_unredacted_raw_payload_and_is_passive(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                control_hosts={"scheduler.internal"},
                gateway_hosts={"deepsonar-gateway-proxy"},
                job_id="job-1",
                attempt_id="att-1",
                agent_instance_id="agent-main",
                agent_role="audit",
            )
            flow = _make_flow()
            before_req = bytes(flow.request.raw_content)
            before_resp = bytes(flow.response.raw_content)
            rec = addon.record_http_flow(flow)
            self.assertEqual(flow.request.raw_content, before_req)
            self.assertEqual(flow.response.raw_content, before_resp)
            self.assertEqual(rec["traffic_class"], "target")
            self.assertEqual(rec["capture_status"], "complete")
            blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
            self.assertIn(["Authorization", "Bearer target-secret"], blob["request"]["headers"])
            self.assertEqual(base64.b64decode(blob["request"]["body_base64"]), before_req)

    def test_platform_control_and_gateway_keep_record_and_raw_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                control_hosts={"scheduler.internal"},
                gateway_hosts={"deepsonar-gateway-proxy"},
                job_id="job-1",
                attempt_id="att-1",
            )
            flow = _make_flow(
                host="deepsonar-gateway-proxy",
                port=8080,
                scheme="http",
                path="/gateway/v1/messages?secret=xyz",
                req_headers={
                    "Authorization": "Bearer job-gateway-secret-token",
                    "X-DeepSonar-Job-Token": "job-cap-secret",
                    "Content-Type": "application/json",
                },
                req_body=b"secret-prompt-and-token",
            )
            rec = addon.record_http_flow(flow)
            self.assertEqual(rec["traffic_class"], "model_gateway")
            self.assertEqual(rec["attribution_status"], "unknown")
            self.assertEqual(rec["path_query"], "/gateway/v1/messages?secret=xyz")
            blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
            header_text = json.dumps(blob["request"]["headers"])
            self.assertIn("job-gateway-secret-token", header_text)
            self.assertIn("job-cap-secret", header_text)
            self.assertEqual(base64.b64decode(blob["request"]["body_base64"]), b"secret-prompt-and-token")
            self.assertIn("secret=xyz", blob["request"]["url"])

    def test_large_payload_saved_without_byte_quota_truncation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp)
            body = b"A" * (128 * 1024)
            flow = _make_flow(resp_body=body)
            rec = addon.record_http_flow(flow)
            assert rec is not None
            self.assertEqual(rec["capture_status"], "complete")
            self.assertIsNone(rec["visibility_reason"])
            self.assertIsNotNone(rec["blob_sha256"])
            blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
            self.assertEqual(base64.b64decode(blob["response"]["body_base64"]), body)

    def test_sse_sets_streaming_and_tls_failure_records_gap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp)
            flow = _make_flow(resp_headers={"Content-Type": "text/event-stream"}, resp_body=b"")
            addon.responseheaders(flow)
            self.assertTrue(callable(flow.response.stream))
            self.assertEqual(flow.response.stream(b"data: hello\n\n"), b"data: hello\n\n")
            self.assertEqual(flow.response.stream(b""), b"")
            rec = addon.record_http_flow(flow)
            assert rec is not None
            self.assertEqual(rec["protocol"], "sse")
            self.assertEqual(rec["capture_status"], "complete")
            self.assertTrue(rec["summary"]["streaming"])
            blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
            self.assertEqual(base64.b64decode(blob["response"]["body_base64"]), b"data: hello\n\n")

            addon.tls_failed_server(
                SimpleNamespace(conn=SimpleNamespace(sni="badcert.local", address=("127.0.0.1", 443), error="CERT_INVALID"))
            )
            lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            last = json.loads(lines[-1])
            self.assertEqual(last["capture_status"], "plaintext_unavailable")
            self.assertIn("tls_verify_failed", last["visibility_reason"])


async def _read_chunked_frame(reader: asyncio.StreamReader) -> bytes | None:
    size_line = await asyncio.wait_for(reader.readline(), timeout=2.0)
    if not size_line:
        raise EOFError("unexpected_eof_before_chunk_size")
    size = int(size_line.strip().split(b";", 1)[0], 16)
    if size == 0:
        await asyncio.wait_for(reader.readline(), timeout=2.0)
        return None
    data = await asyncio.wait_for(reader.readexactly(size), timeout=2.0)
    crlf = await asyncio.wait_for(reader.readexactly(2), timeout=2.0)
    assert crlf == b"\r\n"
    return data


async def _open_bridge_response(flow: SimpleNamespace) -> tuple[asyncio.StreamReader, asyncio.StreamWriter, int, list[tuple[str, str]]]:
    req = flow.request
    reader, writer = await asyncio.open_connection(req.host, req.port)
    token = _MOD._header_get(req.headers, "X-DeepSonar-Bridge-Token")
    host = _MOD._header_get(req.headers, "Host")
    raw_req = (
        f"{req.method} {req.path} HTTP/1.1\r\n"
        f"Host: {host}\r\n"
        f"X-DeepSonar-Bridge-Token: {token}\r\n"
        "\r\n"
    ).encode("latin1")
    writer.write(raw_req)
    await writer.drain()
    raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=2.0)
    lines = raw_head.decode("latin1").split("\r\n")
    status_code = int(lines[0].split(" ", 2)[1])
    headers: list[tuple[str, str]] = []
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers.append((k.strip(), v.strip()))
    return reader, writer, status_code, headers


class StreamingBridgeTests(unittest.TestCase):
    def test_post_sse_streams_first_chunk_before_completion_single_upstream_call(self) -> None:
        async def _scenario() -> None:
            release_second = asyncio.Event()
            state: dict[str, object] = {"calls": 0, "resp_closed": False, "sess_closed": False}

            class _DelayedSseResponse:
                status_code = 200
                primary_ip = "203.0.113.30"
                local_ip = "10.0.0.10"
                headers = SimpleNamespace(
                    fields=[
                        (b"Content-Type", b"text/event-stream; charset=utf-8"),
                        (b"Cache-Control", b"no-cache"),
                    ]
                )

                async def aiter_content(self):
                    yield b"data: one\n\n"
                    await release_second.wait()
                    yield b"data: two\n\n"

                async def aclose(self) -> None:
                    state["resp_closed"] = True

            class _DelayedSseSession:
                def __init__(self, impersonate: str) -> None:
                    state["impersonate"] = impersonate

                async def __aenter__(self) -> "_DelayedSseSession":
                    return self

                async def __aexit__(self, *_args: object) -> None:
                    state["sess_closed"] = True

                async def request(self, **kwargs: object) -> _DelayedSseResponse:
                    state["calls"] = int(state["calls"]) + 1
                    state["kwargs"] = kwargs
                    return _DelayedSseResponse()

            with tempfile.TemporaryDirectory() as tmp:
                addon = DeepSonarTrafficAuditAddon(output_dir=tmp, async_session_factory=_DelayedSseSession)
                flow = SimpleNamespace(
                    request=SimpleNamespace(
                        pretty_host="target.local",
                        host="target.local",
                        port=443,
                        scheme="https",
                        method="POST",
                        path="/v1/stream",
                        pretty_url="https://target.local/v1/stream",
                        headers={"Accept": "application/json", "X-Client-Id": "agent-1"},
                        raw_content=b'{"prompt":"hi"}',
                    ),
                    response=None,
                    error=None,
                    metadata={},
                    server_conn=SimpleNamespace(peername=("127.0.0.1", 1), sockname=("127.0.0.1", 2), via="proxy"),
                )
                try:
                    await addon.request(flow)
                    # Must not buffer to completion in request(); flow is routed to local loopback bridge.
                    self.assertIsNone(flow.response)
                    self.assertEqual(state["calls"], 1)
                    self.assertEqual(flow.request.host, "127.0.0.1")
                    self.assertEqual(flow.request.scheme, "http")
                    self.assertIsNone(flow.server_conn.via)
                    self.assertFalse(state["resp_closed"])

                    reader, writer, status_code, headers = await _open_bridge_response(flow)
                    try:
                        self.assertEqual(status_code, 200)
                        header_map = {k.lower(): v for k, v in headers}
                        self.assertEqual(header_map.get("transfer-encoding"), "chunked")
                        self.assertIn("text/event-stream", header_map.get("content-type", ""))

                        flow.response = SimpleNamespace(status_code=status_code, headers=headers, raw_content=b"", stream=False)
                        addon.responseheaders(flow)
                        self.assertTrue(callable(flow.response.stream))

                        # First chunk MUST arrive immediately while second chunk is still blocked by release_second.
                        first_chunk = await _read_chunked_frame(reader)
                        self.assertEqual(first_chunk, b"data: one\n\n")
                        self.assertFalse(release_second.is_set())
                        self.assertEqual(flow.response.stream(first_chunk), b"data: one\n\n")

                        # Now release the delayed second chunk and complete normally.
                        release_second.set()
                        second_chunk = await _read_chunked_frame(reader)
                        self.assertEqual(second_chunk, b"data: two\n\n")
                        self.assertEqual(flow.response.stream(second_chunk), b"data: two\n\n")
                        eof_marker = await _read_chunked_frame(reader)
                        self.assertIsNone(eof_marker)
                        self.assertEqual(flow.response.stream(b""), b"")
                    finally:
                        writer.close()
                        await writer.wait_closed()

                    await asyncio.sleep(0.05)
                    addon.response(flow)

                    self.assertEqual(state["calls"], 1)
                    self.assertIs(state["resp_closed"], True)
                    self.assertIs(state["sess_closed"], True)
                    lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
                    self.assertEqual(len(lines), 1)
                    rec = json.loads(lines[0])
                    self.assertEqual(rec["protocol"], "sse")
                    self.assertEqual(rec["capture_status"], "complete")
                    self.assertEqual(rec["method"], "POST")
                    self.assertEqual(rec["target_host"], "target.local")
                    self.assertEqual(rec["target_port"], 443)
                    self.assertEqual(rec["path_query"], "/v1/stream")
                    self.assertEqual(rec["observed_target_ip"], "203.0.113.30")
                    self.assertEqual(rec["observed_egress_ip"], "10.0.0.10")
                    self.assertTrue(rec["summary"]["streaming"])
                    blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
                    self.assertEqual(base64.b64decode(blob["request"]["body_base64"]), b'{"prompt":"hi"}')
                    self.assertEqual(base64.b64decode(blob["response"]["body_base64"]), b"data: one\n\ndata: two\n\n")
                finally:
                    await addon.aclose()

        asyncio.run(_scenario())

    def test_upstream_interruption_mid_stream_records_interrupted_and_partial_bytes(self) -> None:
        async def _scenario() -> None:
            state: dict[str, object] = {"calls": 0, "resp_closed": False, "sess_closed": False}

            class _BrokenSseResponse:
                status_code = 200
                primary_ip = "203.0.113.31"
                local_ip = "10.0.0.11"
                headers = SimpleNamespace(fields=[(b"Content-Type", b"text/event-stream")])

                async def aiter_content(self):
                    yield b"data: partial\n\n"
                    raise RuntimeError("upstream reset")

                async def aclose(self) -> None:
                    state["resp_closed"] = True

            class _BrokenSseSession:
                def __init__(self, impersonate: str) -> None:
                    pass

                async def __aenter__(self) -> "_BrokenSseSession":
                    return self

                async def __aexit__(self, *_args: object) -> None:
                    state["sess_closed"] = True

                async def request(self, **_kwargs: object) -> _BrokenSseResponse:
                    state["calls"] = int(state["calls"]) + 1
                    return _BrokenSseResponse()

            with tempfile.TemporaryDirectory() as tmp:
                addon = DeepSonarTrafficAuditAddon(output_dir=tmp, async_session_factory=_BrokenSseSession)
                flow = SimpleNamespace(
                    request=SimpleNamespace(
                        pretty_host="target.local",
                        host="target.local",
                        port=443,
                        scheme="https",
                        method="POST",
                        path="/v1/events",
                        pretty_url="https://target.local/v1/events",
                        headers={"Accept": "*/*"},
                        raw_content=b'{"stream":true}',
                    ),
                    response=None,
                    error=None,
                    metadata={},
                    server_conn=SimpleNamespace(peername=None, sockname=None, via=None),
                )
                try:
                    await addon.request(flow)
                    reader, writer, status_code, headers = await _open_bridge_response(flow)
                    try:
                        flow.response = SimpleNamespace(status_code=status_code, headers=headers, raw_content=b"", stream=False)
                        addon.responseheaders(flow)
                        chunk = await _read_chunked_frame(reader)
                        self.assertEqual(chunk, b"data: partial\n\n")
                        flow.response.stream(chunk)
                        with self.assertRaises(EOFError):
                            await _read_chunked_frame(reader)
                    finally:
                        writer.close()
                        await writer.wait_closed()

                    await asyncio.sleep(0.05)
                    flow.error = SimpleNamespace(msg="unexpected EOF from bridge")
                    addon.error(flow)

                    self.assertEqual(state["calls"], 1)
                    self.assertIs(state["resp_closed"], True)
                    self.assertIs(state["sess_closed"], True)
                    lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
                    self.assertEqual(len(lines), 1)
                    rec = json.loads(lines[0])
                    self.assertEqual(rec["protocol"], "sse")
                    self.assertEqual(rec["capture_status"], "interrupted")
                    self.assertIn("upstream_stream_error:upstream reset", rec["visibility_reason"])
                    blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
                    self.assertEqual(base64.b64decode(blob["response"]["body_base64"]), b"data: partial\n\n")
                finally:
                    await addon.aclose()

        asyncio.run(_scenario())

    def test_client_disconnect_and_unclaimed_error_cleanup_release_upstream(self) -> None:
        async def _scenario() -> None:
            closed_event = asyncio.Event()
            state: dict[str, object] = {"calls": 0, "resp_closed": False, "sess_closed": False}

            class _HangingSseResponse:
                status_code = 200
                primary_ip = "203.0.113.32"
                local_ip = "10.0.0.12"
                headers = SimpleNamespace(fields=[(b"Content-Type", b"text/event-stream")])

                async def aiter_content(self):
                    yield b"data: tick-1\n\n"
                    for i in range(2, 200):
                        await asyncio.sleep(0.02)
                        yield f"data: tick-{i}\n\n".encode("ascii")

                async def aclose(self) -> None:
                    state["resp_closed"] = True

            class _HangingSseSession:
                def __init__(self, impersonate: str) -> None:
                    pass

                async def __aenter__(self) -> "_HangingSseSession":
                    return self

                async def __aexit__(self, *_args: object) -> None:
                    state["sess_closed"] = True
                    closed_event.set()

                async def request(self, **_kwargs: object) -> _HangingSseResponse:
                    state["calls"] = int(state["calls"]) + 1
                    return _HangingSseResponse()

            with tempfile.TemporaryDirectory() as tmp:
                addon = DeepSonarTrafficAuditAddon(output_dir=tmp, async_session_factory=_HangingSseSession)
                flow = SimpleNamespace(
                    request=SimpleNamespace(
                        pretty_host="target.local",
                        host="target.local",
                        port=443,
                        scheme="https",
                        method="GET",
                        path="/live",
                        pretty_url="https://target.local/live",
                        headers={"Accept": "*/*"},
                        raw_content=b"",
                    ),
                    response=None,
                    error=None,
                    metadata={},
                    server_conn=SimpleNamespace(peername=None, sockname=None, via=None),
                )
                try:
                    await addon.request(flow)
                    # Reject unauthorized bridge request with 404.
                    bad_r, bad_w = await asyncio.open_connection(flow.request.host, flow.request.port)
                    bad_w.write(f"GET {flow.request.path} HTTP/1.1\r\nHost: 127.0.0.1\r\nX-DeepSonar-Bridge-Token: wrong\r\n\r\n".encode("latin1"))
                    await bad_w.drain()
                    bad_line = await asyncio.wait_for(bad_r.readline(), timeout=2.0)
                    self.assertIn(b"404", bad_line)
                    bad_w.close()
                    await bad_w.wait_closed()

                    reader, writer, status_code, _headers = await _open_bridge_response(flow)
                    self.assertEqual(status_code, 200)
                    first = await _read_chunked_frame(reader)
                    self.assertEqual(first, b"data: tick-1\n\n")
                    # Simulate client closing mid-stream; bridge must close upstream promptly.
                    writer.close()
                    await writer.wait_closed()
                    await asyncio.wait_for(closed_event.wait(), timeout=2.0)
                    self.assertIs(state["resp_closed"], True)
                    self.assertIs(state["sess_closed"], True)
                    self.assertEqual(state["calls"], 1)

                    # Also verify unclaimed ticket is closed when flow errors before bridge claim.
                    closed_event.clear()
                    state["resp_closed"] = False
                    state["sess_closed"] = False
                    unclaimed_flow = SimpleNamespace(
                        request=SimpleNamespace(
                            pretty_host="target.local",
                            host="target.local",
                            port=443,
                            scheme="https",
                            method="POST",
                            path="/live-2",
                            pretty_url="https://target.local/live-2",
                            headers={"Accept": "application/json"},
                            raw_content=b"{}",
                        ),
                        response=None,
                        error=SimpleNamespace(msg="client aborted"),
                        metadata={},
                        server_conn=SimpleNamespace(peername=None, sockname=None, via=None),
                    )
                    await addon.request(unclaimed_flow)
                    addon.error(unclaimed_flow)
                    await asyncio.wait_for(closed_event.wait(), timeout=2.0)
                    self.assertIs(state["resp_closed"], True)
                    self.assertIs(state["sess_closed"], True)
                finally:
                    await addon.aclose()

        asyncio.run(_scenario())

    def test_accept_event_stream_skips_impersonation_and_tap_truncates_without_blocking(self) -> None:
        calls = {"count": 0}

        class _NeverCalledSession:
            def __init__(self, impersonate: str) -> None:
                calls["count"] += 1

        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp, async_session_factory=_NeverCalledSession)
            flow = _make_flow(
                req_headers={"Accept": "text/event-stream"},
                resp_headers={"Content-Type": "text/event-stream"},
                resp_body=b"",
            )
            flow.response = None
            asyncio.run(addon.request(flow))
            self.assertEqual(calls["count"], 0)
            flow.response = SimpleNamespace(
                status_code=200,
                headers=_Headers({"Content-Type": "text/event-stream"}),
                raw_content=b"",
                stream=False,
            )
            addon.responseheaders(flow)
            self.assertTrue(callable(flow.response.stream))
            big_chunk = b"data: " + (b"x" * 1500) + b"\n\n"
            self.assertEqual(flow.response.stream(big_chunk), big_chunk)
            self.assertEqual(flow.response.stream(b""), b"")
            addon.response(flow)
            lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            rec = json.loads(lines[-1])
            self.assertEqual(rec["protocol"], "sse")
            self.assertEqual(rec["capture_status"], "complete")
            self.assertIsNone(rec["visibility_reason"])
            blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
            self.assertEqual(base64.b64decode(blob["response"]["body_base64"]), big_chunk)


class Phase2ShipperAndProtocolsTests(unittest.TestCase):
    def test_hot_config_discovery_attach_batch_ingest_dns_tcp_doh_and_loop_guard(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        received: dict[str, list[dict[str, object]]] = {"attach": [], "ingest": []}
        auth_headers: list[str] = []
        lock = threading.Lock()
        expected_token = "ds_ta_test_phase2_token_1234567890"

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                auth = self.headers.get("Authorization", "")
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with lock:
                    auth_headers.append(auth)
                    if auth != f"Bearer {expected_token}":
                        self.send_response(401)
                        self.end_headers()
                        return
                    if self.path.endswith("/attach"):
                        received["attach"].append(body)
                    elif self.path.endswith("/ingest"):
                        received["ingest"].append(body)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    shipper_poll_interval_s=0.05,
                    shipper_retry_delays_s=(0.02,),
                )
                try:
                    # 1. Buffer records BEFORE ingest.json is delivered by provision().
                    http_flow = _make_flow(host="api.target.local", path="/v1/check", resp_body=b'{"ok":1}')
                    addon.record_http_flow(http_flow)

                    # 2. Loopback guard: internal ingest request must NOT be recorded or re-shipped.
                    internal_flow = _make_flow(
                        host="127.0.0.1",
                        port=port,
                        scheme="http",
                        path="/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222/ingest",
                    )
                    self.assertIsNone(addon.record_http_flow(internal_flow))

                    # 3. DNS response (UDP) + DoH + non-HTTP TCP + DoT + egress-trace line.
                    dns_flow = SimpleNamespace(
                        request=SimpleNamespace(questions=[SimpleNamespace(name="api.target.local.", type=1)]),
                        response=SimpleNamespace(response_code=0, answers=[SimpleNamespace(ipv4_address="203.0.113.55")]),
                        error=None,
                        server_conn=SimpleNamespace(transport_protocol="udp", peername=("1.1.1.1", 53)),
                    )
                    addon.dns_response(dns_flow)

                    doh_flow = _make_flow(
                        host="dns.google",
                        port=443,
                        scheme="https",
                        path="/dns-query",
                        req_headers={"Content-Type": "application/dns-message"},
                        resp_headers={"Content-Type": "application/dns-message"},
                        resp_body=b"\x00\x01",
                    )
                    addon.record_http_flow(doh_flow)

                    tcp_flow = SimpleNamespace(
                        server_conn=SimpleNamespace(sni="db.target.local", peername=("198.51.100.9", 5432), sockname=("10.0.0.5", 40001)),
                        messages=[
                            SimpleNamespace(from_client=True, content=b"HELLO"),
                            SimpleNamespace(from_client=False, content=b"WORLD"),
                        ],
                        error=None,
                    )
                    addon.tcp_end(tcp_flow)

                    addon.record_egress_trace_line(
                        "06:12:34.663 FLOW 185.199.111.154:443 ESTABLISHED admitted via lease (ttl 97s)"
                    )

                    # 4. Deliver ingest.json atomically; shipper must hot-load, attach, and backfill IDs.
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": expected_token,
                            "job_id": "11111111-1111-4111-8111-111111111111",
                            "attempt_id": "22222222-2222-4222-8222-222222222222",
                            "agent_instance_id": "audit:11111111:22222222",
                            "agent_role": "audit",
                            "platform_hosts": ["scheduler.internal"],
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=3.0))
                finally:
                    addon.done()

                self.assertEqual(len(received["attach"]), 1)
                shipped_records: list[dict[str, object]] = []
                for batch in received["ingest"]:
                    shipped_records.extend(batch.get("records", []))  # type: ignore[arg-type]
                self.assertEqual(len(shipped_records), 5)
                protocols = [r["protocol"] for r in shipped_records]
                self.assertEqual(protocols, ["https", "dns_udp", "doh_dot", "tcp", "tcp"])
                # Backfilled job/attempt/agent identity on records buffered before ingest.json arrived.
                self.assertEqual(shipped_records[0]["job_id"], "11111111-1111-4111-8111-111111111111")
                self.assertEqual(shipped_records[0]["agent_instance_id"], "audit:11111111:22222222")
                self.assertIn("raw_payload", shipped_records[0])
                dns_rec = shipped_records[1]
                self.assertEqual(dns_rec["dns_evidence"]["query_name"], "api.target.local")  # type: ignore[index]
                self.assertEqual(dns_rec["dns_evidence"]["answers"], ["203.0.113.55"])  # type: ignore[index]
                self.assertEqual(shipped_records[2]["traffic_class"], "dns")
                self.assertEqual(shipped_records[3]["summary"]["bytes_sent"], 5)  # type: ignore[index]
                self.assertEqual(shipped_records[4]["observed_proxy_entry"], "opensandbox:egress-trace")
                self.assertTrue(all(h == f"Bearer {expected_token}" for h in auth_headers))
        finally:
            server.shutdown()
            server.server_close()

    def test_shipper_queue_overflow_reports_dropped_delta_explicitly(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        batches: list[dict[str, object]] = []
        lock = threading.Lock()
        token = "ds_ta_overflow_token_1234567890"

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with lock:
                    if self.path.endswith("/ingest"):
                        batches.append(body)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                # Delay config so queue fills deterministically before shipping starts.
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    shipper_max_queue=2,
                    shipper_poll_interval_s=0.05,
                )
                try:
                    for idx in range(5):
                        addon.record_http_flow(_make_flow(path=f"/item/{idx}"))
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": token,
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=3.0))
                finally:
                    addon.done()

                total_dropped = sum(int(b.get("dropped_delta", 0)) for b in batches)
                self.assertEqual(total_dropped, 3)
                self.assertTrue(any(b.get("alert_code") == "shipper_dropped" for b in batches))
                self.assertTrue(any(b.get("session_status") == "incomplete" for b in batches))
        finally:
            server.shutdown()
            server.server_close()

    def test_shipper_splits_batches_by_byte_budget_and_recovers_from_http_413(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        delivered: list[dict[str, object]] = []
        raw_sizes: list[int] = []
        status_log: list[int] = []
        lock = threading.Lock()
        server_max_bytes = 6000

        class _CappedHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                if self.path.endswith("/ingest") and len(raw) > server_max_bytes:
                    with lock:
                        status_log.append(413)
                    self.send_response(413)
                    self.end_headers()
                    self.wfile.write(b'{"error":"payload too large"}')
                    return
                body = json.loads(raw.decode("utf-8"))
                with lock:
                    status_log.append(200)
                    if self.path.endswith("/ingest"):
                        raw_sizes.append(len(raw))
                        delivered.extend(body.get("records") or [])
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _CappedHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    # Intentionally larger than server_max_bytes so 413 split + single-record downgrade both trigger.
                    shipper_max_batch_bytes=20000,
                    shipper_max_record_bytes=20000,
                    shipper_poll_interval_s=0.05,
                    shipper_retry_delays_s=(0.0,),
                )
                try:
                    # 2 medium records (~3.5 KB each -> combined > 6000 -> 413 split into 1+1)
                    addon.record_http_flow(_make_flow(path="/med-1", resp_body=b"A" * 2200))
                    addon.record_http_flow(_make_flow(path="/med-2", resp_body=b"B" * 2200))
                    # 1 oversized single record (~9 KB -> 413 on single -> downgraded to metadata-only truncated)
                    addon.record_http_flow(_make_flow(path="/huge-1", resp_body=b"C" * 7000))
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": "ds_ta_413_recovery_token_12345",
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=4.0))
                    self.assertEqual(addon._shipper._total_dropped, 0)
                finally:
                    addon.done()

                self.assertIn(413, status_log)
                by_path = {str(rec.get("path_query")): rec for rec in delivered}
                self.assertEqual(set(by_path.keys()), {"/med-1", "/med-2", "/huge-1"})
                self.assertEqual(by_path["/med-1"]["capture_status"], "complete")
                self.assertEqual(by_path["/med-2"]["capture_status"], "complete")
                self.assertEqual(by_path["/huge-1"]["capture_status"], "truncated")
                self.assertEqual(by_path["/huge-1"]["visibility_reason"], "ingest_payload_too_large")
                self.assertNotIn("raw_payload", by_path["/huge-1"])
        finally:
            server.shutdown()
            server.server_close()

    def test_tls_error_classification_session_pooling_and_safe_handshake_retry(self) -> None:
        class _CurlErr(RuntimeError):
            def __init__(self, code: int, msg: str) -> None:
                super().__init__(msg)
                self.code = code

        self.assertEqual(
            _MOD.classify_tls_failure(_CurlErr(60, "SSL certificate problem: self signed certificate")),
            ("tls_verify_failed", "plaintext_unavailable"),
        )
        self.assertEqual(
            _MOD.classify_tls_failure(_CurlErr(35, "Failed to perform, curl: (35) BoringSSL SSL_connect: SSL_ERROR_SYSCALL")),
            ("tls_handshake_failed", "interrupted"),
        )
        self.assertEqual(
            _MOD.classify_tls_failure(_CurlErr(28, "Failed to perform, curl: (28) SSL connection timeout")),
            ("tls_handshake_timeout", "interrupted"),
        )
        self.assertEqual(
            _MOD.classify_tls_failure("connection closed"),
            ("tls_handshake_failed", "interrupted"),
        )

        async def _scenario() -> None:
            counters = {"created": 0, "closed": 0, "requests": 0}
            fail_first = {"remaining": 1}

            class _PooledSession:
                def __init__(self, impersonate: str) -> None:
                    self.impersonate = impersonate
                    counters["created"] += 1

                async def __aenter__(self) -> "_PooledSession":
                    return self

                async def __aexit__(self, *_args: object) -> None:
                    counters["closed"] += 1

                async def request(self, **_kwargs: object) -> SimpleNamespace:
                    counters["requests"] += 1
                    if fail_first["remaining"] > 0:
                        fail_first["remaining"] -= 1
                        raise _CurlErr(35, "Failed to perform, curl: (35) BoringSSL SSL_connect: SSL_ERROR_SYSCALL")

                    async def _acontent() -> bytes:
                        return b"ok"

                    async def _aclose() -> None:
                        return None

                    return SimpleNamespace(
                        status_code=200,
                        headers=SimpleNamespace(fields=[(b"Content-Type", b"text/plain")]),
                        primary_ip="23.51.60.61",
                        local_ip="172.17.0.4",
                        acontent=_acontent,
                        aclose=_aclose,
                    )

            def _mk_resp(status: int, content: bytes, headers: list[tuple[str, str]]) -> SimpleNamespace:
                return SimpleNamespace(status_code=status, raw_content=content, headers=headers, stream=False)

            def _make_req_flow(path: str) -> SimpleNamespace:
                return SimpleNamespace(
                    request=SimpleNamespace(
                        pretty_host="auth.tesla.com",
                        host="auth.tesla.com",
                        port=443,
                        scheme="https",
                        method="GET",
                        path=path,
                        pretty_url=f"https://auth.tesla.com{path}",
                        headers={"Accept": "*/*"},
                        raw_content=b"",
                    ),
                    response=None,
                    error=None,
                    server_conn=None,
                    metadata={},
                )

            with tempfile.TemporaryDirectory() as tmp:
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    response_factory=_mk_resp,
                    async_session_factory=_PooledSession,
                    handshake_retry_delays_s=(0.0, 0.0),
                )
                try:
                    # First flow hits transient curl(35), closes stale session, retries once, succeeds.
                    f1 = _make_req_flow("/one")
                    await addon.request(f1)
                    self.assertIsNotNone(f1.response)
                    self.assertEqual(f1.response.status_code, 200)
                    self.assertEqual(counters["created"], 2)
                    self.assertEqual(counters["closed"], 1)
                    self.assertEqual(counters["requests"], 2)

                    # Second flow reuses the healthy pooled session without creating a 3rd session.
                    f2 = _make_req_flow("/two")
                    await addon.request(f2)
                    self.assertIsNotNone(f2.response)
                    self.assertEqual(counters["created"], 2)
                    self.assertEqual(counters["closed"], 1)
                    self.assertEqual(counters["requests"], 3)

                    # tls_failed_server with plain connection closed reports tls_handshake_failed, not tls_verify_failed.
                    addon.tls_failed_server(
                        SimpleNamespace(conn=SimpleNamespace(sni="auth.tesla.com", address=("23.51.60.61", 443), error="connection closed"))
                    )
                    lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
                    last = json.loads(lines[-1])
                    self.assertEqual(last["capture_status"], "interrupted")
                    self.assertEqual(last["visibility_reason"], "tls_handshake_failed:connection closed")
                finally:
                    await addon.aclose()
                self.assertEqual(counters["closed"], 2)

                # Certificate verification errors (curl 60) must NOT retry.
                cert_calls = {"n": 0}

                class _CertFailSession:
                    def __init__(self, impersonate: str) -> None:
                        self.impersonate = impersonate

                    async def __aenter__(self) -> "_CertFailSession":
                        return self

                    async def __aexit__(self, *_args: object) -> None:
                        return None

                    async def request(self, **_kwargs: object) -> SimpleNamespace:
                        cert_calls["n"] += 1
                        raise _CurlErr(60, "Failed to perform, curl: (60) SSL certificate problem: self signed certificate")

                cert_addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    response_factory=_mk_resp,
                    async_session_factory=_CertFailSession,
                    handshake_retry_delays_s=(0.0, 0.0),
                )
                try:
                    cf = _make_req_flow("/bad-cert")
                    await cert_addon.request(cf)
                    self.assertEqual(cert_calls["n"], 1)
                    lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
                    cert_rec = json.loads(lines[-1])
                    self.assertEqual(cert_rec["capture_status"], "plaintext_unavailable")
                    self.assertIn("tls_verify_failed:", cert_rec["visibility_reason"])
                finally:
                    await cert_addon.aclose()

        asyncio.run(_scenario())

    def test_shipper_recovers_from_size_induced_502_early_close_and_transient_502_outage(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        # Part A: Proxy/old-Scheduler rejects oversized payloads with 502 (or early 413 + close).
        # Multi-record batch splits cleanly; small records keep full payload; single oversized
        # record downgrades to metadata-only truncated with 0 dropped records.
        delivered_a: list[dict[str, object]] = []
        status_log_a: list[int] = []
        lock_a = threading.Lock()
        limit_a = 6000

        class _Size502Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                if self.path.endswith("/ingest") and length > limit_a:
                    # Simulate early close without reading body (triggers BrokenPipe on naive urllib).
                    with lock_a:
                        status_log_a.append(502)
                    self.send_response(502)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(b"gateway unavailable")
                    self.close_connection = True
                    return
                raw = self.rfile.read(length) if length > 0 else b"{}"
                body = json.loads(raw.decode("utf-8"))
                with lock_a:
                    status_log_a.append(200)
                    if self.path.endswith("/ingest"):
                        delivered_a.extend(body.get("records") or [])
                self.send_response(200)
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        srv_a = ThreadingHTTPServer(("127.0.0.1", 0), _Size502Handler)
        port_a = srv_a.server_address[1]
        threading.Thread(target=srv_a.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    shipper_max_batch_bytes=300000,
                    shipper_max_record_bytes=300000,
                    shipper_split_retry_min_bytes=2000,
                    shipper_poll_interval_s=0.04,
                    shipper_retry_delays_s=(0.0,),
                )
                try:
                    addon.record_http_flow(_make_flow(path="/small-1", resp_body=b"ok-1"))
                    # > 128 KiB so chunked write hits BrokenPipe when server closes early without reading.
                    addon.record_http_flow(_make_flow(path="/giant-early-close", resp_body=b"Z" * 160_000))
                    addon.record_http_flow(_make_flow(path="/small-2", resp_body=b"ok-2"))
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port_a}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": "ds_ta_502_split_token_12345",
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=5.0))
                    self.assertEqual(addon._shipper._total_dropped, 0)
                finally:
                    addon.done()

                self.assertIn(502, status_log_a)
                by_path_a = {str(rec.get("path_query")): rec for rec in delivered_a}
                self.assertEqual(set(by_path_a.keys()), {"/small-1", "/giant-early-close", "/small-2"})
                self.assertEqual(by_path_a["/small-1"]["capture_status"], "complete")
                self.assertEqual(by_path_a["/small-2"]["capture_status"], "complete")
                self.assertEqual(by_path_a["/giant-early-close"]["capture_status"], "truncated")
                self.assertEqual(by_path_a["/giant-early-close"]["visibility_reason"], "ingest_payload_too_large")
                self.assertNotIn("raw_payload", by_path_a["/giant-early-close"])
        finally:
            srv_a.shutdown()
            srv_a.server_close()

        # Part B: Genuine transient outage (502 for ALL ingest requests regardless of size).
        # Shipper must NOT strip raw_payload and must requeue until Scheduler recovers.
        delivered_b: list[dict[str, object]] = []
        state_b = {"ingest_failures_left": 3}
        lock_b = threading.Lock()

        class _TransientOutageHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                if self.path.endswith("/ingest"):
                    with lock_b:
                        if state_b["ingest_failures_left"] > 0:
                            state_b["ingest_failures_left"] -= 1
                            self.send_response(502)
                            self.send_header("Connection", "close")
                            self.end_headers()
                            self.wfile.write(b"gateway unavailable")
                            return
                        body = json.loads(raw.decode("utf-8"))
                        delivered_b.extend(body.get("records") or [])
                self.send_response(200)
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        srv_b = ThreadingHTTPServer(("127.0.0.1", 0), _TransientOutageHandler)
        port_b = srv_b.server_address[1]
        threading.Thread(target=srv_b.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    shipper_max_batch_bytes=50000,
                    shipper_max_record_bytes=50000,
                    shipper_split_retry_min_bytes=2000,
                    shipper_max_batch_requeues=4,
                    shipper_poll_interval_s=0.04,
                    shipper_retry_delays_s=(),
                )
                try:
                    addon.record_http_flow(_make_flow(path="/outage-keep-body", resp_body=b"P" * 4000))
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port_b}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": "ds_ta_502_outage_token_12345",
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=5.0))
                    self.assertEqual(addon._shipper._total_dropped, 0)
                finally:
                    addon.done()

                self.assertEqual(len(delivered_b), 1)
                self.assertEqual(delivered_b[0]["path_query"], "/outage-keep-body")
                self.assertEqual(delivered_b[0]["capture_status"], "complete")
                self.assertIn("raw_payload", delivered_b[0])
        finally:
            srv_b.shutdown()
            srv_b.server_close()

    def test_shipper_sends_monotonic_dropped_total_across_lost_response_retries(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        seen_payloads: list[dict[str, object]] = []
        state = {"drop_first_response": True}
        lock = threading.Lock()

        class _LostRespHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                if self.path.endswith("/ingest"):
                    with lock:
                        seen_payloads.append(body)
                        if state["drop_first_response"] and body.get("dropped_delta"):
                            state["drop_first_response"] = False
                            # Simulate response lost on the wire AFTER server already processed batch.
                            self.close_connection = True
                            return
                self.send_response(200)
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _LostRespHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    shipper_max_queue=2,
                    shipper_poll_interval_s=0.04,
                    shipper_retry_delays_s=(0.01,),
                )
                try:
                    # Queue capacity is 2 -> 4 records enqueue 2 and drop 2 before ingest.json arrives.
                    for idx in range(4):
                        addon.record_http_flow(_make_flow(path=f"/drop-test-{idx}", resp_body=b"ok"))
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": "ds_ta_drop_total_token_12345",
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=5.0))
                    self.assertEqual(addon._shipper._acked_dropped, 2)
                finally:
                    addon.done()

                with_drops = [p for p in seen_payloads if p.get("dropped_delta")]
                self.assertGreaterEqual(len(with_drops), 2)
                # Both initial attempt (whose response broke) and retry MUST carry identical dropped_total=2.
                self.assertEqual(with_drops[0]["dropped_delta"], 2)
                self.assertEqual(with_drops[0]["dropped_total"], 2)
                self.assertEqual(with_drops[1]["dropped_delta"], 2)
                self.assertEqual(with_drops[1]["dropped_total"], 2)
        finally:
            server.shutdown()
            server.server_close()

    def test_long_connections_persist_incrementally_in_segments_before_close(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                stream_segment_bytes=24,
                ws_segment_frames=2,
            )
            # 1) Long-lived SSE flushes segment 0 while still open, then final segment on EOF.
            sse_flow = _make_flow(
                host="stream.target.local",
                path="/events/live",
                resp_headers={"Content-Type": "text/event-stream"},
                resp_body=b"",
            )
            addon.responseheaders(sse_flow)
            chunk_a = b"event: tick\ndata: seg-0-payload\n\n"
            self.assertEqual(sse_flow.response.stream(chunk_a), chunk_a)
            mid_lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(mid_lines), 1, "SSE segment 0 must persist while stream is still open")
            seg0 = json.loads(mid_lines[0])
            self.assertEqual(seg0["protocol"], "sse")
            self.assertEqual(seg0["visibility_reason"], "stream_segment")
            self.assertEqual(seg0["summary"]["segment_index"], 0)
            self.assertIs(seg0["summary"]["segment_final"], False)
            stream_id = seg0["summary"]["stream_id"]
            self.assertTrue(bool(stream_id))

            chunk_b = b"data: tail\n\n"
            self.assertEqual(sse_flow.response.stream(chunk_b), chunk_b)
            self.assertEqual(sse_flow.response.stream(b""), b"")
            addon.response(sse_flow)
            after_sse_lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(after_sse_lines), 2)
            seg1 = json.loads(after_sse_lines[1])
            self.assertEqual(seg1["summary"]["stream_id"], stream_id)
            self.assertEqual(seg1["summary"]["segment_index"], 1)
            self.assertIs(seg1["summary"]["segment_final"], True)
            self.assertEqual(seg1["capture_status"], "complete")
            b0 = base64.b64decode(json.loads(Path(seg0["blob_path"]).read_text(encoding="utf-8"))["response"]["body_base64"])
            b1 = base64.b64decode(json.loads(Path(seg1["blob_path"]).read_text(encoding="utf-8"))["response"]["body_base64"])
            self.assertEqual(b0 + b1, chunk_a + chunk_b)

            # 1b) Mid-stream interruption after segment 0 flushed keeps segment 0 intact and marks final segment interrupted.
            drop_flow = _make_flow(
                host="stream.target.local",
                path="/events/drop",
                resp_headers={"Content-Type": "text/event-stream"},
                resp_body=b"",
            )
            addon.responseheaders(drop_flow)
            drop_seg0_bytes = b"event: part\ndata: kept-before-reset\n\n"
            self.assertEqual(drop_flow.response.stream(drop_seg0_bytes), drop_seg0_bytes)
            drop_flow.error = SimpleNamespace(msg="upstream reset")
            addon.error(drop_flow)
            after_drop_lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(after_drop_lines), 4)
            drop0 = json.loads(after_drop_lines[2])
            drop1 = json.loads(after_drop_lines[3])
            self.assertEqual(drop0["summary"]["segment_index"], 0)
            self.assertIs(drop0["summary"]["segment_final"], False)
            self.assertEqual(drop1["summary"]["stream_id"], drop0["summary"]["stream_id"])
            self.assertEqual(drop1["summary"]["segment_index"], 1)
            self.assertIs(drop1["summary"]["segment_final"], True)
            self.assertEqual(drop1["capture_status"], "interrupted")

            # 2) Long-lived WebSocket flushes frames 0..1 mid-connection via websocket_message,
            #    then remaining frame + close status on websocket_end.
            ws_messages = [
                SimpleNamespace(from_client=True, type="text", is_text=True, content=b"frame-0"),
                SimpleNamespace(from_client=False, type="binary", is_text=False, content=b"\xde\xad\xbe\xef"),
            ]
            ws_flow = SimpleNamespace(
                request=SimpleNamespace(host="ws.target.local", pretty_host="ws.target.local", port=443, scheme="https", path="/ws/live"),
                websocket=SimpleNamespace(messages=ws_messages, close_code=None, close_reason=""),
                metadata={},
            )
            addon.websocket_message(ws_flow)
            mid_ws_lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(mid_ws_lines), 5, "WS segment 0 must persist mid-connection before websocket_end")
            ws_seg0 = json.loads(mid_ws_lines[4])
            self.assertEqual(ws_seg0["protocol"], "wss")
            self.assertEqual(ws_seg0["visibility_reason"], "ws_segment")
            self.assertEqual(ws_seg0["summary"]["segment_index"], 0)
            self.assertIs(ws_seg0["summary"]["segment_final"], False)
            self.assertEqual(ws_seg0["summary"]["frame_count"], 2)

            ws_messages.append(SimpleNamespace(from_client=True, type="text", is_text=True, content=b"frame-2-tail"))
            ws_flow.websocket.close_code = 1000
            ws_flow.websocket.close_reason = "normal"
            addon.websocket_end(ws_flow)
            final_ws_lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(final_ws_lines), 6)
            ws_seg1 = json.loads(final_ws_lines[5])
            self.assertEqual(ws_seg1["summary"]["stream_id"], ws_seg0["summary"]["stream_id"])
            self.assertEqual(ws_seg1["summary"]["segment_index"], 1)
            self.assertIs(ws_seg1["summary"]["segment_final"], True)
            self.assertEqual(ws_seg1["summary"]["frame_count"], 1)
            self.assertEqual(ws_seg1["capture_status"], "complete")
            ws_blob0 = json.loads(Path(ws_seg0["blob_path"]).read_text(encoding="utf-8"))
            ws_blob1 = json.loads(Path(ws_seg1["blob_path"]).read_text(encoding="utf-8"))
            self.assertEqual(
                [base64.b64decode(f["payload_base64"]) for f in ws_blob0["ws_frames"] + ws_blob1["ws_frames"]],
                [b"frame-0", b"\xde\xad\xbe\xef", b"frame-2-tail"],
            )

            # 3) Incremental WS capture: websocket_message must inspect only newly arrived frames (never copy full history)
            #    and segment losslessly without arbitrary byte caps.
            class _TrackedMessages:
                def __init__(self) -> None:
                    self._items: list[SimpleNamespace] = []
                    self.index_reads: dict[int, int] = {}

                def append(self, item: SimpleNamespace) -> None:
                    self._items.append(item)

                def __len__(self) -> int:
                    return len(self._items)

                def __iter__(self):
                    raise AssertionError("websocket_message must not iterate or copy the entire history list")

                def __getitem__(self, key: int | slice):
                    if isinstance(key, slice):
                        start, stop, step = key.indices(len(self._items))
                        for idx in range(start, stop, step):
                            self.index_reads[idx] = self.index_reads.get(idx, 0) + 1
                        return self._items[key]
                    self.index_reads[key] = self.index_reads.get(key, 0) + 1
                    return self._items[key]

            bounded_dir = Path(tmp) / "bounded_ws"
            bounded_addon = DeepSonarTrafficAuditAddon(
                output_dir=str(bounded_dir),
                ws_segment_frames=2,
            )
            tracked = _TrackedMessages()
            bounded_flow = SimpleNamespace(
                request=SimpleNamespace(host="ws.target.local", pretty_host="ws.target.local", port=443, scheme="https", path="/ws/bounded"),
                websocket=SimpleNamespace(messages=tracked, close_code=None, close_reason=""),
                metadata={},
            )
            for idx in range(4):
                tracked.append(SimpleNamespace(from_client=True, type="text", is_text=True, content=(f"f{idx}-".encode() + b"x" * 350)))
                bounded_addon.websocket_message(bounded_flow)
            bounded_flow.websocket.close_code = 1000
            bounded_flow.websocket.close_reason = "normal"
            bounded_addon.websocket_end(bounded_flow)

            # Each frame is read at most twice (once on delta scan, once on segment slice).
            self.assertLessEqual(max(tracked.index_reads.values()), 2)
            bounded_lines = [json.loads(line) for line in (bounded_dir / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()]
            self.assertEqual(len(bounded_lines), 3)
            self.assertEqual(bounded_lines[-1]["capture_status"], "complete")
            all_frames = []
            for rec_line in bounded_lines:
                ws_blob = json.loads(Path(rec_line["blob_path"]).read_text(encoding="utf-8"))
                all_frames.extend(base64.b64decode(f["payload_base64"]) for f in ws_blob["ws_frames"])
            self.assertEqual(len(all_frames), 4)


class TlsFailureRequestRetentionSecurityTests(unittest.TestCase):
    def test_authorized_tls_failures_retain_decrypted_request_payload_respect_verify_true_and_enforce_quota(self) -> None:
        observed_verify_flags: list[object] = []

        def _make_failing_session(err_msg: str):
            class _FailSession:
                def __init__(self, impersonate: str) -> None:
                    self.impersonate = impersonate

                async def __aenter__(self) -> "_FailSession":
                    return self

                async def __aexit__(self, *_args: object) -> None:
                    return None

                async def request(self, **kwargs: object) -> SimpleNamespace:
                    observed_verify_flags.append(kwargs.get("verify"))
                    raise RuntimeError(err_msg)

            return _FailSession

        cases = [
            (
                "curl: (60) SSL certificate problem: unable to get local issuer certificate",
                "plaintext_unavailable",
                "tls_verify_failed:",
            ),
            (
                "curl: (35) TLS connect error: error:0A000126:SSL routines::unexpected eof while reading",
                "interrupted",
                "tls_handshake_failed:",
            ),
            (
                "curl: (28) SSL connection timeout",
                "interrupted",
                "tls_handshake_timeout:",
            ),
        ]

        for err_msg, expected_status, expected_prefix in cases:
            with self.subTest(expected_prefix=expected_prefix):
                with tempfile.TemporaryDirectory() as tmp:
                    addon = DeepSonarTrafficAuditAddon(
                        output_dir=tmp,
                        allow_tls_decryption=True,
                        async_session_factory=_make_failing_session(err_msg),
                        handshake_retry_delays_s=(),
                    )
                    killed: list[bool] = []
                    flow = SimpleNamespace(
                        request=SimpleNamespace(
                            pretty_host="target.local",
                            host="target.local",
                            port=443,
                            scheme="https",
                            method="POST",
                            path="/api/login?debug=1",
                            pretty_url="https://target.local/api/login?debug=1",
                            headers=_Headers({
                                "Content-Type": "application/json",
                                "X-Target-Trace": "trace-auth-ok",
                            }),
                            raw_content=b'{"user":"lab-tester"}',
                        ),
                        response=None,
                        error=None,
                        server_conn=None,
                        metadata={},
                        kill=lambda: killed.append(True),
                    )
                    asyncio.run(addon.request(flow))
                    addon.error(flow)
                    lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
                    self.assertEqual(len(lines), 1)
                    rec = json.loads(lines[0])
                    self.assertEqual(rec["capture_status"], expected_status)
                    self.assertTrue(str(rec["visibility_reason"]).startswith(expected_prefix))
                    self.assertIsNotNone(rec["blob_sha256"])
                    self.assertGreater(rec["blob_bytes"], 0)
                    self.assertEqual(rec["summary"]["request_bytes"], len(b'{"user":"lab-tester"}'))
                    self.assertEqual(rec["summary"]["response_bytes"], 0)
                    self.assertIs(rec["summary"]["platform_credentials_scrubbed"], True)
                    blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
                    self.assertEqual(blob["request"]["method"], "POST")
                    self.assertEqual(blob["request"]["url"], "https://target.local/api/login?debug=1")
                    self.assertIn(["X-Target-Trace", "trace-auth-ok"], blob["request"]["headers"])
                    self.assertEqual(base64.b64decode(blob["request"]["body_base64"]), b'{"user":"lab-tester"}')
                    self.assertIsNone(blob["response"])
                    self.assertEqual(killed, [True])

        self.assertTrue(observed_verify_flags)
        self.assertTrue(all(flag is True for flag in observed_verify_flags), "upstream TLS verify must stay True")

        # Large decrypted request payloads on authorized TLS failure are preserved in full without byte quota truncation.
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                allow_tls_decryption=True,
                async_session_factory=_make_failing_session(
                    "curl: (60) SSL certificate problem: self-signed certificate"
                ),
                handshake_retry_delays_s=(),
            )
            flow = SimpleNamespace(
                request=SimpleNamespace(
                    pretty_host="target.local",
                    host="target.local",
                    port=443,
                    scheme="https",
                    method="POST",
                    path="/upload",
                    pretty_url="https://target.local/upload",
                    headers=_Headers({"Content-Type": "application/octet-stream"}),
                    raw_content=b"Z" * 4096,
                ),
                response=None,
                error=None,
                server_conn=None,
                metadata={},
            )
            asyncio.run(addon.request(flow))
            rec = json.loads((Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()[0])
            self.assertEqual(rec["capture_status"], "plaintext_unavailable")
            self.assertIsNotNone(rec["blob_sha256"])
            blob = json.loads(Path(rec["blob_path"]).read_text(encoding="utf-8"))
            self.assertEqual(base64.b64decode(blob["request"]["body_base64"]), b"Z" * 4096)

    def test_tls_failure_retention_fails_closed_when_capture_or_decryption_denied_or_non_target_class(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        class _TlsFailSession:
            def __init__(self, impersonate: str) -> None:
                self.impersonate = impersonate

            async def __aenter__(self) -> "_TlsFailSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            async def request(self, **_kwargs: object) -> SimpleNamespace:
                raise RuntimeError("curl: (60) SSL certificate problem: unable to get local issuer certificate")

        def _target_flow() -> SimpleNamespace:
            return SimpleNamespace(
                request=SimpleNamespace(
                    pretty_host="target.local",
                    host="target.local",
                    port=443,
                    scheme="https",
                    method="POST",
                    path="/sensitive",
                    pretty_url="https://target.local/sensitive",
                    headers=_Headers({"X-Target-Secret": "must-not-archive-when-denied"}),
                    raw_content=b'{"secret":"must-not-archive-when-denied"}',
                ),
                response=None,
                error=None,
                server_conn=None,
                metadata={},
            )

        # 1. Capture disabled -> writes nothing at all.
        old_out = os.environ.pop("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR", None)
        old_trans = os.environ.pop("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT", None)
        try:
            dormant = DeepSonarTrafficAuditAddon(async_session_factory=_TlsFailSession)
            self.assertFalse(dormant._capture_enabled)
            self.assertFalse(dormant._can_retain_tls_failure_request_payload("target"))
            asyncio.run(dormant.request(_target_flow()))
            self.assertFalse(dormant.manifest_path.exists())
        finally:
            if old_out is not None:
                os.environ["DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR"] = old_out
            if old_trans is not None:
                os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = old_trans

        # 2. Explicit allow_tls_decryption=False and default-omitted (without transparent env) stay metadata-only.
        for kwarg in ({"allow_tls_decryption": False}, {}):
            with self.subTest(kwarg=kwarg):
                old_trans = os.environ.pop("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT", None)
                try:
                    with tempfile.TemporaryDirectory() as tmp:
                        addon = DeepSonarTrafficAuditAddon(
                            output_dir=tmp,
                            async_session_factory=_TlsFailSession,
                            handshake_retry_delays_s=(),
                            **kwarg,
                        )
                        asyncio.run(addon.request(_target_flow()))
                        manifest_text = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8")
                        rec = json.loads(manifest_text.strip().splitlines()[0])
                        self.assertEqual(rec["capture_status"], "plaintext_unavailable")
                        self.assertIsNone(rec.get("blob_sha256"))
                        self.assertEqual(list((Path(tmp) / "blobs").glob("*")), [])
                        self.assertNotIn("must-not-archive-when-denied", manifest_text)
                finally:
                    if old_trans is not None:
                        os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = old_trans

        # 3. Non-target classes (platform_control / model_gateway) never persist TLS-failure payloads even if decryption is authorized.
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                allow_tls_decryption=True,
                control_hosts={"scheduler.internal"},
                gateway_hosts={"deepsonar-gateway-proxy"},
                async_session_factory=_TlsFailSession,
                handshake_retry_delays_s=(),
            )
            for host, expected_class in (
                ("scheduler.internal", "platform_control"),
                ("deepsonar-gateway-proxy", "model_gateway"),
            ):
                flow = SimpleNamespace(
                    request=SimpleNamespace(
                        pretty_host=host,
                        host=host,
                        port=443,
                        scheme="https",
                        method="POST",
                        path="/internal/op",
                        pretty_url=f"https://{host}/internal/op",
                        headers=_Headers({"Authorization": "Bearer deepsonarjob_12345678_SyntheticGatewaySecret0001"}),
                        raw_content=b'{"internal":"do-not-archive"}',
                    ),
                    response=None,
                    error=None,
                    server_conn=None,
                    metadata={},
                )
                addon._record_impersonation_failure(
                    flow,
                    flow.request,
                    host,
                    expected_class,
                    RuntimeError("curl: (60) SSL certificate problem: verify failed"),
                )
            manifest_text = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8")
            recs = [json.loads(line) for line in manifest_text.strip().splitlines()]
            self.assertEqual([r["traffic_class"] for r in recs], ["platform_control", "model_gateway"])
            self.assertTrue(all(r.get("blob_sha256") is None for r in recs))
            self.assertEqual(list((Path(tmp) / "blobs").glob("*")), [])
            self.assertNotIn("do-not-archive", manifest_text)
            self.assertNotIn("SyntheticGatewaySecret0001", manifest_text)

        # 4. Transparent proxy running != per-Attempt retention authorized:
        #    Test (a) startup before ingest.json exists (then later valid allow_tls_decryption=true),
        #    (b) invalid/malformed/missing-bool/non-bool/partial ingest.json, and
        #    (c) explicit allow_tls_decryption=false — all while OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=true.
        shipped: list[dict[str, object]] = []
        lock = threading.Lock()

        class _IngestHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with lock:
                    if self.path.endswith("/ingest"):
                        shipped.extend(body.get("records", []))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _IngestHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        old_trans = os.environ.get("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT")
        os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = "true"
        try:
            # (4a) Startup before ingest.json arrives: pre-config TLS failure MUST stay metadata-only;
            #      once valid ingest.json with boolean allow_tls_decryption=true is delivered, subsequent
            #      TLS failure retains the scrubbed target request payload.
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    async_session_factory=_TlsFailSession,
                    handshake_retry_delays_s=(),
                    shipper_poll_interval_s=0.03,
                    shipper_retry_delays_s=(0.01,),
                )
                try:
                    self.assertFalse(addon._tls_decryption_authorized)
                    asyncio.run(addon.request(_target_flow()))
                    self.assertEqual(list((Path(tmp) / "blobs").glob("*")), [])
                    # Deliver valid per-Attempt authorization config and wait for shipper hot-load.
                    cfg_path.write_text(
                        json.dumps({
                            "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                            "ingest_token": "ds_ta_SyntheticHotLoadAllowToken0001",
                            "allow_tls_decryption": True,
                        }),
                        encoding="utf-8",
                    )
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=3.0))
                    self.assertTrue(addon._tls_decryption_authorized)
                    asyncio.run(addon.request(_target_flow()))
                    self.assertTrue(addon._shipper.flush(timeout_s=3.0))
                finally:
                    addon.done()
                self.assertEqual(len(list((Path(tmp) / "blobs").glob("*.json"))), 1)
                self.assertEqual(len(shipped), 2)
                self.assertNotIn("raw_payload", shipped[0], "pre-config TLS failure must not ship raw_payload")
                self.assertNotIn("must-not-archive-when-denied", json.dumps(shipped[0]))
                self.assertIn("raw_payload", shipped[1], "post-authorization TLS failure retains target request payload")

            # (4b) Invalid configs under OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=true must fail closed:
            #      malformed JSON, partial config missing token/url, missing boolean field, and non-bool string/int.
            invalid_configs = [
                ("malformed_json", "{not-json"),
                ("non_dict_json", '["allow_tls_decryption", true]'),
                ("partial_missing_token", json.dumps({"allow_tls_decryption": True})),
                (
                    "missing_bool_field",
                    json.dumps({
                        "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                        "ingest_token": "ds_ta_SyntheticMissingBoolToken0002",
                    }),
                ),
                (
                    "string_true_not_bool",
                    json.dumps({
                        "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                        "ingest_token": "ds_ta_SyntheticStringBoolToken0003",
                        "allow_tls_decryption": "true",
                    }),
                ),
                (
                    "int_one_not_bool",
                    json.dumps({
                        "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                        "ingest_token": "ds_ta_SyntheticIntBoolToken0004",
                        "allow_tls_decryption": 1,
                    }),
                ),
            ]
            for case_name, cfg_content in invalid_configs:
                with self.subTest(invalid_config=case_name):
                    with lock:
                        shipped.clear()
                    with tempfile.TemporaryDirectory() as tmp:
                        cfg_path = Path(tmp) / "ingest.json"
                        cfg_path.write_text(cfg_content, encoding="utf-8")
                        addon = DeepSonarTrafficAuditAddon(
                            output_dir=tmp,
                            ingest_config_path=str(cfg_path),
                            async_session_factory=_TlsFailSession,
                            handshake_retry_delays_s=(),
                            shipper_poll_interval_s=0.03,
                            shipper_retry_delays_s=(0.01,),
                        )
                        try:
                            self.assertFalse(addon._tls_decryption_authorized)
                            asyncio.run(addon.request(_target_flow()))
                            if addon._shipper is not None:
                                addon._shipper.flush(timeout_s=1.0)
                        finally:
                            addon.done()
                        self.assertEqual(list((Path(tmp) / "blobs").glob("*")), [])
                        manifest_text = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8")
                        self.assertNotIn("must-not-archive-when-denied", manifest_text)
                        for rec in shipped:
                            self.assertNotIn("raw_payload", rec)
                            self.assertNotIn("must-not-archive-when-denied", json.dumps(rec))

            # (4c) Explicit allow_tls_decryption=false in valid ingest.json stays metadata-only.
            with lock:
                shipped.clear()
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                cfg_path.write_text(
                    json.dumps({
                        "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                        "ingest_token": "ds_ta_SyntheticDeniedConfigToken0001",
                        "allow_tls_decryption": False,
                    }),
                    encoding="utf-8",
                )
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    async_session_factory=_TlsFailSession,
                    handshake_retry_delays_s=(),
                    shipper_poll_interval_s=0.04,
                    shipper_retry_delays_s=(0.01,),
                )
                try:
                    self.assertFalse(addon._tls_decryption_authorized)
                    asyncio.run(addon.request(_target_flow()))
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=3.0))
                finally:
                    addon.done()
                self.assertEqual(list((Path(tmp) / "blobs").glob("*")), [])
                self.assertEqual(len(shipped), 1)
                self.assertNotIn("raw_payload", shipped[0])
                self.assertNotIn("must-not-archive-when-denied", json.dumps(shipped[0]))
        finally:
            if old_trans is None:
                os.environ.pop("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT", None)
            else:
                os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = old_trans
            server.shutdown()
            server.server_close()

    def test_tls_failure_archive_never_persists_synthetic_platform_credentials_across_disk_and_shipper(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading
        import urllib.parse

        synthetic_ingest_token = "ds_ta_SyntheticSidecarIngestToken-0001"
        synthetic_api_token = "deepsonar_test_deadbeef_SyntheticApiTokenSecret-0002"
        synthetic_user_token = "deepsonar_user_SyntheticUserSessionSecret-0003"
        synthetic_job_token = "deepsonarjob_cafebabe_SyntheticJobGatewaySecret-0004"
        synthetic_ctl_token = "ds_ctl_SyntheticControlToken-0005"
        synthetic_bridge_val = "SyntheticBridgeHeaderSecret0006"
        synthetic_job_hdr_val = "SyntheticJobHeaderSecret0007"
        synthetic_runtime_ctl = "SyntheticRuntimeEnvControlSecret0008"
        target_app_token = "target-lab-app-jwt-keep-me"

        all_forbidden_secrets = [
            synthetic_ingest_token,
            synthetic_api_token,
            synthetic_user_token,
            synthetic_job_token,
            synthetic_ctl_token,
            synthetic_bridge_val,
            synthetic_job_hdr_val,
            synthetic_runtime_ctl,
        ]

        shipped_raw_bodies: list[str] = []
        shipped_records: list[dict[str, object]] = []
        lock = threading.Lock()

        class _IngestHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw_text = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
                body = json.loads(raw_text)
                with lock:
                    if self.path.endswith("/ingest"):
                        shipped_raw_bodies.append(raw_text)
                        shipped_records.extend(body.get("records", []))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        class _TlsFailWithLeakyMessageSession:
            def __init__(self, impersonate: str) -> None:
                self.impersonate = impersonate

            async def __aenter__(self) -> "_TlsFailWithLeakyMessageSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            async def request(self, **kwargs: object) -> SimpleNamespace:
                assert kwargs.get("verify") is True
                raise RuntimeError(
                    f"curl: (60) SSL certificate problem for https://target.local/debug?t={synthetic_ingest_token}&u={synthetic_api_token}"
                )

        server = ThreadingHTTPServer(("127.0.0.1", 0), _IngestHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        old_ctl = os.environ.get("DEEPSONAR_CONTROL_TOKEN")
        os.environ["DEEPSONAR_CONTROL_TOKEN"] = synthetic_runtime_ctl
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg_path = Path(tmp) / "ingest.json"
                cfg_path.write_text(
                    json.dumps({
                        "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                        "ingest_token": synthetic_ingest_token,
                        "allow_tls_decryption": True,
                    }),
                    encoding="utf-8",
                )
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    async_session_factory=_TlsFailWithLeakyMessageSession,
                    handshake_retry_delays_s=(),
                    shipper_poll_interval_s=0.04,
                    shipper_retry_delays_s=(0.01,),
                )
                try:
                    encoded_ingest = urllib.parse.quote(synthetic_ingest_token, safe="")
                    leaky_path = f"/v1/probe?a={synthetic_api_token}&b={encoded_ingest}&keep=ok"
                    leaky_body = (
                        b'{"job":"' + synthetic_job_token.encode("ascii")
                        + b'","user":"' + synthetic_user_token.encode("ascii")
                        + b'","ctl":"' + synthetic_ctl_token.encode("ascii")
                        + b'","env":"' + synthetic_runtime_ctl.encode("ascii")
                        + b'","target_note":"keep-body-context"}\xff\xfe'
                    )
                    flow = SimpleNamespace(
                        request=SimpleNamespace(
                            pretty_host="target.local",
                            host="target.local",
                            port=443,
                            scheme="https",
                            method="POST",
                            path=leaky_path,
                            pretty_url=f"https://target.local{leaky_path}",
                            headers=_Headers({
                                "Authorization": f"Bearer {synthetic_api_token}",
                                "Cookie": f"sid={synthetic_user_token}; target_cookie=keep",
                                "X-DeepSonar-Bridge-Token": synthetic_bridge_val,
                                "X-DeepSonar-Job-Token": synthetic_job_hdr_val,
                                "X-Target-Auth": f"Bearer {target_app_token}",
                            }),
                            raw_content=leaky_body,
                        ),
                        response=None,
                        error=None,
                        server_conn=None,
                        metadata={},
                    )
                    asyncio.run(addon.request(flow))
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=3.0))
                finally:
                    addon.done()

                manifest_text = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8")
                blob_files = list((Path(tmp) / "blobs").glob("*.json"))
                self.assertEqual(len(blob_files), 1)
                blob_text = blob_files[0].read_text(encoding="utf-8")
                blob_json = json.loads(blob_text)
                decoded_body = base64.b64decode(blob_json["request"]["body_base64"])
                self.assertEqual(len(shipped_records), 1)
                shipped_text = "\n".join(shipped_raw_bodies)

                # Zero synthetic platform credentials may appear anywhere in manifest, disk blob, decoded body, or shipped payload.
                for secret in all_forbidden_secrets:
                    self.assertNotIn(secret, manifest_text, f"manifest leaked {secret}")
                    self.assertNotIn(secret, blob_text, f"blob leaked {secret}")
                    self.assertNotIn(secret.encode("utf-8"), decoded_body, f"decoded body leaked {secret}")
                    self.assertNotIn(secret, shipped_text, f"shipped batch leaked {secret}")

                # Redaction markers and truthful summary flag are present; target debug context survives intact.
                rec = json.loads(manifest_text.strip().splitlines()[0])
                self.assertIs(rec["summary"]["platform_credentials_scrubbed"], True)
                self.assertIn("[REDACTED_PLATFORM_CREDENTIAL]", rec["path_query"])
                self.assertIn("[REDACTED_PLATFORM_CREDENTIAL]", rec["visibility_reason"])
                self.assertIn(["X-Target-Auth", f"Bearer {target_app_token}"], blob_json["request"]["headers"])
                self.assertIn(["X-DeepSonar-Bridge-Token", "[REDACTED_PLATFORM_CREDENTIAL]"], blob_json["request"]["headers"])
                self.assertIn(["X-DeepSonar-Job-Token", "[REDACTED_PLATFORM_CREDENTIAL]"], blob_json["request"]["headers"])
                self.assertIn(b"keep-body-context", decoded_body)
                self.assertIsNone(blob_json["response"])
        finally:
            if old_ctl is None:
                os.environ.pop("DEEPSONAR_CONTROL_TOKEN", None)
            else:
                os.environ["DEEPSONAR_CONTROL_TOKEN"] = old_ctl
            server.shutdown()
            server.server_close()


class MemoryCapAndQueueBoundsTests(unittest.TestCase):
    def test_stream_large_bodies_option_and_size_parser(self) -> None:
        self.assertEqual(_MOD.normalize_stream_large_bodies(None), "16m")
        self.assertEqual(_MOD.normalize_stream_large_bodies("4M"), "4m")
        self.assertEqual(_MOD.normalize_stream_large_bodies("512k"), "512k")
        self.assertEqual(_MOD.normalize_stream_large_bodies("invalid;rm -rf"), "16m")
        self.assertEqual(_MOD.normalize_stream_large_bodies("0m"), "16m")
        self.assertEqual(_MOD.parse_size_bytes("16m", 1024), 16 * 1024 * 1024)
        self.assertEqual(_MOD.parse_size_bytes("256k", 1024), 256 * 1024)
        self.assertEqual(_MOD.parse_size_bytes("bad", 4096), 4096)

        opts = SimpleNamespace(stream_large_bodies=None)
        self.assertEqual(_MOD.apply_stream_large_bodies_option(opts, "8m"), "8m")
        self.assertEqual(opts.stream_large_bodies, "8m")
        self.assertIsNone(_MOD.apply_stream_large_bodies_option(SimpleNamespace(), "8m"))

    def test_responseheaders_streams_large_content_length_and_spills_without_truncation(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import hashlib
        import threading

        uploaded_blobs: list[bytes] = []
        ingested_records: list[dict[str, object]] = []
        lock = threading.Lock()

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                if self.path.endswith("/blobs"):
                    digest = hashlib.sha256(raw).hexdigest()
                    blob_key = f"traffic-evidence/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/{digest[:2]}/{digest}"
                    with lock:
                        uploaded_blobs.append(raw)
                    resp_body = json.dumps({
                        "ok": True,
                        "blob_key": blob_key,
                        "sha256": digest,
                        "bytes": len(raw),
                        "content_type": self.headers.get("X-Traffic-Content-Type", "application/octet-stream"),
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(resp_body)
                    return
                if self.path.endswith("/ingest"):
                    body = json.loads(raw.decode("utf-8"))
                    with lock:
                        ingested_records.extend(body.get("records", []))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        old_env = os.environ.get("DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES")
        os.environ["DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES"] = "4k"
        try:
            with tempfile.TemporaryDirectory() as tmp:
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    stream_segment_bytes=0,
                    blob_spill_threshold_bytes=4 * 1024,
                    ingest_url=f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222",
                    ingest_token="ds_ta_stream_spill_token_0001",
                    shipper_poll_interval_s=0.02,
                    shipper_retry_delays_s=(),
                )
                try:
                    flow = SimpleNamespace(
                        request=SimpleNamespace(
                            host="large.local",
                            pretty_host="large.local",
                            port=80,
                            scheme="http",
                            method="GET",
                            path="/huge.bin",
                            pretty_url="http://large.local/huge.bin",
                            headers=_Headers({}),
                            raw_content=b"",
                        ),
                        response=SimpleNamespace(
                            status_code=200,
                            headers=_Headers({
                                "Content-Type": "application/octet-stream",
                                "Content-Length": str(32 * 1024),
                            }),
                            raw_content=b"",
                            stream=False,
                        ),
                        server_conn=SimpleNamespace(peername=("127.0.0.1", 80), sockname=("127.0.0.1", 50000)),
                        error=None,
                        metadata={},
                    )
                    addon.responseheaders(flow)
                    self.assertTrue(callable(flow.response.stream))
                    expected_body = bytearray()
                    for idx in range(16):
                        chunk = bytes([65 + (idx % 26)]) * 2048
                        expected_body.extend(chunk)
                        self.assertEqual(flow.response.stream(chunk), chunk)
                    self.assertEqual(flow.response.stream(b""), b"")
                    rec = addon.record_http_flow(flow)
                    self.assertIsNotNone(rec)
                    assert rec is not None
                    self.assertEqual(rec["capture_status"], "complete")
                    self.assertEqual(rec["summary"]["response_bytes"], 32 * 1024)
                    assert addon._shipper is not None
                    self.assertTrue(addon._shipper.flush(timeout_s=5.0))
                finally:
                    addon.done()

                self.assertEqual(len(uploaded_blobs), 1)
                self.assertEqual(uploaded_blobs[0], bytes(expected_body))
                self.assertEqual(len(ingested_records), 1)
                raw_payload = ingested_records[0]["raw_payload"]  # type: ignore[index]
                body_blob = raw_payload["response"]["body_blob"]  # type: ignore[index]
                self.assertEqual(body_blob["bytes"], 32 * 1024)
                self.assertEqual(body_blob["sha256"], hashlib.sha256(bytes(expected_body)).hexdigest())
                self.assertNotIn("body_base64", raw_payload["response"])  # type: ignore[index]
        finally:
            server.shutdown()
            server.server_close()
            if old_env is None:
                os.environ.pop("DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES", None)
            else:
                os.environ["DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES"] = old_env

    def test_shipper_enforces_max_queue_bytes_and_reports_honest_drops(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading

        received: list[dict[str, object]] = []
        allow_ship = threading.Event()

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                if self.path.endswith("/ingest"):
                    allow_ship.wait(timeout=5.0)
                    received.append(body)
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            shipper = _MOD._SchedulerIngestShipper(
                ingest_url=f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/att-cap",
                ingest_token="ds_ta_cap_test_token_0001",
                max_queue=50,
                max_queue_bytes=4096,
                max_record_bytes=8192,
                poll_interval_s=0.02,
                retry_delays_s=(),
            )
            # Enqueue while background thread is NOT started yet so queue accumulates deterministically.
            big_payload = {"body": "A" * 1800}
            shipper.enqueue({"seq": 1}, big_payload)
            shipper.enqueue({"seq": 2}, big_payload)
            shipper.enqueue({"seq": 3}, big_payload)
            self.assertLessEqual(shipper.queue_bytes, 4096)
            self.assertEqual(shipper._total_dropped, 1)
            self.assertEqual(shipper._last_error, "shipper_queue_bytes_full")

            allow_ship.set()
            shipper.start()
            self.assertTrue(shipper.flush(timeout_s=5.0))
            self.assertEqual(shipper.queue_bytes, 0)
            shipper.close(flush_timeout_s=2.0)

            self.assertTrue(any(batch.get("alert_code") == "shipper_dropped" and batch.get("dropped_delta") == 1 for batch in received))
            self.assertTrue(any(batch.get("session_status") == "incomplete" for batch in received))
        finally:
            allow_ship.set()
            server.shutdown()
            server.server_close()

    def test_entrypoint_sets_stream_large_bodies(self) -> None:
        entrypoint = (_ADDON_PATH.with_name("deepsonar-egress-entrypoint.sh")).read_text(encoding="utf-8")
        self.assertIn("stream_large_bodies=${DEEPSONAR_TRAFFIC_AUDIT_STREAM_LARGE_BODIES:-16m}", entrypoint)

    def test_preexisting_sidecar_config_initializes_hosts_and_identity_without_crash(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "ingest.json"
            cfg_path.write_text(
                json.dumps({
                    "ingest_url": "http://127.0.0.1:3100/internal/traffic-audit/v1/attempts/att-preexisting",
                    "ingest_token": "ds_ta_preexisting_token_0001",
                    "job_id": "job-preexisting",
                    "attempt_id": "att-preexisting",
                    "agent_instance_id": "audit:preexisting",
                    "agent_role": "audit",
                    "allow_tls_decryption": True,
                    "platform_hosts": ["scheduler.internal"],
                    "gateway_hosts": ["custom-gw.internal"],
                }),
                encoding="utf-8",
            )
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp, ingest_config_path=str(cfg_path))
            try:
                self.assertIn("scheduler.internal", addon.control_hosts)
                self.assertIn("custom-gw.internal", addon.gateway_hosts)
                self.assertEqual(addon.job_id, "job-preexisting")
                self.assertEqual(addon.attempt_id, "att-preexisting")
                self.assertEqual(addon.agent_instance_id, "audit:preexisting")
                self.assertEqual(addon.agent_role, "audit")
                self.assertTrue(addon._tls_decryption_authorized)
            finally:
                addon.done()

    def test_impersonation_streams_large_content_length_without_buffering(self) -> None:
        class _LargeResp:
            def __init__(self) -> None:
                self.status_code = 200
                self.headers = {
                    "Content-Type": "application/octet-stream",
                    "Content-Length": "4096",
                }
                self.primary_ip = "203.0.113.10"
                self.local_ip = "172.17.0.2"
                self.closed = False

            async def aiter_content(self):
                yield b"A" * 2048
                yield b"B" * 2048

            async def aclose(self) -> None:
                self.closed = True

        class _LargeSession:
            def __init__(self, impersonate: str) -> None:
                self.impersonate = impersonate
                self.closed = False

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args: object) -> None:
                self.closed = True

            async def request(self, **_kwargs: object):
                return _LargeResp()

        async def _run() -> None:
            pool: dict[tuple[int, str, str | None], tuple[object, object]] = {}
            req = SimpleNamespace(
                method="GET",
                scheme="https",
                host="download.test",
                pretty_host="download.test",
                port=443,
                path="/large.bin",
                pretty_url="https://download.test/large.bin",
                headers=[],
                raw_content=b"",
            )
            handle = await _MOD.forward_with_tls_impersonation(
                req,
                "chrome",
                async_session_factory=_LargeSession,
                session_pool=pool,
                stream_large_body_bytes=2048,
            )
            self.assertIsInstance(handle, _MOD.ImpersonatedStreamHandle)
            self.assertEqual(len(pool), 0, "large-body streaming session must detach from shared pool")
            chunks = [c async for c in handle.iter_chunks()]
            self.assertEqual(b"".join(chunks), b"A" * 2048 + b"B" * 2048)
            await handle.aclose()
            self.assertTrue(handle.closed)

        asyncio.run(_run())

    def test_chunked_large_response_without_content_length_promotes_to_stream_handle(self) -> None:
        class _ChunkedLargeResp:
            status_code = 200
            headers = SimpleNamespace(
                fields=[
                    (b"Content-Type", b"application/javascript"),
                    (b"Transfer-Encoding", b"chunked"),
                ]
            )
            primary_ip = "203.0.113.56"
            local_ip = "172.17.0.3"

            async def aiter_content(self):
                yield b"1" * 1024
                yield b"2" * 1024
                yield b"3" * 1024
                yield b"4" * 1024

            async def aclose(self) -> None:
                return None

        class _ChunkedSession:
            def __init__(self, impersonate: str) -> None:
                self.impersonate = impersonate
                self.closed = False

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args: object) -> None:
                self.closed = True

            async def request(self, **_kwargs: object):
                return _ChunkedLargeResp()

        async def _run() -> None:
            pool: dict[tuple[int, str, str | None], object] = {}
            req = SimpleNamespace(
                method="GET",
                scheme="https",
                host="cdn.test",
                pretty_host="cdn.test",
                port=443,
                path="/bundle.js",
                pretty_url="https://cdn.test/bundle.js",
                headers=[],
                raw_content=b"",
            )
            handle = await _MOD.forward_with_tls_impersonation(
                req,
                "chrome",
                async_session_factory=_ChunkedSession,
                session_pool=pool,
                stream_large_body_bytes=2048,
            )
            self.assertIsInstance(handle, _MOD.ImpersonatedStreamHandle)
            self.assertEqual(len(pool), 0)
            chunks = [c async for c in handle.iter_chunks()]
            self.assertEqual(b"".join(chunks), b"1" * 1024 + b"2" * 1024 + b"3" * 1024 + b"4" * 1024)
            await handle.aclose()
            self.assertTrue(handle.closed)

        asyncio.run(_run())

    def test_concurrent_impersonate_pool_isolates_failures_and_clears_cookies(self) -> None:
        async def _run() -> None:
            gate = asyncio.Event()
            sessions: list[object] = []

            class _IsolatedSession:
                def __init__(self, impersonate: str) -> None:
                    self.impersonate = impersonate
                    self.closed = False
                    self.cookies: dict[str, str] = {}
                    self.seen_cookies_on_entry: list[dict[str, str]] = []
                    sessions.append(self)

                async def __aenter__(self):
                    return self

                async def __aexit__(self, *_args: object) -> None:
                    self.closed = True

                async def request(self, **kwargs: object):
                    self.seen_cookies_on_entry.append(dict(self.cookies))
                    url = str(kwargs.get("url", ""))
                    if "/slow-ok" in url:
                        await gate.wait()
                        if self.closed:
                            raise RuntimeError("session_closed_while_in_flight")
                        self.cookies["sid"] = "leaked-cookie"

                        async def _acontent() -> bytes:
                            return b"slow-ok"

                        async def _aclose() -> None:
                            return None

                        return SimpleNamespace(
                            status_code=200,
                            headers=SimpleNamespace(fields=[(b"Content-Type", b"text/plain")]),
                            primary_ip="203.0.113.10",
                            local_ip="172.17.0.2",
                            acontent=_acontent,
                            aclose=_aclose,
                        )
                    if "/fail-fast" in url:
                        gate.set()
                        raise RuntimeError("Failed to perform, curl: (35) BoringSSL SSL_connect: SSL_ERROR_SYSCALL")

                    async def _acontent() -> bytes:
                        return b"reused-ok"

                    async def _aclose() -> None:
                        return None

                    return SimpleNamespace(
                        status_code=200,
                        headers=SimpleNamespace(fields=[(b"Content-Type", b"text/plain")]),
                        primary_ip="203.0.113.10",
                        local_ip="172.17.0.2",
                        acontent=_acontent,
                        aclose=_aclose,
                    )

            def _make_req(path: str) -> SimpleNamespace:
                return SimpleNamespace(
                    method="GET",
                    scheme="https",
                    host="target.test",
                    pretty_host="target.test",
                    port=443,
                    path=path,
                    pretty_url=f"https://target.test{path}",
                    headers=[],
                    raw_content=b"",
                )

            pool: dict[tuple[int, str, str | None], object] = {}
            task_ok = asyncio.create_task(
                _MOD.forward_with_tls_impersonation(
                    _make_req("/slow-ok"),
                    "chrome",
                    async_session_factory=_IsolatedSession,
                    session_pool=pool,
                    handshake_retry_delays_s=(),
                )
            )
            await asyncio.sleep(0)
            with self.assertRaises(RuntimeError):
                await _MOD.forward_with_tls_impersonation(
                    _make_req("/fail-fast"),
                    "chrome",
                    async_session_factory=_IsolatedSession,
                    session_pool=pool,
                    handshake_retry_delays_s=(),
                )
            resp_ok = await task_ok
            self.assertIsInstance(resp_ok, _MOD.ImpersonatedResponse)
            self.assertEqual(resp_ok.content, b"slow-ok")
            # Next sequential request reuses the healthy checked-in session with cleared cookies.
            resp_reused = await _MOD.forward_with_tls_impersonation(
                _make_req("/after-reuse"),
                "chrome",
                async_session_factory=_IsolatedSession,
                session_pool=pool,
                handshake_retry_delays_s=(),
            )
            self.assertIsInstance(resp_reused, _MOD.ImpersonatedResponse)
            self.assertEqual(len(sessions), 2)
            healthy = sessions[0]
            failed = sessions[1]
            self.assertFalse(healthy.closed)
            self.assertTrue(failed.closed)
            self.assertEqual(healthy.seen_cookies_on_entry, [{}, {}])
            await _MOD._close_async_session(healthy)

        asyncio.run(_run())

    def test_shipper_default_record_ceiling_preserves_7mib_base64_response_and_bridge_timeout_marks_capture_failed(self) -> None:
        self.assertGreaterEqual(_MOD._SHIPPER_MAX_RECORD_BYTES, 22 * 1024 * 1024)
        # 7 MiB raw payload encodes to ~9.33 MiB base64 JSON; default shipper must not strip it.
        shipper = _MOD._SchedulerIngestShipper(
            ingest_url="http://127.0.0.1:1/internal/traffic-audit/v1/attempts/test",
            ingest_token="tok",
        )
        body_b64 = "A" * (9_600_000)
        shipper.enqueue(
            {"seq": 0, "capture_status": "complete", "visibility_reason": None},
            raw_payload={"kind": "https", "response": {"status_code": 200, "headers": [], "body_base64": body_b64}},
        )
        self.assertEqual(len(shipper._queue), 1)
        self.assertEqual(shipper._queue[0]["capture_status"], "complete")
        self.assertIn("raw_payload", shipper._queue[0])

        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp)
            flow = SimpleNamespace(
                request=SimpleNamespace(
                    pretty_host="example.test",
                    host="example.test",
                    port=443,
                    scheme="https",
                    method="GET",
                    path="/stream",
                    pretty_url="https://example.test/stream",
                    headers=[],
                    raw_content=b"",
                ),
                response=None,
                error=None,
                server_conn=None,
                metadata={"deepsonar_stream_error": "bridge_claim_timeout"},
            )
            rec = addon.record_http_flow(flow)
            self.assertIsNotNone(rec)
            self.assertEqual(rec["capture_status"], "capture_failed")
            self.assertEqual(rec["visibility_reason"], "bridge_claim_timeout")

    def test_extended_tls_profiles_and_custom_ja3_akamai_extra_fp_with_repair_feedback_loop(self) -> None:
        # 1. Extended browser families and exact curl_cffi 0.17.1 versions are accepted.
        for prof in ("firefox", "firefox160", "chrome154", "safari270", "tor145", "edge101"):
            req = SimpleNamespace(headers={"X-DeepSonar-TLS-Impersonate": prof})
            self.assertEqual(_MOD.resolve_tls_impersonate_profile(req, "chrome"), prof)

        # 2. Custom JA3 / Akamai / Extra-FP forwarding, session isolation, and header stripping.
        created_sessions: list[dict[str, Any]] = []

        class _CustomFpSession:
            def __init__(self, **kwargs: Any) -> None:
                self.kwargs = kwargs
                self.closed = False
                self.seen_headers: list[tuple[str, str]] = []
                created_sessions.append({"kwargs": kwargs, "inst": self})

            async def __aenter__(self) -> "_CustomFpSession":
                return self

            async def __aexit__(self, *_a: Any) -> None:
                self.closed = True

            async def request(self, **kwargs: Any) -> Any:
                self.seen_headers = list(kwargs.get("headers") or [])
                return SimpleNamespace(
                    status_code=200,
                    headers=[("content-type", "application/json")],
                    content=b'{"ok":true}',
                    primary_ip="127.0.0.1",
                    local_ip="127.0.0.1",
                )

        def _mk_https_flow(headers: dict[str, str]) -> Any:
            return SimpleNamespace(
                request=SimpleNamespace(
                    pretty_host="target.example.test",
                    host="target.example.test",
                    port=443,
                    scheme="https",
                    method="GET",
                    path="/fp",
                    pretty_url="https://target.example.test/fp",
                    headers=dict(headers),
                    raw_content=b"",
                ),
                response=None,
                error=None,
                server_conn=None,
                metadata={},
            )

        def _resp_factory(status: int, content: bytes, headers: list[tuple[str, str]]) -> Any:
            return SimpleNamespace(status_code=status, raw_content=content, headers=headers)

        old_trans = os.environ.get("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT")
        old_out = os.environ.pop("DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR", None)
        os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = "true"
        try:
            # 3. Transparent mode without traffic-audit capture enables TLS impersonation with ZERO disk writes.
            addon = DeepSonarTrafficAuditAddon(
                async_session_factory=_CustomFpSession,
                response_factory=_resp_factory,
                ingest_config_path=None,
            )
            try:
                self.assertTrue(addon._impersonation_enabled)
                self.assertFalse(addon._capture_enabled)

                # Reject malformed JA3 -> returns HTTP 400 RepairFeedback JSON without calling upstream.
                bad_ja3 = _mk_https_flow({
                    "X-DeepSonar-TLS-JA3": "772,4865,0,29,0",
                    "Accept": "application/json",
                })
                asyncio.run(addon.request(bad_ja3))
                self.assertIsNotNone(bad_ja3.response)
                self.assertEqual(bad_ja3.response.status_code, 400)
                err_payload = json.loads(bad_ja3.response.raw_content.decode("utf-8"))
                self.assertEqual(err_payload["error"]["code"], "INVALID_TLS_JA3")
                self.assertEqual(len(created_sessions), 0)
                self.assertNotIn("X-DeepSonar-TLS-JA3", bad_ja3.request.headers)

                # Reject unsupported Extra-FP key & conflicting off + Akamai -> HTTP 400 RepairFeedback.
                bad_extra = _mk_https_flow({"X-DeepSonar-TLS-Extra-FP": '{"unknown_knob": true}'})
                asyncio.run(addon.request(bad_extra))
                self.assertEqual(bad_extra.response.status_code, 400)
                self.assertEqual(json.loads(bad_extra.response.raw_content)["error"]["code"], "INVALID_TLS_EXTRA_FP")

                conflict = _mk_https_flow({
                    "X-DeepSonar-TLS-Impersonate": "off",
                    "X-DeepSonar-TLS-Akamai": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
                })
                asyncio.run(addon.request(conflict))
                self.assertEqual(conflict.response.status_code, 400)
                self.assertEqual(json.loads(conflict.response.raw_content)["error"]["code"], "CONFLICTING_TLS_HEADERS")
                self.assertEqual(len(created_sessions), 0)

                # Corrected retry -> accepted, forwarded with ja3/akamai/extra_fp, headers stripped, ephemeral session closed.
                valid_ja3 = "771,4865-4866-4867-49195,0-23-65281-10-11,29-23-24,0"
                valid_akamai = "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p"
                valid_extra = '{"tls_grease": true, "tls_permute_extensions": false}'
                good_flow = _mk_https_flow({
                    "X-DeepSonar-TLS-JA3": valid_ja3,
                    "X-DeepSonar-TLS-Akamai": valid_akamai,
                    "X-DeepSonar-TLS-Extra-FP": valid_extra,
                    "Accept": "application/json",
                })
                asyncio.run(addon.request(good_flow))
                self.assertIsNotNone(good_flow.response)
                self.assertEqual(good_flow.response.status_code, 200)
                self.assertEqual(len(created_sessions), 1)
                sess_info = created_sessions[0]
                self.assertEqual(sess_info["kwargs"], {
                    "ja3": valid_ja3,
                    "akamai": valid_akamai,
                    "extra_fp": {"tls_grease": True, "tls_permute_extensions": False},
                })
                self.assertTrue(sess_info["inst"].closed, "custom fp session must not stay pooled")
                self.assertEqual(addon._impersonate_sessions, {})
                sent_header_names = {k.lower() for k, _ in sess_info["inst"].seen_headers}
                self.assertTrue(sent_header_names.isdisjoint(_MOD._TLS_CONTROL_HEADERS))
                # Zero files persisted when traffic-audit capture is disabled.
                self.assertFalse(addon.manifest_path.exists())
            finally:
                addon.done()
        finally:
            if old_trans is None:
                os.environ.pop("OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT", None)
            else:
                os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = old_trans
            if old_out is not None:
                os.environ["DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR"] = old_out

    def test_metadata_only_capture_under_default_transparent_impersonation_never_archives_https_plaintext(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp, allow_tls_decryption=False)
            try:
                flow = _make_flow()
                flow.request.scheme = "https"
                flow.request.path = "/secret?token=super-sensitive"
                flow.request.raw_content = b"secret-request-body"
                flow.response.raw_content = b"secret-response-body"
                rec = addon.record_http_flow(flow)
                self.assertIsNotNone(rec)
                self.assertEqual(rec["capture_status"], "plaintext_unavailable")
                self.assertEqual(rec["visibility_reason"], "tls_decryption_disabled")
                self.assertIsNone(rec["blob_sha256"])
                self.assertEqual(rec["path_query"], "/")
                self.assertEqual(list((Path(tmp) / "blobs").glob("*")), [])
                manifest_text = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8")
                self.assertNotIn("super-sensitive", manifest_text)
                self.assertNotIn("secret-request-body", manifest_text)
                self.assertNotIn("secret-response-body", manifest_text)
            finally:
                addon.done()

    def test_egress_trace_tailer_consumes_log_and_drains_on_done(self) -> None:
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        import threading
        import time

        shipped: list[dict[str, object]] = []
        lock = threading.Lock()
        token = "ds_ta_trace_tailer_token_123456"

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with lock:
                    if self.path.endswith("/ingest"):
                        shipped.extend(body.get("records", []))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                trace_log = Path(tmp) / "egress-trace.log"
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    job_id="11111111-1111-4111-8111-111111111111",
                    attempt_id="22222222-2222-4222-8222-222222222222",
                    ingest_url=f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/22222222-2222-4222-8222-222222222222/ingest",
                    ingest_token=token,
                    shipper_poll_interval_s=0.05,
                    egress_trace_log_path=str(trace_log),
                )
                addon.running()
                # File does not exist yet; tailer must wait cleanly and read once created.
                with trace_log.open("w", encoding="utf-8") as fh:
                    fh.write("12:00:00 LEASE+ api.target.local\n")
                    fh.write("12:00:01 FLOW 203.0.113.10:5432 open bytes=12\n")
                    fh.write("12:00:02 FLOW 203.0.113.11:")
                    fh.flush()
                time.sleep(0.3)
                with trace_log.open("a", encoding="utf-8") as fh:
                    fh.write("853 open dot\n")
                    fh.write("12:00:03 DENY 198.51.100.9:22 blocked\n")
                    fh.flush()
                time.sleep(0.3)
                # Truncate to simulate log rotation.
                with trace_log.open("w", encoding="utf-8") as fh:
                    fh.write("12:00:04 FLOW [2001:db8::5]:9000 closed ok\n")
                    fh.flush()
                addon.done()

                self.assertEqual(len(shipped), 3, shipped)
                self.assertEqual([r["protocol"] for r in shipped], ["tcp", "doh_dot", "tcp"])
                self.assertEqual(
                    [r["target_host"] for r in shipped],
                    ["203.0.113.10", "203.0.113.11", "2001:db8::5"],
                )
                self.assertEqual([r["target_port"] for r in shipped], [5432, 853, 9000])
                self.assertEqual(shipped[1]["traffic_class"], "dns")
                self.assertTrue(all(r["observed_proxy_entry"] == "opensandbox:egress-trace" for r in shipped))
                self.assertTrue(all(r["visibility_reason"] == "egress_trace_metadata_only" for r in shipped))
        finally:
            server.shutdown()
            server.server_close()

    def test_egress_trace_tailer_stays_stopped_when_capture_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            trace_log = Path(tmp) / "egress-trace.log"
            trace_log.write_text("12:00:01 FLOW 203.0.113.10:5432 open\n", encoding="utf-8")
            old_env = {
                k: os.environ.pop(k, None)
                for k in (
                    "DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR",
                    "DEEPSONAR_TRAFFIC_AUDIT_INGEST_URL",
                    "DEEPSONAR_TRAFFIC_AUDIT_CONFIG_PATH",
                    "OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT",
                    "DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG",
                )
            }
            try:
                addon = DeepSonarTrafficAuditAddon(egress_trace_log_path=str(trace_log))
                addon.running()
                addon.done()
                self.assertFalse(addon._capture_enabled)
                self.assertIsNone(addon._egress_trace_tailer)
                self.assertEqual(addon.seq, 0)
            finally:
                for k, v in old_env.items():
                    if v is not None:
                        os.environ[k] = v

    def test_entrypoint_forwards_dns_mode_and_creates_egress_trace_dir(self) -> None:
        import subprocess

        entrypoint = Path(__file__).resolve().with_name("deepsonar-egress-entrypoint.sh")
        syntax = subprocess.run(["sh", "-n", str(entrypoint)], capture_output=True, text=True, check=False)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        with tempfile.TemporaryDirectory() as tmp:
            fake_bin = Path(tmp) / "mitmdump-real"
            fake_bin.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\"\n", encoding="utf-8")
            fake_bin.chmod(0o755)
            fake_addon = Path(tmp) / "addon.py"
            fake_addon.write_text("", encoding="utf-8")
            wrapper = Path(tmp) / "entrypoint.sh"
            script = entrypoint.read_text(encoding="utf-8")
            script = script.replace("/var/egress/mitmscripts/deepsonar_traffic_audit_addon.py", str(fake_addon))
            script = script.replace("/usr/local/bin/mitmdump-real", str(fake_bin))
            wrapper.write_text(script, encoding="utf-8")
            wrapper.chmod(0o755)

            trace_log = Path(tmp) / "nested" / "trace" / "egress-trace.log"
            env_with_dns = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT": "true",
                "DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE": "dns@127.0.0.1:5353",
                "DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG": str(trace_log),
            }
            res_on = subprocess.run(["sh", str(wrapper), "-p", "8080"], env=env_with_dns, capture_output=True, text=True, check=True)
            lines_on = res_on.stdout.splitlines()
            self.assertIn("--mode", lines_on)
            self.assertIn("dns@127.0.0.1:5353", lines_on)
            self.assertTrue(trace_log.parent.is_dir())

            env_default = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT": "true",
            }
            res_off = subprocess.run(["sh", str(wrapper), "-p", "8080"], env=env_default, capture_output=True, text=True, check=True)
            self.assertNotIn("--mode", res_off.stdout.splitlines())


if __name__ == "__main__":
    unittest.main()
