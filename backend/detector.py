"""Server-side copy of the incident score in website/js/cheating-detector.js.

The browser sends its own score too. It is ignored, so a tampered page cannot
send a made-up number. It could still leave incidents out: the server only
knows what the browser reports.
"""

from __future__ import annotations

from typing import Any

PENALTY = {"warning": 2, "suspicious": 8, "phone_risk": 12}


def _is_phone_risk(event: dict[str, Any]) -> bool:
    flags = event.get("flags")
    if not isinstance(flags, list):
        return False
    return any(
        isinstance(f, dict) and f.get("id") == "phone_risk" and f.get("severity") == "suspicious"
        for f in flags
    )


def compute_integrity_score(events: list[dict[str, Any]]) -> dict[str, int]:
    score = 100
    suspicious = 0
    warnings = 0
    for event in events:
        if event.get("status") == "suspicious":
            suspicious += 1
            score -= PENALTY["phone_risk"] if _is_phone_risk(event) else PENALTY["suspicious"]
        elif event.get("status") == "warning":
            warnings += 1
            score -= PENALTY["warning"]
    return {
        "integrity_score": max(0, score),
        "suspicious_count": suspicious,
        "warning_count": warnings,
    }


def normalize_report(report: dict[str, Any]) -> dict[str, Any]:
    events = report.get("events") or []
    return {
        **compute_integrity_score(events),
        "events": events,
        "calibration": report.get("calibration"),
        "duration_seconds": report.get("duration_seconds"),
        "viewport": report.get("viewport"),
    }
