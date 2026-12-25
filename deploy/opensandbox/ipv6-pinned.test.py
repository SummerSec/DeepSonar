"""Exercise the pinned Server up to the Docker API boundary without a daemon."""
from contextlib import nullcontext
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import Mock, patch

from opensandbox_server.config import load_config
from opensandbox_server.services.docker.networking import DockerNetworkingMixin
import ipv6_support as support


class HostConfigReached(Exception):
    pass


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.config = Path(__file__).with_name("config.toml")
        self.before = self.config.read_bytes()
        config = patch.object(support, "CONFIG", self.config)
        config.start()
        self.addCleanup(config.stop)

    def tearDown(self):
        self.assertEqual(self.config.read_bytes(), self.before)

    def check_server(self, dual):
        from docker.api.container import ContainerApiMixin

        with patch.object(support.runpy, "run_path") as run_path, \
                patch.object(support.sys, "argv", ["original"]):
            config = support.prepare_server_config()
            support.launch_server(config)
            argv = list(support.sys.argv)
        self.assertTrue(getattr(ContainerApiMixin.put_archive, support._PUT_ARCHIVE_SHIM_ATTR, False))
        run_path.assert_called_once_with("/app/.venv/bin/opensandbox-server", run_name="__main__")
        binary = run_path.call_args.args[0]
        self.assertEqual(binary, "/app/.venv/bin/opensandbox-server")
        self.assertTrue(Path(binary).is_file())
        self.assertEqual(argv[:2], [binary, "--config"])
        path = Path(argv[2])
        self.assertEqual(path == self.config, dual)
        if not dual:
            self.assertEqual(path.parent, Path("/dev/shm"))
            self.addCleanup(path.unlink)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(path.read_bytes(), self.before.replace(b"disable_ipv6 = true", b"disable_ipv6 = false"))
        server = Mock(app_config=load_config(path))
        api = server.docker_client.api
        api.create_host_config.side_effect = HostConfigReached
        with self.assertRaises(HostConfigReached):
            DockerNetworkingMixin._start_egress_sidecar(server, "fixture", None, "fixture", 40001, 40002)
        api.create_container.assert_not_called()
        kwargs = api.create_host_config.call_args.kwargs
        if dual:
            self.assertEqual(kwargs["sysctls"], {f"net.ipv6.conf.{name}.disable_ipv6": 1
                                                  for name in ("all", "default", "lo")})
        else:
            self.assertNotIn("sysctls", kwargs)

    def test_dual_stack(self):
        self.assertFalse(support.ipv4_only(), "this gate requires a dual-stack runner")
        self.check_server(True)

    def test_conflicting_kernel_evidence(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(support, "NET", Path(tmp)), \
                patch.object(support.runpy, "run_path") as run_path:
            (Path(tmp) / "ipv4").mkdir()
            (Path(tmp) / "ipv4/ip_forward").write_bytes(b"1")
            with patch.object(socket, "socket", side_effect=[nullcontext(), nullcontext()]), \
                    self.assertRaises(RuntimeError):
                support.prepare_server_config()
            run_path.assert_not_called()

    def test_simulated_ipv4_only(self):
        with patch.object(support, "ipv4_only", return_value=True), \
                patch.object(support, "require_local_engine") as verify:
            self.check_server(False)
            verify.assert_called_once()


if __name__ == "__main__":
    unittest.main()
