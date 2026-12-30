"""Check the running kernel, never the Compose client (#1691)."""
import errno
import functools
import io
import os
from pathlib import Path
import re
import runpy
import socket
import sys
import tarfile
import tempfile

NET = Path("/proc/sys/net")
CONFIG = Path("/etc/opensandbox/config.toml")
SERVER = "/app/.venv/bin/opensandbox-server"
_TAR_BLOCK = 512
_TAR_EOF = _TAR_BLOCK * 2
_PUT_ARCHIVE_SHIM_ATTR = "_deepsonar_tar_trim_shim"
_KILL_EXITED_SHIM_ATTR = "_deepsonar_kill_exited_shim"
_PODMAN_STOPPED_STATES_RE = re.compile(r"\bis in state (?:exited|stopped|created)\b")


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


def trim_tar_padding(data):
    """Drop excess all-zero tarfile record padding past the standard 2x512 EOF (#1833)."""
    is_bytesio = isinstance(data, io.BytesIO)
    try:
        if is_bytesio:
            if data.tell() != 0:
                return data
            raw = data.getvalue()
        elif isinstance(data, bytes):
            raw = data
        elif isinstance(data, bytearray):
            raw = bytes(data)
        elif isinstance(data, memoryview):
            if data.ndim != 1 or data.itemsize != 1:
                return data
            raw = data.tobytes()
        else:
            return data

        if len(raw) < _TAR_EOF or len(raw) % _TAR_BLOCK != 0:
            return data

        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as tf:
            members = tf.getmembers()
            if not members:
                return data
            last = members[-1]
            if last.issparse() or last.offset_data < _TAR_BLOCK or last.size < 0:
                return data
            end = last.offset_data + ((last.size + _TAR_BLOCK - 1) // _TAR_BLOCK) * _TAR_BLOCK
            if end <= 0 or end % _TAR_BLOCK != 0:
                return data

        target = end + _TAR_EOF
        if len(raw) <= target or raw[end:].strip(b"\x00"):
            return data
        trimmed = raw[:target]
        return io.BytesIO(trimmed) if is_bytesio else trimmed
    except (tarfile.TarError, EOFError, OSError, ValueError, TypeError, BufferError):
        return data


def install_put_archive_shim():
    """Wrap docker-py put_archive once in-process without swallowing errors (#1833)."""
    try:
        from docker.api.container import ContainerApiMixin
    except ImportError:
        return False
    original = getattr(ContainerApiMixin, "put_archive", None)
    if original is None or getattr(original, _PUT_ARCHIVE_SHIM_ATTR, False):
        return False

    @functools.wraps(original)
    def put_archive(self, *args, **kwargs):
        if len(args) >= 3:
            args = (*args[:2], trim_tar_padding(args[2]), *args[3:])
        elif "data" in kwargs:
            kwargs = {**kwargs, "data": trim_tar_padding(kwargs["data"])}
        return original(self, *args, **kwargs)

    setattr(put_archive, _PUT_ARCHIVE_SHIM_ATTR, True)
    ContainerApiMixin.put_archive = put_archive
    return True


def _is_podman_stopped_kill_conflict(exc):
    """Match only Podman 409 kill conflicts with an explicit stopped state (#1994)."""
    message = str(exc).lower()
    return (
        getattr(exc, "status_code", None) == 409
        and "can only kill running containers" in message
        and bool(_PODMAN_STOPPED_STATES_RE.search(message))
    )


def install_kill_exited_shim():
    """Wrap docker-py kill once in-process so Podman 409 for stopped containers returns None (#1994)."""
    try:
        from docker.api.container import ContainerApiMixin
        from docker.errors import APIError
    except ImportError:
        return False
    original = getattr(ContainerApiMixin, "kill", None)
    if original is None or getattr(original, _KILL_EXITED_SHIM_ATTR, False):
        return False

    @functools.wraps(original)
    def kill(self, *args, **kwargs):
        try:
            return original(self, *args, **kwargs)
        except APIError as exc:
            if _is_podman_stopped_kill_conflict(exc):
                return None
            raise

    setattr(kill, _KILL_EXITED_SHIM_ATTR, True)
    ContainerApiMixin.kill = kill
    return True


def prepare_server_config():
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
    return config


def launch_server(config):
    # Run in-process instead of os.execv so the docker-py shims stay active.
    install_put_archive_shim()
    install_kill_exited_shim()
    sys.argv = [SERVER, "--config", str(config)]
    runpy.run_path(SERVER, run_name="__main__")


if __name__ == "__main__":
    try:
        server_config = prepare_server_config()
    except Exception as error:
        sys.exit("OPENSANDBOX_IPV6_PROBE_FAILED: check procfs, Docker socket and egress config "
                 f"({type(error).__name__}); keeping IPv6 protection")
    launch_server(server_config)
