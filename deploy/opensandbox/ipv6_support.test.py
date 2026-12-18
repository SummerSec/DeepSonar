"""Synthetic kernels, no Docker daemon or firewall changes."""
from contextlib import nullcontext
import errno
from io import BytesIO
from pathlib import Path
import socket
import sys
import tempfile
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
        with patch.object(support, "ipv4_only", return_value=False), patch.object(support.os, "execv") as execute:
            support.start_server()
            execute.assert_called_once_with(support.SERVER, [support.SERVER, "--config", str(support.CONFIG)])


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


if __name__ == "__main__":
    unittest.main()
