"""Check the running kernel, never the Compose client (#1691)."""
import errno
import os
from pathlib import Path
import re
import socket
import sys
import tempfile

NET = Path("/proc/sys/net")
CONFIG = Path("/etc/opensandbox/config.toml")
SERVER = "/app/.venv/bin/opensandbox-server"


def ipv4_only():
    """Only an absent IPv6 tree AND a rejected AF_INET6 socket are positive evidence."""
    try:
        (NET / "ipv6").stat()
    except FileNotFoundError:
        # A missing/hidden procfs, partial mount or permissions error is not evidence.
        (NET / "ipv4/ip_forward").read_bytes()
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM):
            pass
        try:
            with socket.socket(socket.AF_INET6, socket.SOCK_DGRAM):
                pass
        except OSError as exc:
            if exc.errno == errno.EAFNOSUPPORT:
                return True
            raise
        raise RuntimeError("IPv6 socket works but IPv6 sysctls are missing")
    for name in ("all", "default", "lo"):
        if (NET / "ipv6/conf" / name / "disable_ipv6").read_bytes().strip() not in (b"0", b"1"):
            raise RuntimeError("invalid IPv6 sysctl")
    return False


def require_local_engine():
    # Verify the socket controls THIS server container. Refuse another daemon,
    # including a forwarded socket, when its kernel cannot be established.
    import docker

    identity = socket.gethostname()
    if os.environ.get("DOCKER_HOST") or not re.fullmatch("[0-9a-f]{12}", identity):
        raise RuntimeError("unverified Docker endpoint")
    client = docker.DockerClient(base_url="unix:///var/run/docker.sock", timeout=10)
    try:
        container = client.containers.get(identity)
        if not container.id.startswith(identity) or container.attrs["Config"]["Hostname"] != identity:
            raise RuntimeError("Docker container identity mismatch")
    finally:
        client.close()


def runtime_config(original):
    # Compare parsed values as well as the match count. No edit may change
    # the image, network policy or an unrelated section (including multiline strings).
    try:
        import tomllib
    except ImportError:
        import tomli as tomllib
    expected = tomllib.loads(original)
    if expected["runtime"]["type"] != "docker" or expected["egress"]["disable_ipv6"] is not True:
        raise ValueError("expected Docker and egress.disable_ipv6=true")
    expected["egress"]["disable_ipv6"] = False
    updated, count = re.subn(r"(?m)^([ \t]*disable_ipv6[ \t]*=[ \t]*)true(?=[ \t]*(?:#.*)?\r?$)",
                             r"\g<1>false", original)
    if count != 1 or tomllib.loads(updated) != expected:
        raise ValueError("ambiguous egress configuration")
    return updated


def start_server():
    config = CONFIG
    if ipv4_only():
        require_local_engine()
        updated = runtime_config(CONFIG.read_bytes().decode("utf-8"))
        # A private, per-start copy in the container. Never edit the managed
        # bind mount used for upgrade verification, backup and rollback.
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir="/dev/shm",
                                         suffix=".toml", delete=False) as runtime:
            runtime.write(updated)
            config = Path(runtime.name)
        print("OpenSandbox: IPv4-only kernel confirmed, omitting IPv6 sysctls", flush=True)
    os.execv(SERVER, [SERVER, "--config", str(config)])


if __name__ == "__main__":
    try:
        start_server()
    except Exception as error:
        sys.exit("OPENSANDBOX_IPV6_PROBE_FAILED: check procfs, Docker socket and egress config "
                 f"({type(error).__name__}); keeping IPv6 protection")
