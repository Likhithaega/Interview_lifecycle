"""Hiring API. The React app calls these routes. A free OpenAI-compatible LLM does the reading and writing."""

import asyncio
import json
import logging
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, ConfigDict

from . import identity
from .config import ROOT, settings
from .documents import extract_resume
from .hiring import JUDGE_SYSTEM, build_report, prepare_interview, screen_application
from .interview_engine import apply_judge, route
from .llm import LlmError, complete_json
from .store import CandidateStore, JsonStore

log = logging.getLogger("hire")
logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

INTEGRITY_FLAG_AT = 3
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_CHUNK_BYTES = 10 * 1024 * 1024
MAX_RECORDING_BYTES = 300 * 1024 * 1024
MAX_SNAPSHOTS = 200

settings.data_dir.mkdir(parents=True, exist_ok=True)
_legacy = ROOT.parent / "HireApi" / "data" / "candidates.json"
_dest = settings.data_dir / "candidates.json"
if not _dest.exists() and _legacy.exists():
    shutil.copy2(_legacy, _dest)
    log.info("Copied existing candidates from %s", _legacy)

candidates = CandidateStore(_dest)
sessions = JsonStore(settings.data_dir / "sessions.json")
prepare_lock = asyncio.Lock()

app = FastAPI(title="AI Hiring Agent")
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.frontend_url],
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatBody(BaseModel):
    content: str = ""
    session_id: str | None = None


class CompleteBody(BaseModel):
    transcript: str = ""
    integrity: list | None = None
    model_config = ConfigDict(extra="ignore")


class TerminateBody(BaseModel):
    integrity: list | None = None
    chat: list | None = None
    model_config = ConfigDict(extra="ignore")


class SnapshotBody(BaseModel):
    image: str | None = None
    reason: str | None = None
    question: int | None = None


class OtpBody(BaseModel):
    code: str | None = None


class EnrollBody(BaseModel):
    selfie: str | None = None
    id_image: str | None = None
    selfie_descriptor: list[float] | None = None
    id_descriptor: list[float] | None = None
    liveness: bool | None = None
    liveness_detail: str | None = None
    id_type: str | None = None


class CheckBody(BaseModel):
    descriptor: list[float] | None = None


class ReviewBody(BaseModel):
    decision: str | None = None
    note: str | None = None


def parse_time(value) -> datetime | None:
    text = str(value or "").strip().replace("Z", "+00:00")
    if "." in text:
        head, tail = text.split(".", 1)
        digits = ""
        rest = ""
        for index, char in enumerate(tail):
            if char.isdigit():
                digits += char
            else:
                rest = tail[index:]
                break
        text = f"{head}.{digits[:6]}{rest}" if digits else head + rest
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def as_bool(value) -> bool:
    if isinstance(value, str):
        return value.strip().lower() in ("true", "yes", "1")
    return bool(value)


def media_dir(candidate_id: str) -> Path:
    return settings.data_dir / "media" / candidate_id


def identity_dir(candidate_id: str) -> Path:
    return media_dir(candidate_id) / "identity"


def text_of(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False)


def candidate_name(record: dict) -> str:
    analysis = record.get("analysis") if isinstance(record.get("analysis"), dict) else {}
    intake = record.get("intake") if isinstance(record.get("intake"), dict) else {}
    return str(analysis.get("candidate_name") or intake.get("candidate_name") or record.get("candidate_name") or "")


def question_count(analysis) -> int:
    if not isinstance(analysis, dict):
        return 0
    bank = analysis.get("question_bank")
    if isinstance(bank, list):
        return len(bank)
    if isinstance(bank, dict) and isinstance(bank.get("questions"), list):
        return len(bank["questions"])
    return 0


def interview_allowed(record: dict) -> bool:
    intake = record.get("intake") if isinstance(record.get("intake"), dict) else {}
    return intake.get("decision") in ("shortlist", "borderline") or record.get("recruiter_decision") == "invite_interview"


def interview_terminated(record: dict) -> bool:
    return record.get("stage") == "terminated"


def interview_done(record: dict) -> bool:
    return bool(text_of(record.get("transcript")).strip()) or interview_terminated(record)


def apply_integrity_rule(report: dict, events: int) -> None:
    if events < INTEGRITY_FLAG_AT:
        return
    report["status"] = "needs_review"
    inner = report.get("report")
    if isinstance(inner, dict):
        flags = list(inner.get("guardrail_flags") or [])
        flags.append(
            f"integrity_events: {events} (switching tabs/windows, leaving full screen, copy/paste, camera off, people or a phone in view)"
        )
        inner["guardrail_flags"] = flags


def apply_identity_rule(report: dict, record: dict) -> None:
    identity_record = record.get("identity") if isinstance(record.get("identity"), dict) else {}
    status = str(identity_record.get("status") or "")
    mismatches = identity.as_int(identity_record.get("live_mismatches"))
    if status == "":
        flag = "identity_not_checked: the candidate did not complete the identity check"
    elif status != "verified":
        flag = f"identity_needs_review: {identity_record.get('status_reason') or ''}"
    elif mismatches >= identity.LIVE_MISMATCH_FLAG_AT:
        flag = f"identity_live_mismatch: a different face was seen {mismatches} time(s) during the interview"
    else:
        return
    report["status"] = "needs_review"
    inner = report.get("report")
    if isinstance(inner, dict):
        flags = list(inner.get("guardrail_flags") or [])
        flags.append(flag)
        inner["guardrail_flags"] = flags


async def generate_report(candidate_id: str) -> bool:
    record = await candidates.get(candidate_id)
    if record is None or not interview_done(record) or interview_terminated(record):
        return False
    try:
        analysis = record.get("analysis") if isinstance(record.get("analysis"), dict) else {}
        report = await build_report(
            candidate_name(record),
            str(record.get("role_title") or ""),
            str(record.get("jd_text") or ""),
            analysis.get("resume_analysis"),
            record.get("transcript"),
        )
        integrity_log = record.get("integrity")
        apply_integrity_rule(report, len(integrity_log) if isinstance(integrity_log, list) else 0)
        apply_identity_rule(report, record)
        await candidates.upsert(candidate_id, {"report": report, "stage": "report_ready", "report_error": None})
        return True
    except Exception as exc:
        log.exception("Report generation failed for %s", candidate_id)
        await candidates.upsert(candidate_id, {"report_error": str(exc)})
        return False


def require_id(candidate_id: str) -> None:
    if not identity.ID_PATTERN.match(candidate_id):
        raise HTTPException(400, "Invalid id")


async def active_interview(candidate_id: str) -> dict:
    require_id(candidate_id)
    record = await candidates.get(candidate_id)
    if record is None:
        raise HTTPException(404, "Not found")
    if not interview_allowed(record) or interview_done(record):
        raise HTTPException(400, "Interview not active")
    return record


@app.get("/api/health")
async def health():
    reachable = False
    detail = ""
    try:
        import httpx

        if settings.provider == "ollama":
            probe = settings.base_url.removesuffix("/v1").rstrip("/") + "/api/tags"
        else:
            probe = settings.base_url.rstrip("/") + "/models"
        headers = {"Authorization": f"Bearer {settings.api_key}"} if settings.api_key and settings.provider != "ollama" else {}
        async with httpx.AsyncClient(timeout=3) as client:
            response = await client.get(probe, headers=headers)
            reachable = response.status_code < 500
            if response.status_code >= 400:
                detail = response.text[:180]
    except Exception as exc:
        detail = str(exc)
    return {
        "status": "ok",
        "engine": "python",
        "llm": {
            "provider": settings.provider,
            "model": settings.model,
            "base_url": settings.base_url,
            "reachable": reachable,
            "detail": detail,
        },
    }


@app.post("/api/apply")
async def apply(
    candidate_email: str = Form(""),
    role_title: str = Form(""),
    jd_text: str = Form(""),
    resume_text: str = Form(""),
    resume: UploadFile | None = File(None),
):
    email = candidate_email.strip()
    role = role_title.strip()
    jd = jd_text.strip()
    pasted = resume_text or ""
    if not email or not role or not jd:
        raise HTTPException(400, "candidate_email, role_title and jd_text are required")
    file_text = ""
    if resume is not None and resume.filename:
        data = await resume.read()
        if len(data) > MAX_FILE_BYTES:
            raise HTTPException(400, "File too large (max 5 MB)")
        try:
            file_text = extract_resume(resume.filename, data)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
    if not file_text.strip() and not pasted.strip():
        raise HTTPException(400, "Upload a resume file or paste resume_text")
    try:
        return await screen_application(file_text or pasted, jd, role, email)
    except LlmError as exc:
        raise HTTPException(502, str(exc)) from exc


@app.post("/api/interview")
async def interview(body: ChatBody):
    if len(body.content or "") > 20000:
        raise HTTPException(400, "Message too long")
    session_id = (body.session_id or "").strip()
    state = await sessions.get(session_id) if session_id else None
    if session_id and not isinstance(state, dict):
        raise HTTPException(400, "Unknown interview session. Start the interview again.")
    routed = route(body.content or "", state if isinstance(state, dict) else None)
    if routed["action"] == "judge":
        analysis = routed["state"].get("resume_analysis") or {}
        prompt = routed["judge_prompt"]
        if analysis:
            prompt += "\n\nRESUME ANALYSIS:\n" + json.dumps(analysis, ensure_ascii=False)[:4000]
        try:
            judge = await complete_json(JUDGE_SYSTEM, prompt)
        except LlmError as exc:
            log.warning("Answer scoring failed: %s", exc)
            judge = {}
        if isinstance(judge, dict):
            judge["should_follow_up"] = as_bool(judge.get("should_follow_up"))
            judge["contradicts_resume"] = as_bool(judge.get("contradicts_resume"))
        routed = apply_judge(routed["state"], judge)
    if not session_id:
        import uuid

        session_id = str(uuid.uuid4())
    await sessions.put(session_id, routed["state"])
    reply = routed.get("reply") or ""
    if not reply:
        raise HTTPException(502, "The interview did not produce a reply.")
    return {"content": reply, "session_id": session_id}


@app.get("/api/interview-session/{candidate_id}")
async def interview_session(candidate_id: str):
    if not identity.ID_PATTERN.match(candidate_id):
        return {"status": "not_found"}
    record = await candidates.get(candidate_id)
    if record is None:
        return {"status": "not_found"}
    role = str(record.get("role_title") or "")
    if interview_terminated(record):
        return {"status": "terminated", "candidate_name": candidate_name(record), "role_title": role}
    if interview_done(record):
        return {"status": "completed", "candidate_name": candidate_name(record), "role_title": role}
    if not interview_allowed(record):
        return {"status": "not_invited", "role_title": role}

    if question_count(record.get("analysis")) == 0:
        async with prepare_lock:
            record = await candidates.get(candidate_id) or record
            if question_count(record.get("analysis")) == 0:
                intake = record.get("intake") if isinstance(record.get("intake"), dict) else {}
                resume = str(intake.get("resume_text") or "")
                jd = str(record.get("jd_text") or "")
                if not resume or not jd:
                    return {"status": "error", "message": "Your application details are incomplete. Please contact the recruiter."}
                try:
                    analysis = await prepare_interview(
                        resume,
                        jd,
                        role,
                        github=str(record.get("github_url") or ""),
                    )
                except (LlmError, ValueError) as exc:
                    log.exception("Interview preparation failed for %s", candidate_id)
                    message = str(exc) if isinstance(exc, ValueError) else "We couldn't prepare your interview. Please try again in a few minutes."
                    return {"status": "error", "message": message}
                if question_count(analysis) == 0:
                    return {"status": "error", "message": "We couldn't prepare your interview. Please try again in a few minutes."}
                record = await candidates.upsert(candidate_id, {"analysis": analysis, "stage": "interview_pending"})

    analysis = record.get("analysis") if isinstance(record.get("analysis"), dict) else {}
    return {
        "status": "ready",
        "candidate_name": candidate_name(record),
        "role_title": role,
        "question_bank": analysis.get("question_bank"),
        "resume_analysis": analysis.get("resume_analysis"),
        "identity": identity.for_candidate(record),
    }


@app.post("/api/interview-session/{candidate_id}/integrity")
async def save_integrity(candidate_id: str, request: Request):
    record = await active_interview(candidate_id)
    del record
    body = await request.json()
    events = body.get("integrity") if isinstance(body, dict) else None
    await candidates.upsert(candidate_id, {"integrity": events if isinstance(events, list) else []})
    return {}


@app.post("/api/interview-session/{candidate_id}/complete")
async def complete_interview(candidate_id: str, body: CompleteBody):
    require_id(candidate_id)
    record = await candidates.get(candidate_id)
    if record is None:
        raise HTTPException(404, "Not found")
    if not interview_allowed(record):
        raise HTTPException(400, "Interview not allowed")
    if interview_done(record):
        raise HTTPException(409, "Interview already submitted")
    transcript = body.transcript or ""
    if not transcript.strip() or len(transcript) > 500_000:
        raise HTTPException(400, "Invalid transcript")
    await candidates.upsert(candidate_id, {
        "transcript": transcript,
        "integrity": body.integrity or [],
        "stage": "interviewed",
        "interviewed_at": datetime.now(timezone.utc).isoformat(),
    })
    asyncio.create_task(generate_report(candidate_id))
    return {"submitted": True}


@app.post("/api/interview-session/{candidate_id}/terminate")
async def terminate_interview(candidate_id: str, body: TerminateBody):
    require_id(candidate_id)
    record = await candidates.get(candidate_id)
    if record is None:
        raise HTTPException(404, "Not found")
    if not interview_allowed(record):
        raise HTTPException(400, "Interview not allowed")
    if interview_done(record):
        raise HTTPException(409, "Interview already ended")
    chat = body.chat or []
    if len(json.dumps(chat)) > 500_000:
        raise HTTPException(400, "Chat too large")
    await candidates.upsert(candidate_id, {
        "stage": "terminated",
        "terminated_reason": "integrity_limit",
        "integrity": body.integrity or [],
        "partial_chat": chat,
        "interviewed_at": datetime.now(timezone.utc).isoformat(),
    })
    return {"terminated": True}


@app.post("/api/candidates/{candidate_id}/report")
async def report_now(candidate_id: str):
    require_id(candidate_id)
    ok = await generate_report(candidate_id)
    record = await candidates.get(candidate_id)
    if ok and record is not None:
        return record
    message = ""
    if isinstance(record, dict) and record.get("report_error"):
        message = str(record["report_error"])
    raise HTTPException(502, message or "Report could not be generated")


@app.get("/api/candidates")
async def list_candidates():
    return await candidates.list()


@app.get("/api/candidates/{candidate_id}")
async def get_candidate(candidate_id: str):
    require_id(candidate_id)
    record = await candidates.get(candidate_id)
    if record is None:
        raise HTTPException(404, "Not found")
    return record


@app.put("/api/candidates/{candidate_id}")
async def put_candidate(candidate_id: str, request: Request):
    require_id(candidate_id)
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Expected a JSON object")
    return await candidates.upsert(candidate_id, body)


@app.delete("/api/candidates/{candidate_id}")
async def delete_candidate(candidate_id: str):
    require_id(candidate_id)
    folder = media_dir(candidate_id)
    if folder.exists():
        shutil.rmtree(folder)
    if not await candidates.delete(candidate_id):
        raise HTTPException(404, "Not found")
    return Response(status_code=204)


@app.post("/api/candidates/{candidate_id}/recording")
async def upload_recording(candidate_id: str, request: Request, start: bool = False):
    require_id(candidate_id)
    if request.headers.get("content-length") and int(request.headers["content-length"]) > MAX_CHUNK_BYTES:
        raise HTTPException(400, "Chunk too large")
    folder = media_dir(candidate_id)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / "recording.webm"
    if not start and target.exists() and target.stat().st_size > MAX_RECORDING_BYTES:
        raise HTTPException(400, "Recording size limit reached")
    data = await request.body()
    if len(data) > MAX_CHUNK_BYTES:
        raise HTTPException(400, "Chunk too large")
    mode = "wb" if start else "ab"
    with target.open(mode) as handle:
        handle.write(data)
        size = handle.tell()
    return {"size": size}


@app.get("/api/candidates/{candidate_id}/recording")
async def get_recording(candidate_id: str):
    require_id(candidate_id)
    target = media_dir(candidate_id) / "recording.webm"
    if not target.exists():
        raise HTTPException(404, "Not found")
    return FileResponse(target, media_type="video/webm")


@app.post("/api/candidates/{candidate_id}/snapshots")
async def save_snapshot(candidate_id: str, body: SnapshotBody):
    require_id(candidate_id)
    raw = identity.jpeg_bytes(body.image)
    if raw is None:
        raise HTTPException(400, "Expected a JPEG data URL under 1.5 MB")
    folder = media_dir(candidate_id) / "snapshots"
    folder.mkdir(parents=True, exist_ok=True)
    if len(list(folder.glob("*.jpg"))) >= MAX_SNAPSHOTS:
        raise HTTPException(400, "Snapshot limit reached")
    reason = re.sub(r"[^a-z_]", "", (body.reason or "periodic").lower()) or "periodic"
    question = max(0, min(99, body.question or 0))
    name = f"{int(datetime.now(timezone.utc).timestamp() * 1000)}__{reason[:40]}__q{question}.jpg"
    (folder / name).write_bytes(raw)
    return {"name": name}


@app.get("/api/candidates/{candidate_id}/snapshots")
async def list_snapshots(candidate_id: str):
    require_id(candidate_id)
    folder = media_dir(candidate_id) / "snapshots"
    if not folder.exists():
        return []
    rows = []
    for path in sorted(folder.glob("*.jpg")):
        if not identity.SNAP_NAME.match(path.name):
            continue
        stamp, reason, question = path.name.split("__")
        rows.append({
            "name": path.name,
            "at": datetime.fromtimestamp(int(stamp) / 1000, timezone.utc).isoformat(),
            "reason": reason,
            "question": int(question[1:-4]),
            "url": f"/api/candidates/{candidate_id}/snapshots/{path.name}",
        })
    return rows


@app.get("/api/candidates/{candidate_id}/snapshots/{name}")
async def get_snapshot(candidate_id: str, name: str):
    require_id(candidate_id)
    if not identity.SNAP_NAME.match(name):
        raise HTTPException(400, "Invalid name")
    target = media_dir(candidate_id) / "snapshots" / name
    if not target.exists():
        raise HTTPException(404, "Not found")
    return FileResponse(target, media_type="image/jpeg")


@app.post("/api/interview-session/{candidate_id}/identity/otp")
async def send_otp(candidate_id: str):
    record = await active_interview(candidate_id)
    email = str(record.get("candidate_email") or "")
    if not email:
        raise HTTPException(400, "There is no email on your application. Please contact the recruiter.")
    current = dict(record.get("identity") or {}) if isinstance(record.get("identity"), dict) else {}
    if current.get("email_verified") is True:
        return {"already_verified": True}
    now = datetime.now(timezone.utc)
    last = parse_time(current.get("otp_sent_at"))
    if last is not None:
        wait = timedelta(seconds=identity.OTP_RESEND_SECONDS) - (now - last)
        if wait.total_seconds() > 0:
            raise HTTPException(429, "Please wait a moment before requesting another code.")
    sends = identity.as_int(current.get("otp_sends"))
    if sends >= identity.OTP_MAX_SENDS:
        raise HTTPException(429, "Too many codes requested. Please contact the recruiter.")
    import secrets

    code = f"{secrets.randbelow(1_000_000):06d}"
    current["otp_hash"] = identity.hash_otp(candidate_id, code)
    current["otp_expires"] = (now + timedelta(minutes=identity.OTP_LIFETIME_MINUTES)).isoformat()
    current["otp_attempts"] = 0
    current["otp_sent_at"] = now.isoformat()
    current["otp_sends"] = sends + 1
    try:
        if await asyncio.to_thread(identity.send_otp_email, email, candidate_name(record), str(record.get("role_title") or ""), code):
            delivery = "email"
        elif settings.is_development:
            log.warning("SMTP_HOST not set - demo OTP for %s: %s", candidate_id, code)
            delivery = "demo"
        else:
            raise HTTPException(500, "Email sending is not configured. Please contact the recruiter.")
    except HTTPException:
        raise
    except Exception as exc:
        log.exception("OTP email failed for %s", candidate_id)
        raise HTTPException(502, "We couldn't send the code. Please try again in a minute.") from exc
    await candidates.upsert(candidate_id, {"identity": current})
    return {
        "sent": True,
        "delivery": delivery,
        "email_hint": identity.mask_email(email),
        "demo_code": code if delivery == "demo" else None,
    }


@app.post("/api/interview-session/{candidate_id}/identity/otp/verify")
async def verify_otp(candidate_id: str, body: OtpBody):
    record = await active_interview(candidate_id)
    current = dict(record.get("identity") or {}) if isinstance(record.get("identity"), dict) else {}
    if current.get("email_verified") is True:
        return {"verified": True}
    stored = str(current.get("otp_hash") or "")
    if not stored:
        raise HTTPException(400, "Please request a code first.")
    expires = parse_time(current.get("otp_expires")) or (datetime.now(timezone.utc) - timedelta(seconds=1))
    if expires < datetime.now(timezone.utc):
        raise HTTPException(400, "This code has expired. Please request a new one.")
    attempts = identity.as_int(current.get("otp_attempts"))
    if attempts >= identity.OTP_MAX_ATTEMPTS:
        raise HTTPException(400, "Too many wrong codes. Please request a new one.")
    code = "".join(ch for ch in (body.code or "") if ch.isdigit())
    import hmac

    ok = len(code) == 6 and hmac.compare_digest(identity.hash_otp(candidate_id, code), stored)
    if not ok:
        current["otp_attempts"] = attempts + 1
        await candidates.upsert(candidate_id, {"identity": current})
        left = identity.OTP_MAX_ATTEMPTS - attempts - 1
        message = f"That code isn't right. {left} attempt{'s' if left != 1 else ''} left." if left > 0 else "Too many wrong codes. Please request a new one."
        raise HTTPException(400, message)
    current.pop("otp_hash", None)
    current.pop("otp_expires", None)
    current["email_verified"] = True
    current["email_verified_at"] = datetime.now(timezone.utc).isoformat()
    await candidates.upsert(candidate_id, {"identity": current})
    return {"verified": True}


@app.post("/api/interview-session/{candidate_id}/identity/enroll")
async def enroll(candidate_id: str, body: EnrollBody):
    record = await active_interview(candidate_id)
    current = dict(record.get("identity") or {}) if isinstance(record.get("identity"), dict) else {}
    if current.get("email_verified") is not True:
        raise HTTPException(400, "Please verify your email first.")
    if current.get("enrolled") is True:
        return identity.for_candidate(record)
    if not identity.valid_descriptor(body.selfie_descriptor):
        raise HTTPException(400, "No clear face found in the selfie. Please try again.")
    selfie = identity.jpeg_bytes(body.selfie)
    id_image = identity.jpeg_bytes(body.id_image)
    if selfie is None or id_image is None:
        raise HTTPException(400, "Expected JPEG images under 1.5 MB")
    folder = identity_dir(candidate_id)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "selfie.jpg").write_bytes(selfie)
    (folder / "id.jpg").write_bytes(id_image)

    attempts = identity.as_int(current.get("enroll_attempts")) + 1
    face_distance = None
    if identity.valid_descriptor(body.id_descriptor):
        face_distance = identity.distance(body.selfie_descriptor, body.id_descriptor)
    face_match = face_distance is not None and face_distance <= identity.ID_MATCH_MAX
    live = body.liveness is True
    if not live:
        reason = "liveness check not passed"
    elif face_distance is None:
        reason = "no face found on the ID photo"
    elif not face_match:
        reason = f"selfie does not match the ID photo (distance {face_distance:.2f}, limit {identity.ID_MATCH_MAX:.2f})"
    else:
        reason = ""

    current["enroll_attempts"] = attempts
    current["id_distance"] = round(face_distance, 3) if face_distance is not None else None
    current["liveness"] = live
    current["liveness_detail"] = (body.liveness_detail or "")[:200]
    current["id_type"] = (body.id_type or "")[:40]
    current["captured_at"] = datetime.now(timezone.utc).isoformat()
    if reason and attempts < identity.MAX_ENROLL_ATTEMPTS:
        await candidates.upsert(candidate_id, {"identity": current})
        return {"enrolled": False, "reason": reason, "attempts_left": identity.MAX_ENROLL_ATTEMPTS - attempts}

    current["enrolled"] = True
    current["descriptor"] = [round(float(value), 5) for value in body.selfie_descriptor]
    current["status"] = "verified" if reason == "" else "review"
    current["status_reason"] = reason
    current["live_checks"] = 0
    current["live_mismatches"] = 0
    saved = await candidates.upsert(candidate_id, {"identity": current})
    return identity.for_candidate(saved)


@app.post("/api/interview-session/{candidate_id}/identity/check")
async def identity_check(candidate_id: str, body: CheckBody):
    record = await active_interview(candidate_id)
    current = dict(record.get("identity") or {}) if isinstance(record.get("identity"), dict) else {}
    enrolled = current.get("descriptor")
    if not identity.valid_descriptor(enrolled):
        raise HTTPException(400, "Not enrolled")
    if not identity.valid_descriptor(body.descriptor):
        raise HTTPException(400, "Invalid descriptor")
    face_distance = identity.distance(enrolled, body.descriptor)
    match = face_distance <= identity.LIVE_MATCH_MAX
    current["live_checks"] = identity.as_int(current.get("live_checks")) + 1
    if not match:
        current["live_mismatches"] = identity.as_int(current.get("live_mismatches")) + 1
    try:
        previous = float(current.get("live_max_distance") or 0)
    except (TypeError, ValueError):
        previous = 0
    current["live_max_distance"] = round(max(previous, face_distance), 3)
    await candidates.upsert(candidate_id, {"identity": current})
    return {"match": match, "distance": round(face_distance, 3)}


@app.get("/api/candidates/{candidate_id}/identity/{name}")
async def identity_photo(candidate_id: str, name: str):
    require_id(candidate_id)
    if name not in ("selfie.jpg", "id.jpg"):
        raise HTTPException(400, "Invalid name")
    target = identity_dir(candidate_id) / name
    if not target.exists():
        raise HTTPException(404, "Not found")
    return FileResponse(target, media_type="image/jpeg")


@app.post("/api/candidates/{candidate_id}/identity/review")
async def review_identity(candidate_id: str, body: ReviewBody):
    require_id(candidate_id)
    if body.decision not in (None, "confirmed", "rejected"):
        raise HTTPException(400, "decision must be confirmed, rejected or null")
    record = await candidates.get(candidate_id)
    if record is None:
        raise HTTPException(404, "Not found")
    current = dict(record.get("identity") or {}) if isinstance(record.get("identity"), dict) else {}
    current["recruiter_decision"] = body.decision
    current["recruiter_note"] = (body.note or "")[:500]
    current["reviewed_at"] = None if body.decision is None else datetime.now(timezone.utc).isoformat()
    return await candidates.upsert(candidate_id, {"identity": current})
