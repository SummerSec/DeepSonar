"""Unit tests for shipper HTTP error classification and persistent http_500 bisection (#2018)."""

from __future__ import annotations

import importlib.util
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

_ADDON_PATH = Path(__file__).resolve().with_name("traffic_audit_addon.py")
_SPEC = importlib.util.spec_from_file_location("traffic_audit_addon", _ADDON_PATH)
assert _SPEC is not None and _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MOD)


class ShipperErrorClassificationTests(unittest.TestCase):
    def test_http_status_and_safe_error_code_extraction(self) -> None:
        self.assertEqual(_MOD._http_status_from_error("http_500"), 500)
        self.assertEqual(_MOD._http_status_from_error("http_500:TRAFFIC_INGEST_PG_ERROR"), 500)
        self.assertEqual(_MOD._http_status_from_error("http_413:TOO_LARGE"), 413)
        self.assertIsNone(_MOD._http_status_from_error("connection reset"))
        self.assertIsNone(_MOD._http_status_from_error(None))

        valid_body = json.dumps({"error_code": "TRAFFIC_INGEST_PG_ERROR", "error": "secret"}).encode("utf-8")
        self.assertEqual(_MOD._extract_safe_http_error(500, valid_body), "http_500:TRAFFIC_INGEST_PG_ERROR")

        unsafe_body = json.dumps({"error_code": "bad code with spaces\nsecret"}).encode("utf-8")
        self.assertEqual(_MOD._extract_safe_http_error(500, unsafe_body), "http_500")
        self.assertEqual(_MOD._extract_safe_http_error(502, b"not-json"), "http_502")
        self.assertEqual(_MOD._extract_safe_http_error(503, b""), "http_503")

        self.assertTrue(_MOD._is_payload_reset_error("http_413:TOO_LARGE"))
        self.assertTrue(_MOD._is_payload_reset_error("http_502:BAD_GATEWAY"))
        self.assertTrue(_MOD._is_payload_reset_error("BrokenPipeError: pipe closed"))
        self.assertFalse(_MOD._is_payload_reset_error("http_500:TRAFFIC_INGEST_PG_ERROR"))

        self.assertTrue(_MOD._is_transient_shipper_error("http_429:RATE_LIMITED"))
        self.assertTrue(_MOD._is_transient_shipper_error("http_500:TRAFFIC_INGEST_PG_ERROR"))
        self.assertTrue(_MOD._is_transient_shipper_error("http_503:TRAFFIC_INGEST_DB_UNAVAILABLE"))
        self.assertFalse(_MOD._is_transient_shipper_error("http_400:INVALID_INPUT"))
        self.assertFalse(_MOD._is_transient_shipper_error("http_410:TRAFFIC_INGEST_ATTEMPT_GONE"))
        self.assertFalse(_MOD._is_transient_shipper_error("missing_config"))

    def test_shipper_bisects_persistent_http_500_batch_and_isolates_poison_record(self) -> None:
        seen_batches: list[list[int]] = []
        accepted_seqs: set[int] = set()
        alerts: list[dict[str, object]] = []
        lock = threading.Lock()

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                if self.path.endswith("/attach"):
                    payload = b'{"ok":true}'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                if not self.path.endswith("/ingest"):
                    self.send_response(404)
                    self.end_headers()
                    return
                records = body.get("records", [])
                seqs = [int(r["seq"]) for r in records]
                with lock:
                    seen_batches.append(seqs)
                    if body.get("alert_code") or body.get("dropped_total"):
                        alerts.append(body)
                if 3 in seqs:
                    payload = json.dumps({
                        "error": "traffic audit database write failed",
                        "error_code": "TRAFFIC_INGEST_PG_ERROR",
                    }).encode("utf-8")
                    self.send_response(500)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                with lock:
                    accepted_seqs.update(seqs)
                payload = json.dumps({"ok": True, "ingested": len(seqs)}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            shipper = _MOD._SchedulerIngestShipper(
                ingest_url=f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/att-500",
                ingest_token="ds_ta_test_500",
                max_queue=50,
                poll_interval_s=0.02,
                retry_delays_s=(0.01,),
            )
            for idx in range(1, 7):
                shipper.enqueue(
                    {
                        "seq": idx,
                        "traffic_class": "target",
                        "protocol": "https",
                        "capture_status": "complete",
                        "target_host": "api.lab.internal",
                        "target_port": 443,
                    },
                    None,
                )
            shipper.start()
            self.assertTrue(shipper.flush(timeout_s=5.0))
            shipper.close(flush_timeout_s=2.0)

            self.assertEqual(accepted_seqs, {1, 2, 4, 5, 6})
            self.assertEqual(shipper._total_dropped, 1)
            self.assertIn([3], seen_batches)
            self.assertTrue(
                any("http_500:TRAFFIC_INGEST_PG_ERROR" in str(a.get("alert_message", "")) for a in alerts),
                f"expected alert with http_500:TRAFFIC_INGEST_PG_ERROR, got {alerts}",
            )
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
