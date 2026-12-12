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
        sse_res = asyncio.run(
            _MOD.forward_with_tls_impersonation(
                get_req,
                "chrome",
                async_session_factory=_SseAsyncSession,
            )
        )
        self.assertIsNotNone(sse_res)
        assert sse_res is not None
        self.assertTrue(sse_res.streaming)
        self.assertEqual(sse_res.content, b'{"ok":true}')
        self.assertEqual(sse_res.status_code, 200)
        self.assertEqual(seen["sse_calls"], 1)

        class _PostSseResponse:
            status_code = 200
            primary_ip = "203.0.113.30"
            local_ip = "10.0.0.10"
            headers = SimpleNamespace(fields=[(b"Content-Type", b"text/event-stream; charset=utf-8")])

            async def aiter_content(self):
                yield b"data: one\n\n"
                yield b"data: two\n\n"

            async def aclose(self) -> None:
                seen["post_sse_closed"] = True

        class _PostSseSession:
            def __init__(self, impersonate: str) -> None:
                seen["post_sse_impersonate"] = impersonate

            async def __aenter__(self) -> "_PostSseSession":
                return self

            async def __aexit__(self, *_args: object) -> None:
                return None

            async def request(self, **kwargs: object) -> _PostSseResponse:
                prev = seen.get("post_sse_calls")
                seen["post_sse_calls"] = (prev + 1) if isinstance(prev, int) else 1
                seen["post_sse_kwargs"] = kwargs
                return _PostSseResponse()

        with tempfile.TemporaryDirectory() as tmp:
            post_sse_addon = DeepSonarTrafficAuditAddon(
                output_dir=tmp,
                response_factory=lambda s, c, h: SimpleNamespace(status_code=s, raw_content=c, headers=h, stream=False),
                async_session_factory=_PostSseSession,
            )
            post_sse_flow = SimpleNamespace(
                request=SimpleNamespace(
                    pretty_host="target.local",
                    host="target.local",
                    port=443,
                    scheme="https",
                    method="POST",
                    path="/v1/stream",
                    pretty_url="https://target.local/v1/stream",
                    headers={"Accept": "application/json"},
                    raw_content=b'{"prompt":"hi"}',
                ),
                response=None,
                error=None,
                metadata={},
                server_conn=SimpleNamespace(peername=None, sockname=None),
            )
            asyncio.run(post_sse_addon.request(post_sse_flow))
            self.assertEqual(seen["post_sse_calls"], 1)
            self.assertIsNotNone(post_sse_flow.response)
            self.assertEqual(post_sse_flow.response.raw_content, b"data: one\n\ndata: two\n\n")
            self.assertIs(seen.get("post_sse_closed"), True)
            rec = post_sse_addon.record_http_flow(post_sse_flow)
            assert rec is not None
            self.assertEqual(rec["protocol"], "sse")
            self.assertEqual(rec["capture_status"], "complete")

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

    def test_quota_exceeded_marks_truncated_instead_of_complete(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp, max_bytes=1024)
            flow = _make_flow(resp_body=b"A" * 4096)
            rec = addon.record_http_flow(flow)
            self.assertEqual(rec["capture_status"], "truncated")
            self.assertEqual(rec["visibility_reason"], "storage_quota_exceeded")
            self.assertIsNone(rec["blob_sha256"])

    def test_sse_sets_streaming_and_tls_failure_records_gap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            addon = DeepSonarTrafficAuditAddon(output_dir=tmp)
            flow = _make_flow(resp_headers={"Content-Type": "text/event-stream"})
            addon.responseheaders(flow)
            self.assertTrue(flow.response.stream)
            addon.tls_failed_server(
                SimpleNamespace(conn=SimpleNamespace(sni="badcert.local", address=("127.0.0.1", 443), error="CERT_INVALID"))
            )
            lines = (Path(tmp) / "records.ndjson").read_text(encoding="utf-8").strip().splitlines()
            last = json.loads(lines[-1])
            self.assertEqual(last["capture_status"], "plaintext_unavailable")
            self.assertIn("tls_verify_failed", last["visibility_reason"])


if __name__ == "__main__":
    unittest.main()
