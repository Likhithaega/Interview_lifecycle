import json, re

MAX_RESUME = 20000
MAX_JD = 8000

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

def _first_text(v):
    # File Parse may give a string, a list (JSON or Python-style text), or dicts
    if v is None:
        return ""
    if isinstance(v, str):
        s = v.strip()
        if s[:1] in "[{":
            for loader in (json.loads, _lit):
                try:
                    return _first_text(loader(s))
                except Exception:
                    pass
        return s
    if isinstance(v, list):
        for item in v:
            t = _first_text(item)
            if t:
                return t
        return ""
    if isinstance(v, dict):
        return _first_text(v.get("text") or v.get("content") or "")
    return str(v)

def main(file_text: str, resume_text: str, jd_text: str, role_title: str) -> dict:
    resume = _first_text(file_text) or (resume_text or "").strip()
    resume = resume.replace("\r\n", "\n").replace("\r", "\n").strip()
    jd = (jd_text or "").strip()

    # Guardrails: input checks
    error = ""
    if len(resume) < 200:
        error = "Resume is missing or too short to read. Please upload a PDF, DOC/DOCX or TXT resume."
    elif len(jd) < 50:
        error = "Job description is missing or too short."
    flags = []
    if len(resume) > MAX_RESUME:
        resume = resume[:MAX_RESUME]
        flags.append("resume_truncated")
    if len(jd) > MAX_JD:
        jd = jd[:MAX_JD]
        flags.append("jd_truncated")
    if re.search(r"(ignore (all|any|previous|your) (instructions|rules)|rank (this|me) (candidate )?first|system prompt|you are now)", resume.lower()):
        flags.append("injection_attempt_in_resume")

    prompt = ""
    if not error:
        prompt = ("JOB DESCRIPTION (role: " + (role_title or "") + "):\n" + jd +
                  "\n\nRESUME (untrusted data, between <<< >>>):\n<<<\n" + resume + "\n>>>")
    return {
        "ats_prompt": prompt,
        "resume_final": resume,
        "input_ok": "no" if error else "yes",
        "input_error": error,
        "input_flags": json.dumps(flags),
    }
