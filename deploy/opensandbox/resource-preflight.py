"""Read only the managed OpenSandbox Engine's declared resource capabilities (#1002)."""
import http.client
import json
import os
import re
import shutil
import socket

SOCKET_PATH = "/var/run/docker.sock"
INFO_LIMIT = 256 * 1024
LIMITS = {"CpuCfsQuota": "CPU", "MemoryLimit": "memory", "PidsLimit": "PIDs"}


class ResourcePreflightError(Exception):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path):
        super().__init__("localhost", timeout=10)
        self.socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


def read_engine_info():
    connection = UnixHTTPConnection(SOCKET_PATH)
    try:
        connection.request("GET", "/info")
        response = connection.getresponse()
        if response.status != 200:
            raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNKNOWN", "Engine info is unavailable")
        body = response.read(INFO_LIMIT + 1)
        if len(body) > INFO_LIMIT:
            raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNKNOWN", "Engine info exceeds its read budget")
        return json.loads(body)
    finally:
        connection.close()


def validate_limits(info):
    if not isinstance(info, dict):
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNKNOWN", "Engine info must be an object")
    security = info.get("SecurityOptions")
    warnings = info.get("Warnings")
    security = [] if security is None else security
    warnings = [] if warnings is None else warnings
    if not isinstance(security, list) or not isinstance(warnings, list) or any(
        not isinstance(item, str) for item in security + warnings
    ):
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNKNOWN", "Engine capability shape is invalid")
    rootless = info.get("Rootless") is True or any(item in ("rootless", "name=rootless") for item in security)
    cgroup_version = str(info.get("CgroupVersion", "")).lower()
    if rootless and cgroup_version not in ("1", "v1", "2", "v2"):
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNKNOWN", "Rootless Engine cgroup version is unconfirmed")
    cgroups_v1 = cgroup_version in ("1", "v1")
    if (rootless and cgroups_v1) or any("resource limits are not supported" in item.lower() for item in warnings):
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNSUPPORTED", "Engine reports unenforceable resource limits")
    unsupported = [label for key, label in LIMITS.items() if info.get(key) is False]
    unknown = [label for key, label in LIMITS.items() if not isinstance(info.get(key), bool)]
    if unsupported:
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNSUPPORTED", "Unsupported limits: " + ", ".join(unsupported))
    if unknown:
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNKNOWN", "Unconfirmed limits: " + ", ".join(unknown))


def _require_positive_int(value, label):
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", f"Invalid {label}")
    return value


def validate_container_limits(inspect_payload, expected_limits=None):
    """Verify per-container HostConfig resource enforcement limits (#2105 / D-10).

    Note: validates Docker HostConfig declarations, not live kernel cgroup enforcement.
    """
    if not isinstance(inspect_payload, dict):
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "Container inspect payload must be an object")
    host_config = inspect_payload.get("HostConfig")
    if not isinstance(host_config, dict):
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "Container HostConfig is missing")
    memory = host_config.get("Memory")
    memory_swap = host_config.get("MemorySwap")
    pids_limit = host_config.get("PidsLimit")
    nano_cpus = host_config.get("NanoCpus")
    cpu_quota = host_config.get("CpuQuota")
    cpu_period = host_config.get("CpuPeriod")
    missing = []
    if not isinstance(memory, int) or isinstance(memory, bool) or memory <= 0:
        missing.append("memory")
    if (
        not isinstance(memory_swap, int)
        or isinstance(memory_swap, bool)
        or memory_swap <= 0
        or (isinstance(memory, int) and not isinstance(memory, bool) and memory > 0 and memory_swap > memory)
    ):
        missing.append("memory_swap")
    if not isinstance(pids_limit, int) or isinstance(pids_limit, bool) or pids_limit <= 0:
        missing.append("PIDs")
    has_nano_cpus = isinstance(nano_cpus, int) and not isinstance(nano_cpus, bool) and nano_cpus > 0
    has_cpu_quota = isinstance(cpu_quota, int) and not isinstance(cpu_quota, bool) and cpu_quota > 0
    has_cpu_period = isinstance(cpu_period, int) and not isinstance(cpu_period, bool) and cpu_period > 0
    if has_nano_cpus:
        effective_nano_cpus = nano_cpus
    elif has_cpu_quota and has_cpu_period:
        effective_nano_cpus = (cpu_quota / cpu_period) * 1_000_000_000
    else:
        effective_nano_cpus = None
        missing.append("CPU")
    if missing:
        raise ResourcePreflightError(
            "SANDBOX_RESOURCE_LIMITS_UNENFORCED",
            "Container lacks enforced limits: " + ", ".join(missing),
        )
    if expected_limits is not None:
        if not isinstance(expected_limits, dict):
            raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "expected_limits must be an object")
        if "memory" in expected_limits and expected_limits["memory"] is not None:
            max_memory = _require_positive_int(expected_limits["memory"], "expected memory ceiling")
            if memory > max_memory:
                raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "Container memory exceeds expected ceiling")
        if "pids_limit" in expected_limits and expected_limits["pids_limit"] is not None:
            max_pids = _require_positive_int(expected_limits["pids_limit"], "expected PIDs ceiling")
            if pids_limit > max_pids:
                raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "Container PIDs limit exceeds expected ceiling")
        if "nano_cpus" in expected_limits and expected_limits["nano_cpus"] is not None:
            max_nano_cpus = _require_positive_int(expected_limits["nano_cpus"], "expected CPU ceiling")
            if effective_nano_cpus is None or effective_nano_cpus > max_nano_cpus:
                raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "Container CPU limit exceeds expected ceiling")


def _read_expected_limits_from_env():
    mapping = (
        ("OPENSANDBOX_EXPECTED_MEMORY_BYTES", "memory"),
        ("OPENSANDBOX_EXPECTED_PIDS_LIMIT", "pids_limit"),
        ("OPENSANDBOX_EXPECTED_NANO_CPUS", "nano_cpus"),
    )
    limits = {}
    for env_name, key in mapping:
        raw = os.environ.get(env_name)
        if raw is not None and raw.strip() != "":
            try:
                value = int(raw.strip())
            except ValueError as err:
                raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", f"Invalid {env_name}") from err
            limits[key] = _require_positive_int(value, env_name)
    return limits or None


def check_container_limits(container_id, expected_limits=None):
    import docker

    if not isinstance(container_id, str) or not container_id.strip():
        raise ResourcePreflightError("SANDBOX_RESOURCE_LIMITS_UNENFORCED", "Container id is required")
    client = docker.DockerClient(base_url="unix://" + SOCKET_PATH, timeout=10)
    try:
        attrs = client.containers.get(container_id.strip()).attrs
        validate_container_limits(attrs, expected_limits=expected_limits)
    finally:
        client.close()


def check_server_entrypoint(image):
    """An override cannot silently lose an image-specific init or command."""
    import docker

    if not re.fullmatch(r"[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}", image) or ".." in image:
        raise ValueError("immutable reference required")
    client = docker.DockerClient(base_url="unix://" + SOCKET_PATH, timeout=10)
    try:
        config = client.images.get(image).attrs["Config"]
        if (config.get("Entrypoint") != ["opensandbox-server"] or
                config.get("Cmd") != ["--config", "/etc/opensandbox/config.toml"] or
                shutil.which("opensandbox-server") != "/app/.venv/bin/opensandbox-server"):
            raise ValueError("unexpected server startup contract")
    finally:
        client.close()


def main():
    try:
        validate_limits(read_engine_info())
    except ResourcePreflightError as error:
        print(error.code + ": " + str(error) + "; configure effective CPU/memory/PIDs controllers on the OpenSandbox Engine")
        return 1
    except Exception:
        # Never print Engine payloads, socket/driver details or credentials.
        print("SANDBOX_RESOURCE_LIMITS_UNKNOWN: cannot verify the managed OpenSandbox Engine")
        return 1
    image = os.environ.get("OPENSANDBOX_CHECK_IMAGE")
    if image:
        try:
            check_server_entrypoint(image)
        except Exception:
            print("OPENSANDBOX_SERVER_ENTRYPOINT_UNVERIFIED: use the pinned Server image or an immutable mirror with the same entrypoint and command")
            return 1
    container_id = os.environ.get("OPENSANDBOX_CHECK_CONTAINER")
    if container_id:
        try:
            expected_limits = _read_expected_limits_from_env()
            check_container_limits(container_id, expected_limits=expected_limits)
        except ResourcePreflightError as error:
            print(error.code + ": " + str(error))
            return 1
        except Exception:
            print("SANDBOX_RESOURCE_LIMITS_UNENFORCED: cannot inspect container resource limits")
            return 1
        print("SANDBOX_RESOURCE_PREFLIGHT_OK: Engine declares CPU/memory/PIDs support and container HostConfig limits verified; not per-container enforcement proof")
        return 0
    print("SANDBOX_RESOURCE_PREFLIGHT_OK: Engine declares CPU/memory/PIDs support; not per-container enforcement proof")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
