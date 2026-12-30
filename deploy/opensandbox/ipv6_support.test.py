"""Synthetic kernels, no Docker daemon or firewall changes."""
from contextlib import nullcontext
import errno
import gzip
from io import BytesIO
import os
from pathlib import Path
import socket
import subprocess
import sys
import tarfile
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

import ipv6_support as support
from egress import redirect


class KernelTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.net = Path(tmp.name)
        (self.net / "ipv4").mkdir()
        (self.net / "ipv4/ip_forward").write_bytes(b"1\n")
        proc = patch.object(support, "NET", self.net)
        proc.start()
        self.addCleanup(proc.stop)

    def test_absence_needs_specific_socket_failure(self):
        for code in (errno.EAFNOSUPPORT, errno.EPERM, errno.EPROTONOSUPPORT):
            with patch.object(socket, "socket", side_effect=[nullcontext(), OSError(code, "test")]):
                if code == errno.EAFNOSUPPORT:
                    self.assertTrue(support.ipv4_only())
                else:
                    with self.assertRaises(OSError):
                        support.ipv4_only()
        with patch.object(socket, "socket", side_effect=[nullcontext(), nullcontext()]):
            with self.assertRaises(RuntimeError):
                support.ipv4_only()
        with patch.object(Path, "stat", side_effect=PermissionError()):
            with self.assertRaises(PermissionError):
                support.ipv4_only()
        (self.net / "ipv4/ip_forward").unlink()
        with self.assertRaises(FileNotFoundError):
            support.ipv4_only()

    def test_partial_or_dual_stack(self):
        for name in ("all", "lo", "default"):
            p = self.net / "ipv6/conf" / name / "disable_ipv6"
            p.parent.mkdir(parents=True)
            p.write_bytes(b"1\n")
            if name != "default":
                with self.assertRaises(FileNotFoundError):
                    support.ipv4_only()
        self.assertFalse(support.ipv4_only())

    def test_foreign_engine_refused(self):
        docker = Mock()
        client = docker.DockerClient.return_value
        client.containers.get.return_value.id = "0" * 64
        with patch.dict(sys.modules, docker=docker), patch.object(socket, "gethostname", return_value="a" * 12), \
                patch.dict(support.os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError):
                support.require_local_engine()
            client.close.assert_called_once()
            support.os.environ["DOCKER_HOST"] = "tcp://example.invalid"
            with self.assertRaises(RuntimeError):
                support.require_local_engine()
            docker.DockerClient.assert_called_once()

    def test_config_integrity(self):
        original = Path(__file__).with_name("config.toml").read_text(encoding="utf-8")
        expected = original.replace("disable_ipv6 = true", "disable_ipv6 = false")
        self.assertEqual(support.runtime_config(original), expected)
        with self.assertRaises(ValueError):
            support.runtime_config(expected)
        with self.assertRaises(ValueError):
            support.runtime_config(original + "\n[other]\ndisable_ipv6 = true\n")
        with patch.object(support, "ipv4_only", return_value=False), \
                patch.object(support, "install_put_archive_shim") as install_shim, \
                patch.object(support, "install_kill_exited_shim") as install_kill_shim, \
                patch.object(support.runpy, "run_path") as run_path, \
                patch.object(support.sys, "argv", ["original"]):
            config = support.prepare_server_config()
            self.assertEqual(config, support.CONFIG)
            support.launch_server(config)
            install_shim.assert_called_once_with()
            install_kill_shim.assert_called_once_with()
            self.assertEqual(support.sys.argv, [support.SERVER, "--config", str(support.CONFIG)])
            run_path.assert_called_once_with(support.SERVER, run_name="__main__")


class RedirectTests(unittest.TestCase):
    def test_only_two_ipv6_tables(self):
        before = b"delete table ip opensandbox_dns_redirect\nadd table ip opensandbox_dns_redirect\n"
        after = b"add table inet opensandbox\nadd table ip6 unrelated\n"
        for name in (b"opensandbox_dns_redirect", b"opensandbox_mitm_redirect"):
            block = (b"flush table ip6 " + name + b"\nadd table ip6 " + name +
                     b"\nadd chain ip6 " + name + b" output { type nat hook output priority -100; policy accept; }\n"
                     b"add rule ip6 " + name + b" output tcp dport { 80, 443 } redirect to :9789\n"
                     b"table ip6 " + name + b" {\n chain output {\n tcp dport { 80, 443 } return\n }\n}\n")
            self.assertEqual(redirect.filter_redirects(before + block + after), before + after)
            self.assertEqual(redirect.filter_redirects(b"delete table ip6 " + name + b"\n"), b"")
        for malformed in (b"table ip6 opensandbox_dns_redirect {\n",
                          b"flush table ip6 opensandbox_dns_redirect; flush table inet opensandbox\n"):
            with self.assertRaises(ValueError):
                redirect.filter_redirects(malformed)

    def test_keep_policy_and_exit_code(self):
        stream = BytesIO(b"add table inet opensandbox\ndelete table ip6 opensandbox_dns_redirect\n")
        with patch.object(redirect, "ipv4_only", return_value=True), \
                patch.object(sys, "stdin", Mock(buffer=stream)), patch.object(redirect.subprocess, "run") as run:
            run.return_value.returncode = 7
            self.assertEqual(redirect.run("nft", ["-f", "-"]), 7)
            run.assert_called_once_with(["/usr/local/libexec/deepsonar-egress/nft", "-f", "-"],
                                        input=b"add table inet opensandbox\n", check=False)

    def test_fixed_paths_and_dual_stack_passthrough(self):
        args = "-t nat -A OUTPUT -p udp --dport 53 -j REDIRECT --to-port 5353".split()
        with patch.dict(support.os.environ, DEEPSONAR_EGRESS_REAL_IP6TABLES="/tmp/untrusted",
                        DEEPSONAR_EGRESS_PROC_NET="/tmp/not-proc", DEEPSONAR_EGRESS_REAL_NFT="/tmp/other"), \
                patch.object(redirect.os, "execv") as execute:
            with patch.object(redirect, "ipv4_only", return_value=True):
                self.assertEqual(redirect.run("ip6tables", args), 0)
                execute.assert_not_called()
                redirect.run("ip6tables", ["--version"])
                redirect.run("ip6tables", ["-t", "filter", "-L"])
                self.assertEqual(execute.call_count, 2)
            with patch.object(redirect, "ipv4_only", return_value=False):
                for tool, argv in (("ip6tables", args), ("nft", ["-f", "-"])):
                    redirect.run(tool, argv)
                    binary = "/usr/local/libexec/deepsonar-egress/" + tool
                    execute.assert_called_with(binary, [binary, *argv])


class TarTrimShimTests(unittest.TestCase):
    @staticmethod
    def _build_tar(dirs, files):
        buf = BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as tf:
            for name in dirs:
                info = tarfile.TarInfo(name)
                info.type = tarfile.DIRTYPE
                tf.addfile(info)
            for name, content in files:
                info = tarfile.TarInfo(name)
                info.size = len(content)
                tf.addfile(info, BytesIO(content))
        return buf.getvalue()

    @staticmethod
    def _read_tar(raw):
        entries = []
        with tarfile.open(fileobj=BytesIO(raw), mode="r:") as tf:
            for member in tf.getmembers():
                data = tf.extractfile(member).read() if member.isfile() else None
                entries.append((member.name, member.type, data))
        return entries

    @staticmethod
    def _fake_docker_modules(mixin_cls):
        docker_mod = types.ModuleType("docker")
        api_mod = types.ModuleType("docker.api")
        container_mod = types.ModuleType("docker.api.container")
        container_mod.ContainerApiMixin = mixin_cls
        api_mod.container = container_mod
        docker_mod.api = api_mod
        return {
            "docker": docker_mod,
            "docker.api": api_mod,
            "docker.api.container": container_mod,
        }

    def test_layout_sizes_and_content_fidelity(self):
        # Single directory tar -> 512 header + 1024 EOF = 1536 B
        dir_tar = self._build_tar(["opt/opensandbox"], [])
        self.assertEqual(len(dir_tar), 10240)
        trimmed_dir = support.trim_tar_padding(dir_tar)
        self.assertEqual(len(trimmed_dir), 1536)
        self.assertEqual(support.trim_tar_padding(trimmed_dir), trimmed_dir)
        self.assertEqual(self._read_tar(trimmed_dir), self._read_tar(dir_tar))

        # Two dirs + file sizes matching Barry04's review bounds
        for size, expected_len in ((1536, 4096), (1537, 4608), (1700, 4608)):
            payload = (b"k" * (size - 16)) + (b"\x00" * 16)
            raw = self._build_tar(["opt", "opt/opensandbox"], [("opt/opensandbox/signing.key", payload)])
            self.assertEqual(len(raw), 10240)
            trimmed = support.trim_tar_padding(raw)
            self.assertEqual(len(trimmed), expected_len)
            self.assertEqual(self._read_tar(trimmed), self._read_tar(raw))

        # Single file 1700 B tar -> 512 header + 2048 aligned data + 1024 EOF = 3584 B
        single_payload = bytes(range(256)) * 6 + b"\x00" * 164
        self.assertEqual(len(single_payload), 1700)
        single_tar = self._build_tar([], [("signing.key", single_payload)])
        trimmed_single = support.trim_tar_padding(single_tar)
        self.assertEqual(len(trimmed_single), 3584)
        self.assertEqual(self._read_tar(trimmed_single), self._read_tar(single_tar))

    def test_trailing_zero_bytes_inside_file_preserved(self):
        # Entire file content is zero bytes; trimming must not drop any content byte.
        for size, expected_len in ((1700, 4608), (512, 3072)):
            payload = b"\x00" * size
            raw = self._build_tar(["opt", "opt/opensandbox"], [("opt/opensandbox/zero.bin", payload)])
            trimmed = support.trim_tar_padding(raw)
            self.assertEqual(len(trimmed), expected_len)
            entries = self._read_tar(trimmed)
            self.assertEqual(entries[-1][2], payload)

    def test_input_types_and_cursor_safety(self):
        raw = self._build_tar(["opt/opensandbox"], [])

        ba_result = support.trim_tar_padding(bytearray(raw))
        self.assertIsInstance(ba_result, bytes)
        self.assertEqual(len(ba_result), 1536)

        mv_result = support.trim_tar_padding(memoryview(raw))
        self.assertIsInstance(mv_result, bytes)
        self.assertEqual(len(mv_result), 1536)

        # Non-byte memoryview passes through unchanged.
        int_mv = memoryview(array := bytearray(16)).cast("I")
        self.assertIs(support.trim_tar_padding(int_mv), int_mv)
        self.assertEqual(len(array), 16)

        # BytesIO at offset 0 returns a new BytesIO positioned at 0.
        bio = BytesIO(raw)
        bio_result = support.trim_tar_padding(bio)
        self.assertIsInstance(bio_result, BytesIO)
        self.assertIsNot(bio_result, bio)
        self.assertEqual(bio_result.tell(), 0)
        self.assertEqual(len(bio_result.getvalue()), 1536)
        self.assertEqual(bio.tell(), 0)

        # BytesIO with non-zero cursor is untouched and returned as-is.
        bio_mid = BytesIO(raw)
        bio_mid.seek(512)
        self.assertIs(support.trim_tar_padding(bio_mid), bio_mid)
        self.assertEqual(bio_mid.tell(), 512)

        # Arbitrary stream object must not be consumed.
        class UnreadStream:
            def __init__(self):
                self.read_called = False

            def read(self, *_args):
                self.read_called = True
                return b""

        stream = UnreadStream()
        self.assertIs(support.trim_tar_padding(stream), stream)
        self.assertFalse(stream.read_called)

    def test_fail_safe_invalid_or_untrimmable_inputs(self):
        empty_tar = b"\x00" * 10240
        self.assertIs(support.trim_tar_padding(empty_tar), empty_tar)

        short_zero = b"\x00" * 512
        self.assertIs(support.trim_tar_padding(short_zero), short_zero)

        garbage = b"not a tar archive" * 100
        self.assertIs(support.trim_tar_padding(garbage), garbage)

        valid = self._build_tar(["opt/opensandbox"], [])
        unaligned = valid + b"\x00"
        self.assertIs(support.trim_tar_padding(unaligned), unaligned)

        gzipped = gzip.compress(valid)
        self.assertIs(support.trim_tar_padding(gzipped), gzipped)

        nonzero_tail = valid[:-1] + b"\x01"
        self.assertIs(support.trim_tar_padding(nonzero_tail), nonzero_tail)

        # Only 1 EOF block (512 B) after member -> must not trim or fail.
        one_eof = valid[:1024]
        self.assertIs(support.trim_tar_padding(one_eof), one_eof)

    def test_shim_idempotent_kwargs_and_error_propagation(self):
        calls = []

        class FakeContainerApiMixin:
            def put_archive(self, container, path, data):
                calls.append((container, path, data))
                return True

        modules = self._fake_docker_modules(FakeContainerApiMixin)
        with patch.dict(sys.modules, modules):
            self.assertTrue(support.install_put_archive_shim())
            wrapped = FakeContainerApiMixin.put_archive
            self.assertFalse(support.install_put_archive_shim())
            self.assertIs(FakeContainerApiMixin.put_archive, wrapped)

            raw = self._build_tar(["opt/opensandbox"], [])
            instance = FakeContainerApiMixin()
            self.assertTrue(instance.put_archive("cid", "/", raw))
            self.assertTrue(instance.put_archive("cid", "/", data=raw))
            self.assertEqual(len(calls), 2)
            self.assertEqual(len(calls[0][2]), 1536)
            self.assertEqual(len(calls[1][2]), 1536)

        # 500 error must propagate verbatim with a single call (no swallow / no retry).
        error_calls = []

        class FailingMixin:
            def put_archive(self, container, path, data):
                error_calls.append(len(data))
                raise RuntimeError("500 Server Error: passing bulk input to subprocess: write |1: broken pipe")

        with patch.dict(sys.modules, self._fake_docker_modules(FailingMixin)):
            self.assertTrue(support.install_put_archive_shim())
            raw = self._build_tar(["opt/opensandbox"], [])
            with self.assertRaisesRegex(RuntimeError, "500 Server Error.*broken pipe"):
                FailingMixin().put_archive("cid", "/", raw)
            self.assertEqual(error_calls, [1536])

    def test_launch_server_error_not_masked_as_ipv6_probe_failure(self):
        script = str(Path(support.__file__).resolve())
        with tempfile.TemporaryDirectory() as tmp:
            net = Path(tmp)
            for name in ("all", "default", "lo"):
                p = net / "ipv6/conf" / name / "disable_ipv6"
                p.parent.mkdir(parents=True)
                p.write_bytes(b"1\n")
            code = (
                "import pathlib, runpy, sys\n"
                f"script = {script!r}\n"
                "real_run_path = runpy.run_path\n"
                "real_stat = pathlib.Path.stat\n"
                "real_read_bytes = pathlib.Path.read_bytes\n"
                f"net = pathlib.Path({str(net)!r})\n"
                "def fake_stat(self, *args, **kwargs):\n"
                "    if str(self).startswith('/proc/sys/net/'):\n"
                "        return real_stat(net / str(self).removeprefix('/proc/sys/net/'), *args, **kwargs)\n"
                "    return real_stat(self, *args, **kwargs)\n"
                "def fake_read_bytes(self):\n"
                "    if str(self).startswith('/proc/sys/net/'):\n"
                "        return real_read_bytes(net / str(self).removeprefix('/proc/sys/net/'))\n"
                "    return real_read_bytes(self)\n"
                "def fake_run_path(path, *args, **kwargs):\n"
                "    if path == '/app/.venv/bin/opensandbox-server':\n"
                "        raise RuntimeError('server boom')\n"
                "    return real_run_path(path, *args, **kwargs)\n"
                "pathlib.Path.stat = fake_stat\n"
                "pathlib.Path.read_bytes = fake_read_bytes\n"
                "runpy.run_path = fake_run_path\n"
                "real_run_path(script, run_name='__main__')\n"
            )
            proc = subprocess.run([sys.executable, "-B", "-c", code], capture_output=True, text=True)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("server boom", proc.stderr)
            self.assertNotIn("OPENSANDBOX_IPV6_PROBE_FAILED", proc.stderr + proc.stdout)

    def test_pipe_4096_boundary_regression(self):
        if not hasattr(os, "pipe"):
            self.skipTest("pipe unavailable on this platform")

        def write_to_4096_pipe(payload):
            # Simulate a copier reader that reads up to EOF blocks and closes early
            # while the writer attempts to flush the full payload into a 4096 B pipe.
            r_fd, w_fd = os.pipe()
            try:
                os.set_blocking(w_fd, False)
                try:
                    import fcntl
                    f_setpipe_sz = getattr(fcntl, "F_SETPIPE_SZ", None)
                    if f_setpipe_sz is not None:
                        fcntl.fcntl(w_fd, f_setpipe_sz, 4096)
                except (ImportError, OSError):
                    pass
                reader_target = 1536
                if len(payload) <= 4096:
                    written = os.write(w_fd, payload)
                    self.assertEqual(written, len(payload))
                    received = os.read(r_fd, len(payload))
                    self.assertEqual(received, payload)
                    return True
                # Consume EOF prefix first, then close read end like buildah copier.
                os.write(w_fd, payload[:4096])
                os.read(r_fd, reader_target)
                os.close(r_fd)
                r_fd = -1
                try:
                    os.write(w_fd, payload[4096:])
                except BrokenPipeError:
                    return False
                return True
            finally:
                if r_fd != -1:
                    os.close(r_fd)
                os.close(w_fd)

        raw = self._build_tar(["opt/opensandbox"], [])
        trimmed = support.trim_tar_padding(raw)
        self.assertEqual(len(raw), 10240)
        self.assertEqual(len(trimmed), 1536)
        self.assertFalse(write_to_4096_pipe(raw))
        self.assertTrue(write_to_4096_pipe(trimmed))

        # Two dirs + 1536 B file trims to exactly 4096 B and completes in one pipe write.
        two_dir_1536 = self._build_tar(
            ["opt", "opt/opensandbox"],
            [("opt/opensandbox/signing.key", b"a" * 1536)],
        )
        trimmed_4096 = support.trim_tar_padding(two_dir_1536)
        self.assertEqual(len(trimmed_4096), 4096)
        self.assertTrue(write_to_4096_pipe(trimmed_4096))


class KillExitedShimTests(unittest.TestCase):
    class FakeAPIError(Exception):
        def __init__(self, message, status_code=None):
            super().__init__(message)
            self.status_code = status_code

    @classmethod
    def _fake_docker_modules(cls, mixin_cls):
        docker_mod = types.ModuleType("docker")
        api_mod = types.ModuleType("docker.api")
        container_mod = types.ModuleType("docker.api.container")
        errors_mod = types.ModuleType("docker.errors")
        container_mod.ContainerApiMixin = mixin_cls
        errors_mod.APIError = cls.FakeAPIError
        api_mod.container = container_mod
        docker_mod.api = api_mod
        docker_mod.errors = errors_mod
        return {
            "docker": docker_mod,
            "docker.api": api_mod,
            "docker.api.container": container_mod,
            "docker.errors": errors_mod,
        }

    def test_shim_idempotent_and_missing_import_safe(self):
        class FakeMixin:
            def kill(self, container, signal=None):
                return ("killed", container, signal)

        with patch.dict(sys.modules, self._fake_docker_modules(FakeMixin)):
            self.assertTrue(support.install_kill_exited_shim())
            wrapped = FakeMixin.kill
            self.assertFalse(support.install_kill_exited_shim())
            self.assertIs(FakeMixin.kill, wrapped)
            self.assertEqual(FakeMixin().kill("cid", signal="SIGKILL"), ("killed", "cid", "SIGKILL"))

        class NoKillMixin:
            pass

        with patch.dict(sys.modules, self._fake_docker_modules(NoKillMixin)):
            self.assertFalse(support.install_kill_exited_shim())

        with patch.dict(sys.modules, {"docker": None, "docker.api": None, "docker.api.container": None, "docker.errors": None}):
            self.assertFalse(support.install_kill_exited_shim())

    def test_explicit_stopped_states_return_none_and_delete_flow_continues(self):
        for state in ("exited", "stopped", "created"):
            msg = (
                '409 Client Error for http+docker://localhost/v1.41/containers/abc/kill: '
                f'Conflict ("can only kill running containers. abc is in state {state}: container state improper")'
            )
            removed = []

            class FakeMixin:
                def kill(self, _container):
                    raise KillExitedShimTests.FakeAPIError(msg, status_code=409)

                def remove_container(self, container, force=False):
                    removed.append((container, force))

            with patch.dict(sys.modules, self._fake_docker_modules(FakeMixin)):
                self.assertTrue(support.install_kill_exited_shim())
                client = FakeMixin()
                self.assertIsNone(client.kill("abc"))
                client.remove_container("abc", force=True)
                self.assertEqual(removed, [("abc", True)])

    def test_case_insensitive_explicit_state_without_suffix_returns_none(self):
        class FakeMixin:
            def kill(self, _container):
                raise KillExitedShimTests.FakeAPIError(
                    "CAN ONLY KILL RUNNING CONTAINERS. abc IS IN STATE EXITED",
                    status_code=409,
                )

        with patch.dict(sys.modules, self._fake_docker_modules(FakeMixin)):
            self.assertTrue(support.install_kill_exited_shim())
            self.assertIsNone(FakeMixin().kill("abc"))

    def test_generic_suffix_paused_unknown_409_500_and_non_api_error_reraise(self):
        cases = [
            # Generic suffix only (Barry04 review counterexample)
            (self.FakeAPIError("can only kill running containers: container state improper", status_code=409), "container state improper"),
            (self.FakeAPIError("container state improper", status_code=409), "container state improper"),
            # Explicitly disallowed or unknown states
            (self.FakeAPIError("can only kill running containers. abc is in state paused: container state improper", status_code=409), "paused"),
            (self.FakeAPIError("can only kill running containers. abc is in state restarting: container state improper", status_code=409), "restarting"),
            (self.FakeAPIError("can only kill running containers. abc is in state exited_extra: container state improper", status_code=409), "exited_extra"),
            # Missing required prefix
            (self.FakeAPIError("abc is in state exited: container state improper", status_code=409), "is in state exited"),
            # Unrelated 409 / 500
            (self.FakeAPIError("conflict: volume still attached", status_code=409), "volume still attached"),
            (self.FakeAPIError("can only kill running containers. abc is in state exited: container state improper", status_code=500), "is in state exited"),
            # Non-APIError even if attributes resemble 409 conflict
            (type("OtherError", (RuntimeError,), {"status_code": 409})(
                "can only kill running containers. abc is in state exited: container state improper"
            ), "is in state exited"),
        ]

        for exc, pattern in cases:
            with self.subTest(exc=repr(exc)):
                removed = []

                class FakeMixin:
                    def kill(self, _container):
                        raise exc

                    def remove_container(self, container, force=False):
                        removed.append((container, force))

                with patch.dict(sys.modules, self._fake_docker_modules(FakeMixin)):
                    self.assertTrue(support.install_kill_exited_shim())
                    client = FakeMixin()
                    with self.assertRaisesRegex(type(exc), pattern):
                        client.kill("abc")
                        client.remove_container("abc", force=True)
                    self.assertEqual(removed, [])


if __name__ == "__main__":
    unittest.main()
