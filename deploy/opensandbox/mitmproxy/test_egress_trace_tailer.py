"""Regression tests for egress_trace_tailer, addon wiring, and entrypoint DNS mode (#2039)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from egress_trace_tailer import EgressTraceTailer, _MAX_LINE_BYTES, normalize_egress_trace_target_ip  # noqa: E402
from traffic_audit_addon import DeepSonarTrafficAuditAddon  # noqa: E402


class TestEgressTraceTailer(unittest.TestCase):
    def test_normalize_egress_trace_target_ip_respects_upstream_proxy_and_ip_validation(self) -> None:
        self.assertEqual(normalize_egress_trace_target_ip("203.0.113.10", upstream_proxy=""), ("203.0.113.10", False))
        self.assertEqual(normalize_egress_trace_target_ip("[2001:db8::5]", upstream_proxy=""), ("2001:db8::5", False))
        self.assertEqual(normalize_egress_trace_target_ip("api.example.test", upstream_proxy=""), (None, False))
        self.assertEqual(
            normalize_egress_trace_target_ip("203.0.113.10", upstream_proxy="http://127.0.0.1:8888"),
            (None, True),
        )

    def test_tailer_handles_binary_chunks_rotation_drain_truncation_and_error_reporting(self) -> None:
        state_lock = threading.Lock()
        lines: list[str] = []
        errors: list[Exception] = []
        first_seen = threading.Event()
        second_seen = threading.Event()
        rotated_seen = threading.Event()
        error_seen = threading.Event()

        def on_line(line: str) -> None:
            with state_lock:
                lines.append(line)
            if "BAD" in line:
                raise RuntimeError("boom")
            if "FLOW-1" in line:
                first_seen.set()
            if "FLOW-2" in line:
                second_seen.set()
            if "FLOW-NEW" in line:
                rotated_seen.set()

        def on_error(exc: Exception) -> None:
            with state_lock:
                errors.append(exc)
            error_seen.set()

        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "egress-trace.log"
            tailer = EgressTraceTailer(
                log,
                on_line,
                on_error=on_error,
                poll_interval_s=0.02,
                chunk_bytes=256,
            )
            tailer.start()
            try:
                log.write_bytes(b"12:00:01 FLOW-1 203.0.113.1:443\n" + (b"x" * 1024) + b"\n12:00:02 BAD\n")
                self.assertTrue(first_seen.wait(2.0))
                self.assertTrue(error_seen.wait(2.0))
                with state_lock:
                    self.assertEqual(len(errors), 1)
                self.assertEqual(tailer.error_count, 1)

                # Rotate file: append a trailing line to old inode right before rename.
                with log.open("ab") as fh:
                    fh.write(b"12:00:03 FLOW-2 203.0.113.2:853")
                log.rename(Path(tmp) / "egress-trace.log.1")
                log.write_bytes(b"12:00:04 FLOW-NEW 203.0.113.3:9000 " + (b"p" * 80) + b"\n")
                self.assertTrue(rotated_seen.wait(2.0))
                self.assertTrue(second_seen.wait(2.0))

                # Truncate in place to shorter length with no trailing newline; close() must flush it.
                log.write_bytes(b"12:00:05 FLOW-FINAL 203.0.113.4:443")
            finally:
                tailer.close(timeout_s=2.0)

            with state_lock:
                snapshot = list(lines)
            self.assertTrue(any("FLOW-2" in ln for ln in snapshot), snapshot)
            self.assertTrue(any("FLOW-NEW" in ln for ln in snapshot), snapshot)
            self.assertTrue(any("FLOW-FINAL" in ln for ln in snapshot), snapshot)

    def test_tailer_discards_oversized_line_once_and_emits_following_line(self) -> None:
        lines: list[str] = []
        errors: list[Exception] = []
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "egress-trace.log"
            oversized = (b"OVERSIZED-" + (b"a" * (_MAX_LINE_BYTES + 2048)) + b"-TAIL\n")
            log.write_bytes(oversized + b"12:00:10 FLOW 203.0.113.9:443 ok\n")
            tailer = EgressTraceTailer(log, lines.append, on_error=errors.append, chunk_bytes=1024)
            tailer.close()
        self.assertEqual(len(errors), 1, errors)
        self.assertEqual(lines, ["12:00:10 FLOW 203.0.113.9:443 ok"])

    def test_addon_init_with_existing_config_and_exact_ingest_paths(self) -> None:
        attempt_id = "22222222-2222-4222-8222-222222222222"
        job_id = "11111111-1111-4111-8111-111111111111"
        token = "ds_ta_trace_tailer_token_123456"
        shipped: list[dict[str, object]] = []
        alerts: list[dict[str, object]] = []
        paths: list[str] = []
        auth_headers: list[str | None] = []
        lock = threading.Lock()
        shipped_event = threading.Event()
        alert_event = threading.Event()

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with lock:
                    paths.append(self.path)
                    auth_headers.append(self.headers.get("Authorization"))
                    if self.path == f"/internal/traffic-audit/v1/attempts/{attempt_id}/ingest":
                        shipped.extend(body.get("records", []))
                        if body.get("dropped_delta", 0) > 0:
                            alerts.append(body)
                            alert_event.set()
                        if len(shipped) >= 3:
                            shipped_event.set()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                trace_log = Path(tmp) / "egress-trace.log"
                trace_log.write_text(
                    "12:00:00 LEASE+ api.target.local\n"
                    "12:00:01 FLOW 203.0.113.10:5432 open bytes=12\n"
                    "12:00:02 FLOW 203.0.113.11:853 open dot\n"
                    "12:00:03 FLOW api.target.local:443 open\n",
                    encoding="utf-8",
                )
                cfg_path = Path(tmp) / "ingest.json"
                cfg_path.write_text(
                    json.dumps({
                        "job_id": job_id,
                        "attempt_id": attempt_id,
                        "agent_instance_id": "audit:11111111:22222222",
                        "agent_role": "audit",
                        "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/{attempt_id}",
                        "ingest_token": token,
                        "allow_tls_decryption": True,
                    }),
                    encoding="utf-8",
                )
                addon = DeepSonarTrafficAuditAddon(
                    output_dir=tmp,
                    ingest_config_path=str(cfg_path),
                    shipper_poll_interval_s=0.05,
                    egress_trace_log_path=str(trace_log),
                )
                addon.running()
                self.assertTrue(shipped_event.wait(3.0), shipped)
                # Append an oversized line to verify tailer error propagates to shipper dropped_delta/alert.
                with trace_log.open("ab") as fh:
                    fh.write((b"x" * (_MAX_LINE_BYTES + 2048)) + b"\n")
                self.assertTrue(alert_event.wait(3.0), alerts)
                addon.done()

                self.assertIn(f"/internal/traffic-audit/v1/attempts/{attempt_id}/ingest", paths)
                self.assertTrue(all(h == f"Bearer {token}" for h in auth_headers), auth_headers)
                self.assertEqual([r["protocol"] for r in shipped], ["tcp", "doh_dot", "tcp"])
                self.assertEqual([r["observed_target_ip"] for r in shipped], ["203.0.113.10", "203.0.113.11", None])
                self.assertTrue(all(r["job_id"] == job_id and r["attempt_id"] == attempt_id for r in shipped))
                self.assertEqual(shipped[1]["traffic_class"], "dns")
                self.assertEqual(alerts[0]["alert_code"], "shipper_dropped")
                self.assertGreater(alerts[0]["dropped_delta"], 0)
                self.assertIn("egress_trace_error:", alerts[0]["alert_message"])
        finally:
            server.shutdown()
            server.server_close()

    def test_transparent_mode_starts_tailer_when_sidecar_config_arrives_after_running(self) -> None:
        attempt_id = "33333333-3333-4333-8333-333333333333"
        job_id = "44444444-4444-4444-8444-444444444444"
        token = "ds_ta_delayed_sidecar_token_1234"
        shipped: list[dict[str, object]] = []
        shipped_event = threading.Event()
        lock = threading.Lock()

        class _Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: object) -> None:
                return None

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                with lock:
                    if self.path == f"/internal/traffic-audit/v1/attempts/{attempt_id}/ingest":
                        shipped.extend(body.get("records", []))
                        if shipped:
                            shipped_event.set()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true,"skipped":0}')

        server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        keys = (
            "DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR",
            "DEEPSONAR_TRAFFIC_AUDIT_INGEST_URL",
            "DEEPSONAR_TRAFFIC_AUDIT_CONFIG_PATH",
            "OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT",
            "DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG",
        )
        old_env = {k: os.environ.pop(k, None) for k in keys}
        try:
            with tempfile.TemporaryDirectory() as tmp:
                trace_log = Path(tmp) / "egress-trace.log"
                trace_log.write_text("12:00:01 FLOW 203.0.113.55:9000 open\n", encoding="utf-8")
                cfg_path = Path(tmp) / "ingest.json"
                os.environ["OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT"] = "true"
                os.environ["DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG"] = str(trace_log)
                # Explicit ingest_config_path=None simulates delayed default sidecar arrival.
                import shutil
                import traffic_audit_addon as mod

                default_out = Path("/tmp/deepsonar-traffic-audit")
                existed_before = default_out.exists()
                old_default = mod._DEFAULT_SIDECAR_CONFIG_PATH
                mod._DEFAULT_SIDECAR_CONFIG_PATH = str(cfg_path)
                try:
                    addon = DeepSonarTrafficAuditAddon(shipper_poll_interval_s=0.05)
                    addon.running()
                    self.assertFalse(addon._capture_enabled)
                    self.assertIsNone(addon._egress_trace_tailer)
                    # Deliver sidecar config after running() started.
                    cfg_path.write_text(
                        json.dumps({
                            "job_id": job_id,
                            "attempt_id": attempt_id,
                            "agent_instance_id": "audit:delayed",
                            "agent_role": "audit",
                            "ingest_url": f"http://127.0.0.1:{port}/internal/traffic-audit/v1/attempts/{attempt_id}",
                            "ingest_token": token,
                            "allow_tls_decryption": True,
                        }),
                        encoding="utf-8",
                    )
                    self.assertTrue(shipped_event.wait(3.0), shipped)
                    addon.done()
                finally:
                    mod._DEFAULT_SIDECAR_CONFIG_PATH = old_default
                    if not existed_before and default_out.exists():
                        shutil.rmtree(default_out, ignore_errors=True)
                self.assertEqual(shipped[0]["job_id"], job_id)
                self.assertEqual(shipped[0]["attempt_id"], attempt_id)
                self.assertEqual(shipped[0]["agent_instance_id"], "audit:delayed")
                self.assertEqual(shipped[0]["observed_target_ip"], "203.0.113.55")
        finally:
            for k, v in old_env.items():
                if v is not None:
                    os.environ[k] = v
            server.shutdown()
            server.server_close()

    def test_addon_stays_stopped_when_capture_disabled(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            trace_log = Path(tmp) / "egress-trace.log"
            trace_log.write_text("12:00:01 FLOW 203.0.113.10:5432 open\n", encoding="utf-8")
            keys = (
                "DEEPSONAR_TRAFFIC_AUDIT_OUT_DIR",
                "DEEPSONAR_TRAFFIC_AUDIT_INGEST_URL",
                "DEEPSONAR_TRAFFIC_AUDIT_CONFIG_PATH",
                "OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT",
                "DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG",
            )
            old_env = {k: os.environ.pop(k, None) for k in keys}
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

    def test_entrypoint_validates_dns_mode_and_tolerates_unwritable_trace_dir(self) -> None:
        entrypoint = HERE / "deepsonar-egress-entrypoint.sh"
        syntax = subprocess.run(["sh", "-n", str(entrypoint)], capture_output=True, text=True, check=False)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)

        with tempfile.TemporaryDirectory() as tmp:
            fake_bin = Path(tmp) / "mitmdump-real"
            fake_bin.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\"\n", encoding="utf-8")
            fake_bin.chmod(0o755)
            fake_addon = Path(tmp) / "addon.py"
            fake_addon.write_text("", encoding="utf-8")
            wrapper = Path(tmp) / "entrypoint.sh"
            script = (
                entrypoint.read_text(encoding="utf-8")
                .replace("/var/egress/mitmscripts/deepsonar_traffic_audit_addon.py", str(fake_addon))
                .replace("/usr/local/bin/mitmdump-real", str(fake_bin))
            )
            wrapper.write_text(script, encoding="utf-8")
            wrapper.chmod(0o755)

            base_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT": "true"}

            trace_log = Path(tmp) / "nested" / "egress-trace.log"
            for valid in ("dns", "dns@5353", "dns@127.0.0.1:5353", "dns@[::1]:5353"):
                res_on = subprocess.run(
                    ["sh", str(wrapper), "-p", "8080"],
                    env={**base_env, "DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE": valid, "DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG": str(trace_log)},
                    capture_output=True, text=True, check=True,
                )
                self.assertIn("--mode", res_on.stdout.splitlines(), valid)
                self.assertIn(valid, res_on.stdout.splitlines(), valid)
            self.assertTrue(trace_log.parent.is_dir())

            for invalid in ("dns@", "dns@::::", "dns@-", "dns@[]", "dns@0", "dns@99999", "regular@0.0.0.0:9999"):
                res_bad = subprocess.run(
                    ["sh", str(wrapper), "-p", "8080"],
                    env={**base_env, "DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE": invalid},
                    capture_output=True, text=True, check=True,
                )
                self.assertNotIn("--mode", res_bad.stdout.splitlines(), invalid)
                self.assertIn("ignoring invalid DEEPSONAR_TRAFFIC_AUDIT_DNS_MODE", res_bad.stderr, invalid)

            blocker = Path(tmp) / "file_not_dir"
            blocker.write_text("x", encoding="utf-8")
            res_ro = subprocess.run(
                ["sh", str(wrapper), "-p", "8080"],
                env={**base_env, "DEEPSONAR_TRAFFIC_AUDIT_EGRESS_TRACE_LOG": str(blocker / "sub" / "trace.log")},
                capture_output=True, text=True, check=True,
            )
            self.assertIn("-p", res_ro.stdout.splitlines())
            self.assertIn("warning: cannot create egress-trace log directory", res_ro.stderr)


if __name__ == "__main__":
    unittest.main()
