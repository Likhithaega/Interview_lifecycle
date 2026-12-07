"""Identity-check thresholds. Distances are Euclidean between face-api.js 128-d descriptors."""

import hashlib
import math
import os
import re
import smtplib
from email.message import EmailMessage

ID_MATCH_MAX = 0.6
LIVE_MATCH_MAX = 0.55
LIVE_MISMATCH_FLAG_AT = 2
MAX_ENROLL_ATTEMPTS = 3
OTP_MAX_ATTEMPTS = 5
OTP_MAX_SENDS = 5
OTP_RESEND_SECONDS = 45
OTP_LIFETIME_MINUTES = 10
JPEG_PREFIX = "data:image/jpeg;base64,"


def as_int(value, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def mask_email(email: str) -> str:
    at = email.find("@")
    if at <= 0:
        return ""
    return email[0] + ("*" * max(2, min(6, at - 1))) + email[at:]


def hash_otp(candidate_id: str, code: str) -> str:
    return hashlib.sha256(f"{candidate_id}:{code}".encode()).hexdigest().upper()


def valid_descriptor(values) -> bool:
    if not isinstance(values, (list, tuple)) or len(values) != 128:
        return False
    try:
        return all(math.isfinite(float(x)) and abs(float(x)) < 10 for x in values)
    except (TypeError, ValueError):
        return False


def distance(a, b) -> float:
    return math.sqrt(sum((float(x) - float(y)) ** 2 for x, y in zip(a, b)))


def jpeg_bytes(data_url: str | None) -> bytes | None:
    if not data_url or not data_url.startswith(JPEG_PREFIX) or len(data_url) > 2_000_000:
        return None
    import base64

    try:
        return base64.b64decode(data_url[len(JPEG_PREFIX):], validate=True)
    except Exception:
        return None


def for_candidate(record: dict) -> dict:
    identity = record.get("identity") if isinstance(record.get("identity"), dict) else {}
    attempts = as_int(identity.get("enroll_attempts"))
    return {
        "email_hint": mask_email(str(record.get("candidate_email") or "")),
        "email_verified": identity.get("email_verified") is True,
        "enrolled": identity.get("enrolled") is True,
        "status": identity.get("status") or "",
        "attempts_left": max(0, MAX_ENROLL_ATTEMPTS - attempts),
    }


def send_otp_email(to: str, name: str, role: str, code: str) -> bool:
    host = os.environ.get("SMTP_HOST", "").strip()
    if not host:
        return False
    port = int(os.environ.get("SMTP_PORT", "587") or "587")
    user = os.environ.get("SMTP_USER", "").strip()
    password = os.environ.get("SMTP_PASSWORD", "")
    sender = os.environ.get("SMTP_FROM", "").strip() or user or "no-reply@localhost"
    use_tls = os.environ.get("SMTP_SSL", "true").strip().lower() != "false"
    greeting = f" {name}" if name else ""
    role_bit = f"{role} " if role else ""
    message = EmailMessage()
    message["From"] = sender
    message["To"] = to
    message["Subject"] = f"Your interview verification code: {code}"
    message.set_content(
        f"Hello{greeting},\n\nYour verification code for the {role_bit}interview is: {code}\n\n"
        f"It expires in {OTP_LIFETIME_MINUTES} minutes. If you did not request it, you can ignore this email."
    )
    if port == 465:
        with smtplib.SMTP_SSL(host, port, timeout=30) as smtp:
            if user:
                smtp.login(user, password)
            smtp.send_message(message)
    else:
        with smtplib.SMTP(host, port, timeout=30) as smtp:
            if use_tls:
                smtp.starttls()
            if user:
                smtp.login(user, password)
            smtp.send_message(message)
    return True


SNAP_NAME = re.compile(r"^\d{13}__[a-z_]{1,40}__q\d{1,2}\.jpg$")
ID_PATTERN = re.compile(r"^[A-Za-z0-9-]{1,64}$")
