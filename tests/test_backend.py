"""Run: python -m pytest tests"""

import importlib

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SIDENOTE_INSTRUCTOR_KEY", "test-key")
    from backend import app as app_module
    from backend import database

    importlib.reload(app_module)
    monkeypatch.setattr(database, "DATA_DIR", tmp_path)
    monkeypatch.setattr(database, "DB_PATH", tmp_path / "test.db")
    with TestClient(app_module.app) as c:
        yield c


KEY = {"X-Instructor-Key": "test-key"}


def new_session(client):
    return client.post("/api/sessions", json={"student_name": "Ada"}).json()["id"]


def report(events=()):
    return {
        "integrity_score": 100,
        "suspicious_count": 0,
        "warning_count": 0,
        "duration_seconds": 60,
        "events": list(events),
        "calibration": {"avg_error_px": 90, "passed": True, "points": 9},
    }


def test_student_records_need_the_instructor_key(client):
    sid = new_session(client)
    for path in ("/api/sessions", f"/api/sessions/{sid}"):
        assert client.get(path).status_code == 401
        assert client.get(path, headers={"X-Instructor-Key": "wrong"}).status_code == 401
        assert client.get(path, headers=KEY).status_code == 200
    assert client.delete(f"/api/sessions/{sid}").status_code == 401


def test_server_recomputes_the_score(client):
    sid = new_session(client)
    phone = {"status": "suspicious", "flags": [{"id": "phone_risk", "severity": "suspicious"}]}
    events = [phone, {"status": "suspicious", "flags": []}, {"status": "warning"}]
    saved = client.post(f"/api/sessions/{sid}/submit", json=report(events)).json()
    assert saved["integrity_score"] == 100 - 12 - 8 - 2
    assert (saved["suspicious_count"], saved["warning_count"]) == (2, 1)


def test_malformed_flags_do_not_crash_scoring(client):
    sid = new_session(client)
    bad = [{"status": "suspicious", "flags": "x"}, {"status": "suspicious", "flags": [1, None]}]
    assert client.post(f"/api/sessions/{sid}/submit", json=report(bad)).json()["integrity_score"] == 84


def test_a_submitted_exam_cannot_change(client):
    sid = new_session(client)
    assert client.post(f"/api/sessions/{sid}/submit", json=report()).status_code == 200
    assert client.post(f"/api/sessions/{sid}/submit", json=report()).status_code == 409
    assert client.post(f"/api/sessions/{sid}/events", json={"status": "warning"}).status_code == 409
    assert client.post(f"/api/sessions/{sid}/identity", json={"student_name": "Bob"}).status_code == 409


def test_delete_removes_the_session(client):
    sid = new_session(client)
    client.post(f"/api/sessions/{sid}/events", json={"status": "warning", "messages": ["x"]})
    assert client.delete(f"/api/sessions/{sid}", headers=KEY).status_code == 200
    assert client.get(f"/api/sessions/{sid}", headers=KEY).status_code == 404


def test_unknown_session_is_404(client):
    assert client.post("/api/sessions/nope/submit", json=report()).status_code == 404
