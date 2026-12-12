"""Unit tests for the passive OpenSandbox mitmproxy traffic audit addon (#1484)."""

from __future__ import annotations

import base64
import importlib.util
import json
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


class TlsClientOptionTests(unittest.TestCase):
    def test_sets_supported_options_and_ignores_unknown_versions(self) -> None:
        missing = SimpleNamespace()
        self.assertEqual(_MOD.apply_tls_client_options(missing, "ECDHE", "TLS1.2", "TLS1.3"), [])
        options = SimpleNamespace(ciphers_client="", tls_version_client_min="", tls_version_client_max="")
        applied = _MOD.apply_tls_client_options(
            options, "ECDHE-RSA-AES128-GCM-SHA256", "tls1.2", "TLS1_3"
        )
        self.assertEqual(applied, ["ciphers_client", "tls_version_client_min", "tls_version_client_max"])
        self.assertEqual(options.ciphers_client, "ECDHE-RSA-AES128-GCM-SHA256")
        self.assertEqual(options.tls_version_client_min, "TLS1_2")
        self.assertEqual(options.tls_version_client_max, "TLS1_3")
        rejected = SimpleNamespace(ciphers_client="", tls_version_client_min="keep")
        self.assertEqual(_MOD.apply_tls_client_options(rejected, "bad\ncipher", "ssl3", None), [])
        self.assertEqual(rejected.ciphers_client, "")
        self.assertEqual(rejected.tls_version_client_min, "keep")

    def test_impersonation_filter_and_forward_helper(self) -> None:
        http_req = SimpleNamespace(
            scheme="https",
            method="POST",
            pretty_url="https://target.local/v1/check",
            headers={"Accept": "application/json", "Host": "target.local"},
            raw_content=b'{"a":1}',
        )
        self.assertTrue(_MOD.should_impersonate_request(http_req, "target", "chrome"))
        self.assertFalse(_MOD.should_impersonate_request(http_req, "target", "off"))
        self.assertFalse(_MOD.should_impersonate_request(http_req, "model_gateway", "chrome"))
        ws_req = SimpleNamespace(scheme="https", headers={"Upgrade": "websocket"})
        self.assertFalse(_MOD.should_impersonate_request(ws_req, "target", "chrome"))
        sse_req = SimpleNamespace(scheme="https", headers={"Accept": "text/event-stream"})
        self.assertFalse(_MOD.should_impersonate_request(sse_req, "target", "chrome"))

        seen: dict[str, object] = {}

        class _FakeSession:
            def __init__(self, impersonate: str) -> None:
                seen["impersonate"] = impersonate

            def __enter__(self) -> "_FakeSession":
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def request(self, **kwargs: object) -> SimpleNamespace:
                seen["kwargs"] = kwargs
                return SimpleNamespace(
                    status_code=200,
                    headers={"Content-Type": "application/json", "Connection": "keep-alive"},
                    content=b'{"ok":true}',
                )

        res = _MOD.forward_with_tls_impersonation(http_req, "chrome", session_factory=_FakeSession)
        self.assertIsNotNone(res)
        assert res is not None
        status, headers, body = res
        self.assertEqual(status, 200)
        self.assertEqual(headers, [("Content-Type", "application/json")])
        self.assertEqual(body, b'{"ok":true}')
        self.assertEqual(seen["impersonate"], "chrome")
        kwargs = seen["kwargs"]
        assert isinstance(kwargs, dict)
        self.assertIs(kwargs["verify"], True)
        self.assertIs(kwargs["allow_redirects"], False)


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
