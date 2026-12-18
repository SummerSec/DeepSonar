#!/usr/bin/python3 -I
"""Only omit the pinned OpenSandbox IPv6 redirect commands on IPv4-only kernels."""
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path("/usr/local/libexec/deepsonar-egress")
sys.path.insert(0, str(ROOT))
from ipv6_support import ipv4_only

TABLE = rb"opensandbox_(?:dns|mitm)_redirect"
TARGET = re.compile(rb"^(?:(?:add|delete|flush) (?:table|chain|rule)|table) ip6 " + TABLE + rb"(?:\s|;|$)")


def dns_rule(args):
    return (args[:2] == ["-t", "nat"] and args[2:3] in (["-A"], ["-D"])
            and args[3:5] == ["OUTPUT", "-p"] and args[5:6] in (["tcp"], ["udp"])
            and args[6:8] == ["--dport", "53"] and "-j" in args[8:])


def filter_redirects(script):
    # The pinned binary emits one command per line. Never remove just a
    # block header, a trailing command or any part of the inet policy.
    if not re.search(rb"\bip6\s+" + TABLE + rb"\b", script):
        return script
    kept = []
    depth = 0
    skipping = False
    for raw in script.splitlines(keepends=True):
        line = raw.strip()
        if not depth:
            skipping = bool(TARGET.match(line))
        if not skipping:
            kept.append(raw)
        if line.startswith(b"#"):
            continue
        if any(token in line for token in (b'"', b"'", b"\\", b"#")):
            raise ValueError("unsupported redirect syntax")
        for char in line:
            if char == ord("{"):
                depth += 1
            elif char == ord("}"):
                depth -= 1
                if depth < 0:
                    raise ValueError("unexpected closing brace")
            elif skipping and not depth and char == ord(";"):
                raise ValueError("ambiguous redirect command")
    if depth:
        raise ValueError("incomplete redirect block")
    return b"".join(kept)


def run(tool, args):
    if tool not in ("ip6tables", "nft"):
        raise ValueError("unexpected entrypoint")
    binary = (ROOT / tool).as_posix()
    if tool == "ip6tables" and dns_rule(args) and ipv4_only():
        return 0
    if tool == "nft" and args == ["-f", "-"] and ipv4_only():
        script = filter_redirects(sys.stdin.buffer.read())
        if not script.strip():
            return 0
        return subprocess.run([binary, *args], input=script, check=False).returncode
    os.execv(binary, [binary, *args])


if __name__ == "__main__":
    try:
        sys.exit(run(Path(sys.argv[0]).name, sys.argv[1:]))
    except (OSError, ValueError, RuntimeError) as error:
        sys.exit(f"OPENSANDBOX_IPV6_PROBE_FAILED: check kernel and redirect rules ({type(error).__name__})")
