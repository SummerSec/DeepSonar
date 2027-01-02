import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("resource_preflight", Path(__file__).with_name("resource-preflight.py"))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


class ResourcePreflightTests(unittest.TestCase):
    def info(self, **overrides):
        return {"CpuCfsQuota": True, "MemoryLimit": True, "PidsLimit": True,
                "CgroupVersion": "2", "SecurityOptions": [], "Warnings": None, **overrides}

    def rejects(self, info, code):
        with self.assertRaises(preflight.ResourcePreflightError) as result:
            preflight.validate_limits(info)
        self.assertEqual(result.exception.code, code)

    def test_supported_rootful_and_delegated_rootless(self):
        for info in (self.info(), self.info(CgroupVersion="1"), self.info(SecurityOptions=["name=rootless"])):
            preflight.validate_limits(info)

    def test_rootless_cgroups_v1_is_rejected_even_if_flags_claim_support(self):
        for version in (1, "1", "v1"):
            for rootless in ({"SecurityOptions": ["name=rootless"]}, {"Rootless": True}):
                self.rejects(self.info(CgroupVersion=version, **rootless), "SANDBOX_RESOURCE_LIMITS_UNSUPPORTED")

    def test_each_disabled_controller_and_explicit_warning(self):
        for key in preflight.LIMITS:
            self.rejects(self.info(**{key: False}), "SANDBOX_RESOURCE_LIMITS_UNSUPPORTED")
        self.rejects(self.info(Warnings=["Resource limits are not supported and ignored on cgroups V1 rootless systems"]),
                     "SANDBOX_RESOURCE_LIMITS_UNSUPPORTED")

    def test_missing_or_non_boolean_capabilities_fail_closed(self):
        for key in preflight.LIMITS:
            for value in (None, 0, 1, "true", "false"):
                self.rejects(self.info(**{key: value}), "SANDBOX_RESOURCE_LIMITS_UNKNOWN")
            info = self.info()
            del info[key]
            self.rejects(info, "SANDBOX_RESOURCE_LIMITS_UNKNOWN")
        for info in (None, [], self.info(SecurityOptions=[{}]), self.info(SecurityOptions={}),
                     self.info(Warnings=""), self.info(Warnings="unsupported"),
                     self.info(SecurityOptions=["name=rootless"], CgroupVersion=None)):
            self.rejects(info, "SANDBOX_RESOURCE_LIMITS_UNKNOWN")

    def test_engine_query_is_read_only_and_bounded(self):
        with patch.object(preflight, "UnixHTTPConnection") as factory:
            connection = factory.return_value
            connection.getresponse.return_value.status = 200
            connection.getresponse.return_value.read.return_value = json.dumps(self.info()).encode()
            preflight.validate_limits(preflight.read_engine_info())
            factory.assert_called_once_with("/var/run/docker.sock")
            connection.request.assert_called_once_with("GET", "/info")
            connection.getresponse.return_value.read.assert_called_once_with(preflight.INFO_LIMIT + 1)
            connection.close.assert_called_once()
        for status, body in ((503, b"secret"), (200, b"x" * (preflight.INFO_LIMIT + 1))):
            with patch.object(preflight, "UnixHTTPConnection") as factory:
                response = factory.return_value.getresponse.return_value
                response.status, response.read.return_value = status, body
                with self.assertRaises(preflight.ResourcePreflightError):
                    preflight.read_engine_info()
                factory.return_value.close.assert_called_once()

    def test_override_requires_original_command_and_entrypoint(self):
        image = "mirror.example/opensandbox/server@sha256:" + "a" * 64
        with patch("docker.DockerClient") as factory, patch.object(preflight.shutil, "which", return_value="/app/.venv/bin/opensandbox-server"), \
                patch.object(preflight, "read_engine_info", return_value=self.info()), \
                patch.dict(os.environ, OPENSANDBOX_CHECK_IMAGE=image), contextlib.redirect_stdout(io.StringIO()):
            client = factory.return_value
            original = {"Entrypoint": ["opensandbox-server"], "Cmd": ["--config", "/etc/opensandbox/config.toml"]}
            for change in ({}, {"Entrypoint": ["/custom-init"]}, {"Cmd": ["--other"]}, {"Cmd": None}):
                client.images.get.return_value.attrs = {"Config": {**original, **change}}
                self.assertEqual(preflight.main(), 1 if change else 0)
                client.images.get.assert_called_with(image)
            self.assertEqual(client.close.call_count, 4)
            os.environ["OPENSANDBOX_CHECK_IMAGE"] = "example:latest"
            self.assertEqual(preflight.main(), 1)
            self.assertEqual(client.images.get.call_count, 4)

    def test_startup_exit_and_redaction(self):
        for response, code in ((self.info(), 0), (self.info(PidsLimit=False), 1), ([], 1)):
            output = io.StringIO()
            with patch.object(preflight, "read_engine_info", return_value=response), contextlib.redirect_stdout(output):
                self.assertEqual(preflight.main(), code)
            self.assertIn("SANDBOX_RESOURCE_", output.getvalue())
        output = io.StringIO()
        with patch.object(preflight, "read_engine_info", side_effect=OSError("credential=must-not-leak")), contextlib.redirect_stdout(output):
            self.assertEqual(preflight.main(), 1)
        self.assertNotIn("must-not-leak", output.getvalue())
        self.assertIn("SANDBOX_RESOURCE_LIMITS_UNKNOWN", output.getvalue())

    def test_validate_container_limits_enforces_cpu_memory_pids_and_ceilings(self):
        mem = 512 * 1024 * 1024
        valid = {"HostConfig": {"Memory": mem, "MemorySwap": mem, "PidsLimit": 256, "NanoCpus": 2_000_000_000, "CpuQuota": 0}}
        preflight.validate_container_limits(valid)
        preflight.validate_container_limits(
            valid,
            expected_limits={"memory": mem, "pids_limit": 256, "nano_cpus": 2_000_000_000},
        )
        # CpuQuota + CpuPeriod alone satisfies CPU enforcement and respects nano_cpus ceiling.
        quota_valid = {"HostConfig": {"Memory": 1024, "MemorySwap": 1024, "PidsLimit": 64, "NanoCpus": 0, "CpuQuota": 100_000, "CpuPeriod": 100_000}}
        preflight.validate_container_limits(quota_valid, expected_limits={"nano_cpus": 1_000_000_000})
        # CpuQuota=100000 / CpuPeriod=10000 = 10 cores exceeds 2-core ceiling.
        with self.assertRaises(preflight.ResourcePreflightError) as err:
            preflight.validate_container_limits(
                {"HostConfig": {"Memory": 1024, "MemorySwap": 1024, "PidsLimit": 64, "NanoCpus": 0, "CpuQuota": 100_000, "CpuPeriod": 10_000}},
                expected_limits={"nano_cpus": 2_000_000_000},
            )
        self.assertEqual(err.exception.code, "SANDBOX_RESOURCE_LIMITS_UNENFORCED")

        for bad in (
            None,
            {},
            {"HostConfig": {"Memory": 0, "MemorySwap": 0, "PidsLimit": 64, "NanoCpus": 1_000_000_000}},
            {"HostConfig": {"Memory": 1024, "PidsLimit": 64, "NanoCpus": 1_000_000_000}},
            {"HostConfig": {"Memory": 1024, "MemorySwap": 0, "PidsLimit": 64, "NanoCpus": 1_000_000_000}},
            {"HostConfig": {"Memory": 1024, "MemorySwap": -1, "PidsLimit": 64, "NanoCpus": 1_000_000_000}},
            {"HostConfig": {"Memory": 1024, "MemorySwap": 2048, "PidsLimit": 64, "NanoCpus": 1_000_000_000}},
            {"HostConfig": {"Memory": 1024, "MemorySwap": 1024, "PidsLimit": -1, "NanoCpus": 1_000_000_000}},
            {"HostConfig": {"Memory": 1024, "MemorySwap": 1024, "PidsLimit": 64, "NanoCpus": 0, "CpuQuota": 100_000}},
            {"HostConfig": {"Memory": 1024, "MemorySwap": 1024, "PidsLimit": 64, "NanoCpus": 0, "CpuQuota": 0}},
            {"HostConfig": {"Memory": True, "MemorySwap": True, "PidsLimit": 64, "NanoCpus": 1_000_000_000}},
        ):
            with self.assertRaises(preflight.ResourcePreflightError) as err:
                preflight.validate_container_limits(bad)
            self.assertEqual(err.exception.code, "SANDBOX_RESOURCE_LIMITS_UNENFORCED")

        for ceiling in (
            {"memory": 256 * 1024 * 1024},
            {"pids_limit": 128},
            {"nano_cpus": 1_000_000_000},
            {"memory": True},
            {"pids_limit": "64"},
            {"nano_cpus": -1},
        ):
            with self.assertRaises(preflight.ResourcePreflightError) as err:
                preflight.validate_container_limits(valid, expected_limits=ceiling)
            self.assertEqual(err.exception.code, "SANDBOX_RESOURCE_LIMITS_UNENFORCED")

    def test_main_checks_container_when_env_is_set(self):
        env = {
            "OPENSANDBOX_CHECK_CONTAINER": "sandbox-123",
            "OPENSANDBOX_EXPECTED_MEMORY_BYTES": str(512 * 1024 * 1024),
            "OPENSANDBOX_EXPECTED_PIDS_LIMIT": "256",
            "OPENSANDBOX_EXPECTED_NANO_CPUS": "2000000000",
        }
        with patch.object(preflight, "read_engine_info", return_value=self.info()), \
                patch.object(preflight, "check_container_limits") as check, \
                patch.dict(os.environ, env), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(preflight.main(), 0)
            check.assert_called_once_with(
                "sandbox-123",
                expected_limits={"memory": 512 * 1024 * 1024, "pids_limit": 256, "nano_cpus": 2_000_000_000},
            )
        output = io.StringIO()
        with patch.object(preflight, "read_engine_info", return_value=self.info()), \
                patch.object(preflight, "check_container_limits", side_effect=preflight.ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "missing CPU")), \
                patch.dict(os.environ, OPENSANDBOX_CHECK_CONTAINER="sandbox-123"), \
                contextlib.redirect_stdout(output):
            self.assertEqual(preflight.main(), 1)
        self.assertIn("SANDBOX_RESOURCE_LIMITS_UNENFORCED", output.getvalue())


if __name__ == "__main__":
    unittest.main()
