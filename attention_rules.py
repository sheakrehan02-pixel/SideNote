"""Rules for the desktop app. No camera code here, so they can be tested.

They follow website/js/cheating-detector.js: seconds instead of frames, head
turn measured against the person's own resting position, and hands alone are
only a note. The desktop app has no screen calibration, so it cannot tell
where on the screen the eyes point. It uses head direction only.

The head-turn limits are starting values. They have not been checked on
recorded sessions.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from statistics import median

PITCH_DOWN = 0.06
YAW_AWAY = 0.08
LAP_ZONE_Y = 0.55  # a wrist below this height counts as low

SETTLE_S = 4.0  # time to learn how the person normally sits
HELD_SHARE = 0.8  # share of the window the behavior must fill
MAX_GAP_S = 0.5  # one frame never stands for more than this

# reason: (seconds before a warning, seconds before "suspicious", message)
LIMITS = {
    "phone_risk": (5.5, 10.0, "Head down with hands low"),
    "looking_down": (5.5, 10.0, "Head down"),
    "looking_away": (3.0, 8.0, "Head turned to the side"),
    "face_not_visible": (3.0, 8.0, "Face not visible"),
}
KEEP_S = 11.0


@dataclass
class Signals:
    """What the camera saw in one frame."""

    face_visible: bool
    pitch: float | None = None  # larger = head further down
    yaw: float | None = None  # sideways turn, either sign
    wrist_heights: list[float] = field(default_factory=list)  # 0 = top, 1 = bottom


@dataclass
class Result:
    status: str  # "settling", "ok", "warning" or "suspicious"
    messages: list[str]
    notes: list[str]


class AttentionRules:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        """Forget everything and learn the resting position again."""
        self._samples: deque[tuple[float, frozenset[str]]] = deque()
        self._settling: list[tuple[float, float]] = []
        self._settled_s = 0.0
        self._last: float | None = None
        self._rest: tuple[float, float] | None = None

    def update(self, signals: Signals, now: float) -> Result:
        """now is in seconds and must never go backwards (time.monotonic())."""
        gap = 0.0 if self._last is None else min(now - self._last, MAX_GAP_S)
        self._last = now
        has_pose = signals.face_visible and signals.pitch is not None and signals.yaw is not None

        if self._rest is None:
            if has_pose:
                self._settling.append((signals.pitch, signals.yaw))
                self._settled_s += gap
                if self._settled_s >= SETTLE_S:
                    self._rest = (
                        median(p for p, _ in self._settling),
                        median(y for _, y in self._settling),
                    )
            return Result("settling", ["Look at the screen normally for a few seconds"], [])

        reasons = set()
        hands_low = any(y > LAP_ZONE_Y for y in signals.wrist_heights)
        if not signals.face_visible:
            reasons.add("face_not_visible")
        elif has_pose:
            if signals.pitch - self._rest[0] > PITCH_DOWN:
                reasons.add("looking_down")
                if hands_low:
                    reasons.add("phone_risk")
            if abs(signals.yaw - self._rest[1]) > YAW_AWAY:
                reasons.add("looking_away")

        self._samples.append((now, frozenset(reasons)))
        while self._samples[0][0] < now - KEEP_S:
            self._samples.popleft()

        found = {"suspicious": [], "warning": []}
        for reason, (warn_s, suspicious_s, message) in LIMITS.items():
            if reason not in reasons:
                continue
            if self._held(reason, suspicious_s, now):
                found["suspicious"].append(message)
            elif self._held(reason, warn_s, now):
                found["warning"].append(message)

        notes = ["Hands low (note only)"] if hands_low else []
        for status in ("suspicious", "warning"):
            if found[status]:
                return Result(status, found[status], notes)
        return Result("ok", [], notes)

    def _held(self, reason: str, window_s: float, now: float) -> bool:
        start = now - window_s
        filled = 0.0
        samples = list(self._samples)
        for (before, _), (t, reasons) in zip(samples, samples[1:]):
            if t > start and reason in reasons:
                filled += t - max(before, t - MAX_GAP_S, start)
        return filled >= window_s * HELD_SHARE
