import json, re

PROTECTED = [r"pregnan", r"maternity", r"paternity", r"religio", r"church", r"mosque", r"temple",
             r"disab", r"illness", r"\bsick", r"medical", r"health", r"\bage\b", r"years old",
             r"\b(young|elderly|older)\b", r"married", r"marital", r"husband", r"\bwife\b",
             r"children", r"\bkids\b", r"family", r"caregiv", r"nationality", r"\brace\b",
             r"ethnic", r"gender", r"\b(he|she|him|her|his|hers)\b", r"accent"]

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

def _llm_text(rep):
    # Only text the Report Writer wrote (not candidate quotes)
    parts = [str(rep.get("headline", "")), str(rep.get("fairness_notes", ""))]
    parts += [str(x) for x in rep.get("strengths", []) or []]
    parts += [str(x) for x in rep.get("concerns", []) or []]
    for s in rep.get("sections", []) or []:
        if isinstance(s, dict):
            parts.append(str(s.get("answer_summary", "")))
    return " ".join(parts).lower()

def main(report: str, transcript_json: str, contradictions_json: str, fairness_json: str) -> dict:
    rep = _agent(report)
    try:
        tr = _parse(transcript_json)
        tr = tr if isinstance(tr, list) else []
    except Exception:
        tr = []
    try:
        con = _parse(contradictions_json)
        con = con if isinstance(con, list) else []
    except Exception:
        con = []
    fair = _agent(fairness_json)

    scores = []
    for e in tr:
        try:
            s = float(e.get("score", 0))
            if s > 0:
                scores.append(s)
        except Exception:
            pass
    avg = round(sum(scores) / len(scores), 2) if scores else 0
    major = sum(1 for c in con if isinstance(c, dict) and str(c.get("severity", "")).lower() == "major")
    moderate = sum(1 for c in con if isinstance(c, dict) and str(c.get("severity", "")).lower() == "moderate")

    if avg < 2.8 or major >= 2:
        rec, rule = "No", "avg < 2.8 or 2+ major contradictions"
    elif major == 1 or avg < 3.6:
        rec, rule = "Borderline", "1 major contradiction or avg < 3.6"
    elif avg >= 4.3 and moderate == 0 and major == 0:
        rec, rule = "Strong yes", "avg >= 4.3 and no moderate/major contradictions"
    else:
        rec, rule = "Yes", "default"

    # Guardrails
    guardrail_flags = []
    text = _llm_text(rep)
    hits = sorted(set(p for p in PROTECTED if re.search(p, text)))
    if hits:
        guardrail_flags.append("protected_terms_in_report: " + ", ".join(hits))
    review_q = [e.get("question_id", "") for e in tr if e.get("needs_review")]
    if review_q:
        guardrail_flags.append("answers_need_review: " + ", ".join(review_q))
    if any("injection_attempt" in (e.get("flags") or []) for e in tr):
        guardrail_flags.append("candidate_injection_attempt")
    if fair and (fair.get("flagged_questions") or fair.get("consistent_rigor") is False or fair.get("relevance_ok") is False):
        guardrail_flags.append("fairness_audit_issues")
    if not rep.get("headline"):
        guardrail_flags.append("report_missing")
    if not scores:
        guardrail_flags.append("no_scored_answers")

    if rep.get("overall_recommendation") and rep.get("overall_recommendation") != rec:
        rep["llm_recommendation"] = rep.get("overall_recommendation")
    rep["overall_recommendation"] = rec
    rep["average_score"] = avg
    rep["major_count"] = major
    rep["moderate_count"] = moderate
    rep["rule_applied"] = rule
    rep["contradictions"] = con
    rep["guardrail_flags"] = guardrail_flags

    return {
        "status": "needs_review" if guardrail_flags else "ok",
        "recommendation": rec,
        "average_score": avg,
        "report": rep,
        "fairness": fair,
    }
