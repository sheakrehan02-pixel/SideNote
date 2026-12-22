"""FastAPI application: REST API + static website.

Students need only the random id of their own session. Reading, listing and
deleting sessions needs the instructor key, because they hold students' names.
"""

from __future__ import annotations

import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from backend import database as db
from backend.detector import normalize_report
from backend.models import (
    CalibrationRequest,
    CreateSessionRequest,
    EventRequest,
    HealthResponse,
    IdentityRequest,
    SessionCreatedResponse,
    SessionSummary,
    SubmitReportRequest,
)

WEBSITE_DIR = Path(__file__).resolve().parent.parent / "website"


KEY_PATH = db.DATA_DIR / "instructor_key.txt"


def instructor_key() -> str:
    """SIDENOTE_INSTRUCTOR_KEY, or a random key made once and kept in data/."""
    from_env = os.environ.get("SIDENOTE_INSTRUCTOR_KEY", "").strip()
    if from_env:
        return from_env
    if KEY_PATH.is_file():
        saved = KEY_PATH.read_text(encoding="utf-8").strip()
        if saved:
            return saved
    key = secrets.token_urlsafe(18)
    KEY_PATH.parent.mkdir(parents=True, exist_ok=True)
    KEY_PATH.touch(mode=0o600)
    KEY_PATH.write_text(key + "\n", encoding="utf-8")
    return key


def require_instructor(x_instructor_key: str = Header(default="")) -> None:
    if not secrets.compare_digest(x_instructor_key.encode(), instructor_key().encode()):
        raise HTTPException(status_code=401, detail="Instructor key needed")


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    db.init_db()
    instructor_key()
    where = "SIDENOTE_INSTRUCTOR_KEY" if os.environ.get("SIDENOTE_INSTRUCTOR_KEY") else str(KEY_PATH)
    print(f"Instructor key for sessions.html: see {where}")
    yield


def create_app() -> FastAPI:
    app = FastAPI(
        title="Side Note API",
        description="Proctoring session storage for Side Note eye-tracking exams",
        version="1.1.0",
        lifespan=lifespan,
    )

    @app.exception_handler(KeyError)
    def not_found(_: Request, __: KeyError) -> JSONResponse:
        return JSONResponse({"detail": "Session not found"}, status_code=404)

    @app.exception_handler(db.SessionClosed)
    def already_submitted(_: Request, __: db.SessionClosed) -> JSONResponse:
        return JSONResponse({"detail": "This exam was already submitted"}, status_code=409)

    @app.get("/api/health", response_model=HealthResponse)
    def health() -> HealthResponse:
        return HealthResponse()

    @app.post("/api/sessions", response_model=SessionCreatedResponse)
    def create_session(body: CreateSessionRequest) -> SessionCreatedResponse:
        session = db.create_session(
            student_name=body.student_name,
            exam_id=body.exam_id,
            calibration=body.calibration.normalized() if body.calibration else None,
        )
        return SessionCreatedResponse(**{k: session[k] for k in ("id", "student_name", "exam_id", "status", "created_at")})

    @app.get("/api/sessions", response_model=list[SessionSummary], dependencies=[Depends(require_instructor)])
    def list_sessions(limit: int = 50) -> list[SessionSummary]:
        limit = max(1, min(limit, 200))
        return [SessionSummary(**row) for row in db.list_sessions(limit=limit)]

    @app.get("/api/sessions/{session_id}", dependencies=[Depends(require_instructor)])
    def get_session(session_id: str) -> JSONResponse:
        return JSONResponse(db.get_session(session_id))

    @app.delete("/api/sessions/{session_id}", dependencies=[Depends(require_instructor)])
    def delete_session(session_id: str) -> JSONResponse:
        db.delete_session(session_id)
        return JSONResponse({"ok": True})

    @app.post("/api/sessions/{session_id}/calibration")
    def record_calibration(session_id: str, body: CalibrationRequest) -> JSONResponse:
        payload = body.normalized()
        db.save_calibration(session_id, payload)
        return JSONResponse({"ok": True, "session_id": session_id, "calibration": payload})

    @app.post("/api/sessions/{session_id}/identity")
    def record_identity(session_id: str, body: IdentityRequest) -> JSONResponse:
        name = body.student_name.strip()
        db.update_student_name(session_id, name)
        return JSONResponse({"ok": True, "session_id": session_id, "student_name": name})

    @app.post("/api/sessions/{session_id}/events")
    def record_event(session_id: str, body: EventRequest) -> JSONResponse:
        if body.status == "ok":
            return JSONResponse({"ok": True, "skipped": True})
        return JSONResponse(db.add_event(session_id, body.status, body.messages))

    @app.post("/api/sessions/{session_id}/submit")
    def submit_session(session_id: str, body: SubmitReportRequest) -> JSONResponse:
        data = body.model_dump()
        data["calibration"] = body.calibration.normalized() if body.calibration else None
        return JSONResponse(db.submit_session(session_id, normalize_report(data)))

    if WEBSITE_DIR.is_dir():
        app.mount("/", StaticFiles(directory=str(WEBSITE_DIR), html=True), name="website")

    return app


app = create_app()
