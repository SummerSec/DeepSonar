"""HTTP error classification helpers for the DeepSonar traffic audit shipper (#2018)."""

from __future__ import annotations

import json
import re

_SAFE_ERROR_CODE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_HTTP_STATUS_ERR_RE = re.compile(r"^http_(\d{3})(?::|$)")


def _http_status_from_error(err: str | None) -> int | None:
    if not err:
        return None
    m = _HTTP_STATUS_ERR_RE.match(err)
    return int(m.group(1)) if m else None


def _extract_safe_http_error(status: int, raw_body: bytes) -> str:
    base = f"http_{status}"
    if not raw_body:
        return base
    try:
        parsed = json.loads(raw_body.decode("utf-8", errors="ignore"))
    except Exception:
        return base
    if isinstance(parsed, dict):
        code = parsed.get("error_code")
        if isinstance(code, str):
            trimmed = code.strip()
            if _SAFE_ERROR_CODE_RE.match(trimmed):
                return f"{base}:{trimmed}"
    return base


def _is_payload_reset_error(err: str | None) -> bool:
    if not err:
        return False
    status = _http_status_from_error(err)
    if status in (413, 502):
        return True
    low = err.lower()
    return any(
        token in low
        for token in (
            "broken pipe",
            "brokenpipeerror",
            "connectionreseterror",
            "connection reset",
            "remotedisconnected",
            "epipe",
            "econnreset",
        )
    )


def _is_transient_shipper_error(err: str | None) -> bool:
    if not err:
        return False
    status = _http_status_from_error(err)
    if status is not None:
        return status in (429, 500, 502, 503, 504)
    return err not in ("missing_config", "invalid_ingest_url")


def _ingest_skipped(body: bytes, batch_size: int) -> int | None:
    """Only a bounded integer from a successful receipt can adjust the counters."""
    try:
        receipt = json.loads(body)
    except (ValueError, UnicodeError):
        return None
    if not isinstance(receipt, dict) or receipt.get("ok") is not True:
        return None
    skipped = receipt.get("skipped")
    return skipped if type(skipped) is int and 0 <= skipped <= batch_size else None
