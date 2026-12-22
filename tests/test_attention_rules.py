"""Run: python -m pytest tests"""

import pytest

from attention_rules import AttentionRules, Signals

REST = dict(face_visible=True, pitch=0.05, yaw=0.0, wrist_heights=[])
DOWN = dict(REST, pitch=0.17)
LAP = dict(DOWN, wrist_heights=[0.9])
SIDE = dict(REST, yaw=-0.2)
GONE = dict(face_visible=False)


def play(*parts, fps=30, rules=None):
    """Play (seconds, signals) parts after the settling time. Returns every status seen, and the last result."""
    rules = rules or AttentionRules()
    now, seen, result = 0.0, set(), None
    for i, (seconds, signals) in enumerate([(5, REST), *parts]):
        for _ in range(round(seconds * fps)):
            now += 1 / fps
            result = rules.update(Signals(**signals), now)
            if i:
                seen.add(result.status)
    return seen, result


@pytest.mark.parametrize("fps", [5, 15, 30, 60])
def test_limits_are_in_seconds_at_any_frame_rate(fps):
    assert play((4, LAP), (3, REST), fps=fps)[0] == {"ok"}
    assert play((7, DOWN), (3, REST), fps=fps)[0] == {"ok", "warning"}
    assert "suspicious" in play((12, DOWN), fps=fps)[0]


def test_hands_low_alone_is_only_a_note():
    seen, result = play((30, dict(REST, wrist_heights=[0.9, 0.9])))
    assert seen == {"ok"} and result.notes


def test_hands_low_with_head_down_is_listed_first():
    assert play((12, LAP))[1].messages[0] == "Head down with hands low"


def test_turning_either_way_counts():
    for yaw in (-0.2, 0.2):
        assert "suspicious" in play((10, dict(REST, yaw=yaw)))[0]


def test_missing_face_needs_time():
    assert play((1, GONE), (3, REST))[0] == {"ok"}
    assert "suspicious" in play((10, GONE))[0]


def test_a_low_camera_is_not_a_flag():
    tilted = dict(REST, pitch=0.3, yaw=0.15)
    rules, now, seen = AttentionRules(), 0.0, set()
    for _ in range(900):
        now += 1 / 30
        seen.add(rules.update(Signals(**tilted), now).status)
    assert seen == {"settling", "ok"}


def test_settling_waits_for_a_face_and_a_freeze_does_not_count():
    rules = AttentionRules()
    for i in range(300):
        assert rules.update(Signals(**GONE), i / 30).status == "settling"
    rules = AttentionRules()
    play((1, REST), rules=rules)
    rules.update(Signals(**DOWN), 7)
    assert rules.update(Signals(**DOWN), 60).status == "ok"  # laptop slept between two frames
