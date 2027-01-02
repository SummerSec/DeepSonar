"""Bounded binary tailer and IP verification helpers for OpenSandbox egress-trace logs."""

from __future__ import annotations

import ipaddress
import os
import sys
import threading
from pathlib import Path
from typing import Any, Callable

_CHUNK_BYTES = 64 * 1024
_MAX_LINE_BYTES = 16 * 1024


def parse_egress_trace_line(line: str) -> dict[str, Any] | None:
    """Parse one plain-text line from OpenSandbox `egress-trace -no-color` into normalized metadata."""
    text = (line or "").strip()
    if not text:
        return None
    parts = text.split()
    if len(parts) < 3:
        return None
    kind = parts[1].upper()
    if kind == "FLOW":
        endpoint = parts[2]
        host = endpoint
        port: int | None = None
        if endpoint.startswith("[") and "]:" in endpoint:
            h, p = endpoint[1:].rsplit("]:", 1)
            host = h
            port = int(p) if p.isdigit() else None
        elif ":" in endpoint:
            h, p = endpoint.rsplit(":", 1)
            host = h
            port = int(p) if p.isdigit() else None
        state = parts[3] if len(parts) > 3 else ""
        detail = " ".join(parts[4:]) if len(parts) > 4 else ""
        return {
            "event": "flow",
            "target_host": host,
            "target_port": port,
            "state": state,
            "detail": detail,
            "protocol": "doh_dot" if port == 853 else "tcp",
        }
    if kind in ("LEASE+", "DENY"):
        detail = " ".join(parts[2:])
        return {
            "event": "lease" if kind == "LEASE+" else "deny",
            "detail": detail,
        }
    return None


def normalize_egress_trace_target_ip(
    host: str | None,
    *,
    upstream_proxy: str | None = None,
) -> tuple[str | None, bool]:
    """Return (observed_target_ip, via_upstream_proxy) for an egress-trace target."""
    proxy = upstream_proxy if upstream_proxy is not None else os.environ.get("OPENSANDBOX_EGRESS_UPSTREAM_PROXY")
    if proxy and proxy.strip():
        return None, True
    if not host:
        return None, False
    candidate = host.strip()
    if candidate.startswith("[") and candidate.endswith("]"):
        candidate = candidate[1:-1]
    try:
        ipaddress.ip_address(candidate)
    except ValueError:
        return None, False
    return candidate, False


class EgressTraceTailer:
    """Tail an OpenSandbox `egress-trace -no-color` log file with O(1) bounded memory."""

    def __init__(
        self,
        log_path: str | Path,
        on_line: Callable[[str], Any],
        *,
        on_error: Callable[[Exception], Any] | None = None,
        poll_interval_s: float = 0.2,
        chunk_bytes: int = _CHUNK_BYTES,
    ) -> None:
        self._path = Path(log_path)
        self._on_line = on_line
        self._on_error = on_error
        self._poll_interval_s = max(0.02, float(poll_interval_s))
        self._chunk_bytes = max(256, int(chunk_bytes))
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._run,
            name="deepsonar-egress-trace-tailer",
            daemon=True,
        )
        self._lock = threading.Lock()
        self._fh: Any = None
        self._inode: int | None = None
        self._offset = 0
        self._partial = b""
        self._discarding_oversized_line = False
        self._started = False
        self._closed = False
        self.error_count = 0

    def start(self) -> None:
        with self._lock:
            if self._started:
                return
            self._started = True
        self._thread.start()

    def close(self, timeout_s: float = 2.0) -> None:
        self._stop.set()
        with self._lock:
            started = self._started
        if started and self._thread is not threading.current_thread():
            self._thread.join(timeout=timeout_s)
        with self._lock:
            if not self._closed:
                self._drain_locked(flush_partial=True)
                self._close_fh_locked()
                self._closed = True

    def _close_fh_locked(self) -> None:
        fh = self._fh
        self._fh = None
        if fh is not None:
            try:
                fh.close()
            except OSError:
                pass

    def _report_error(self, exc: Exception) -> None:
        self.error_count += 1
        if self._on_error is not None:
            try:
                self._on_error(exc)
            except Exception:
                pass
        else:
            sys.stderr.write(f"[deepsonar-egress-trace-tailer] callback error: {exc}\n")

    def _emit_line(self, raw_line: bytes) -> None:
        line = raw_line.decode("utf-8", errors="replace")
        if not line.strip():
            return
        try:
            self._on_line(line)
        except Exception as exc:
            self._report_error(exc)

    def _read_handle_locked(self, fh: Any, *, flush_partial: bool) -> None:
        while True:
            chunk = fh.read(self._chunk_bytes)
            if not chunk:
                break
            self._offset = fh.tell()
            pos = 0
            if self._discarding_oversized_line:
                nl = chunk.find(b"\n")
                if nl < 0:
                    continue
                self._discarding_oversized_line = False
                pos = nl + 1
            data = self._partial + chunk[pos:]
            parts = data.split(b"\n")
            tail = parts.pop()
            for raw_line in parts:
                if len(raw_line) > _MAX_LINE_BYTES:
                    self._report_error(ValueError("egress-trace line exceeded max buffer"))
                else:
                    self._emit_line(raw_line)
            if len(tail) > _MAX_LINE_BYTES:
                self._partial = b""
                self._discarding_oversized_line = True
                self._report_error(ValueError("egress-trace line exceeded max buffer"))
            else:
                self._partial = tail
        if flush_partial:
            if self._discarding_oversized_line:
                self._discarding_oversized_line = False
                self._partial = b""
            elif self._partial:
                tail = self._partial
                self._partial = b""
                self._emit_line(tail)

    def _drain_locked(self, *, flush_partial: bool = False) -> None:
        try:
            st = self._path.stat()
        except OSError:
            if self._fh is not None:
                try:
                    self._read_handle_locked(self._fh, flush_partial=True)
                except OSError as exc:
                    self._report_error(exc)
                self._close_fh_locked()
                self._inode = None
                self._offset = 0
                self._discarding_oversized_line = False
            return

        new_inode = int(getattr(st, "st_ino", 0))
        new_size = int(st.st_size)

        if self._fh is not None and self._inode is not None and new_inode != self._inode:
            # Drain remaining lines from the rotated-away file descriptor before switching.
            try:
                self._read_handle_locked(self._fh, flush_partial=True)
            except OSError as exc:
                self._report_error(exc)
            self._close_fh_locked()
            self._inode = None
            self._offset = 0
            self._discarding_oversized_line = False

        if self._fh is None:
            try:
                fh = self._path.open("rb")
                self._fh = fh
                self._inode = int(os.fstat(fh.fileno()).st_ino)
                self._offset = 0
                self._partial = b""
                self._discarding_oversized_line = False
            except OSError:
                self._close_fh_locked()
                return
        elif new_size < self._offset:
            # Same inode was truncated in place.
            if self._partial or self._discarding_oversized_line:
                self._report_error(ValueError("egress-trace truncated with partial line buffered"))
            try:
                self._fh.seek(0)
                self._offset = 0
                self._partial = b""
                self._discarding_oversized_line = False
            except OSError as exc:
                self._report_error(exc)
                return

        try:
            self._read_handle_locked(self._fh, flush_partial=flush_partial)
        except OSError as exc:
            self._report_error(exc)

    def _run(self) -> None:
        while not self._stop.is_set():
            with self._lock:
                self._drain_locked(flush_partial=False)
            self._stop.wait(self._poll_interval_s)
        with self._lock:
            if not self._closed:
                self._drain_locked(flush_partial=True)
                self._close_fh_locked()
                self._closed = True
