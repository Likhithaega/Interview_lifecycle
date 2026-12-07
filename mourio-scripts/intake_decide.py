import json, re

SHORTLIST_MIN = 75
BORDERLINE_MIN = 55
AUTO_SEND_REJECT = False   # guardrail: a human approves rejections

def _lit(s):
    p = [0]
    n = len(s)
    esc = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", "'": "'", '"': '"'}

    def skip():
        while p[0] < n and s[p[0]] in " \t\r\n":
            p[0] += 1

    def val():
        skip()
        c = s[p[0]]
        if c in "{[":
            close = "}" if c == "{" else "]"
            p[0] += 1
            out = {} if c == "{" else []
            skip()
            if s[p[0]] == close:
                p[0] += 1
                return out
            while True:
                if c == "{":
                    k = val()
                    skip()
                    p[0] += 1
                    out[k] = val()
                else:
                    out.append(val())
                skip()
                ch = s[p[0]]
                p[0] += 1
                if ch == close:
                    return out
        if c in "'\"":
            p[0] += 1
            buf = []
            while s[p[0]] != c:
                ch = s[p[0]]
                if ch == "\\":
                    nx = s[p[0] + 1]
                    if nx == "u":
                        buf.append(chr(int(s[p[0] + 2:p[0] + 6], 16)))
                        p[0] += 6
                    elif nx == "x":
                        buf.append(chr(int(s[p[0] + 2:p[0] + 4], 16)))
                        p[0] += 4
                    else:
                        buf.append(esc.get(nx, nx))
                        p[0] += 2
                    continue
                buf.append(ch)
                p[0] += 1
            p[0] += 1
            return "".join(buf)
        start = p[0]
        while p[0] < n and s[p[0]] not in ",:}] \t\r\n":
            p[0] += 1
        t = s[start:p[0]]
        if t in ("True", "true"):
            return True
        if t in ("False", "false"):
            return False
        if t in ("None", "null"):
            return None
        try:
            return int(t)
        except Exception:
            return float(t)

    return val()

def _parse(v):
    for _ in range(3):
        if isinstance(v, str):
            s = v.strip()
            if not s:
                return {}
            a, b = s.find("{"), s.rfind("}")
            if s[0] not in "{[\"" and a != -1 and b != -1:
                s = s[a:b + 1]
            try:
                v = json.loads(s)
            except Exception:
                v = _lit(s)
    return v

def _agent(v):
    try:
        obj = _parse(v)
        if isinstance(obj, dict) and isinstance(obj.get("text"), str) and "usage" in obj:
            obj = _parse(obj["text"])
        return obj if isinstance(obj, dict) else {}
    except Exception:
        return {}

def main(ats: str, input_ok: str, input_error: str, input_flags: str,
         resume_final: str, candidate_email: str, role_title: str) -> dict:
    role = role_title or "the role"
    email = (candidate_email or "").strip()
    email_valid = bool(re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email))
    try:
        flags = json.loads(input_flags or "[]")
    except Exception:
        flags = []

    a = _agent(ats) if input_ok == "yes" else {}
    name = a.get("candidate_name", "") or ""
    first = name.split(" ")[0] if name else "there"

    # Exact math (LLM arithmetic is not trusted)
    must = a.get("must_have_skills", []) or []
    matched = a.get("matched_skills", []) or []
    full = sum(1 for m in matched if isinstance(m, dict) and m.get("match") == "full")
    half = sum(1 for m in matched if isinstance(m, dict) and m.get("match") == "half")
    n = len(must)
    skills_match = round((full + 0.5 * half) / n * 100) if n else 0
    try:
        exp_fit = max(0, min(100, int(round(float(a.get("experience_fit", 0))))))
    except Exception:
        exp_fit = 0
    score = round(0.6 * skills_match + 0.4 * exp_fit)

    if input_ok != "yes":
        decision = "invalid_input"
    elif not a or "error" in a or not n:
        decision = "needs_review"
        flags.append("ats_unavailable")
    elif score >= SHORTLIST_MIN:
        decision = "shortlist"
    elif score >= BORDERLINE_MIN:
        decision = "borderline"
    else:
        decision = "reject"

    # Candidate email (never reveals scores)
    send = "yes"
    if decision == "shortlist":
        subject = "Next step: interview for " + role
        body = ("Hi " + first + ",\n\nThank you for applying for " + role + ". We would like to invite you to an "
                "AI-assisted interview as the next step. You will receive a link with the details shortly.\n\n"
                "Best regards,\nThe Hiring Team")
    elif decision == "invalid_input":
        subject = "We could not read your application for " + role
        body = ("Hi there,\n\nThank you for applying for " + role + ". We could not read your resume. "
                "Please upload it again as a PDF, DOC/DOCX or TXT file.\n\nBest regards,\nThe Hiring Team")
    elif decision == "reject":
        subject = "Your application for " + role
        body = ("Hi " + first + ",\n\nThank you for your interest in " + role + ". After careful review, we will "
                "not be moving forward with your application at this time. We appreciate your time and wish you "
                "the best.\n\nBest regards,\nThe Hiring Team")
        if not AUTO_SEND_REJECT:
            send = "no"
            flags.append("reject_pending_human_approval")
    else:  # borderline / needs_review
        subject = "Your application for " + role + " is under review"
        body = ("Hi " + first + ",\n\nThank you for applying for " + role + ". Your application is being reviewed "
                "by our team, and we will get back to you soon.\n\nBest regards,\nThe Hiring Team")
    if not email_valid:
        send = "no"
        flags.append("invalid_email")

    status = "ok" if decision in ("shortlist", "borderline", "reject") and not flags else "needs_review"
    a["skills_match"] = skills_match
    a["experience_fit"] = exp_fit
    a["score"] = score
    return {
        "status": status,
        "decision": decision,
        "score": score,
        "candidate_name": name,
        "ats": a,
        "resume_text": resume_final or "",
        "flags": json.dumps(flags),
        "error": input_error or "",
        "send_email": send,
        "email_to": email,
        "email_subject": subject,
        "email_body": body,
    }
