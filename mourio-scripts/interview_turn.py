import json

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
            if a > 0 and b != -1 and not s.startswith('"'):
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

def main(state: str, judge: str) -> dict:
    st = _parse(state)
    j = _agent(judge)
    qs = st["questions"]
    q = qs[st["i"]]
    flags = st.get("cur_flags", [])
    judged = "score" in j

    # Ask one follow-up if the judge wants it (only when judging worked)
    if judged and j.get("should_follow_up") and not st["in_followup"] and j.get("follow_up_question"):
        st["in_followup"] = True
        st["followup_question"] = j["follow_up_question"]
        return {"reply": j["follow_up_question"], "new_state": json.dumps(st)}

    # Guardrail: clamp score to 1-5; 0 = not scored
    try:
        score = int(round(float(j.get("score", 0))))
        score = max(1, min(5, score)) if score else 0
    except Exception:
        score = 0
    if not judged:
        flags = flags + ["not_scored"]

    st["transcript"].append({
        "question_id": q.get("id", "q" + str(st["i"] + 1)),
        "question_type": q.get("type", ""),
        "question": q.get("text", ""),
        "based_on": q.get("based_on", ""),
        "answer": st["pending_answer"],
        "score": score,
        "justification": j.get("justification", "Automatic scoring unavailable - needs human review."),
        "evidence_quote": j.get("evidence_quote", ""),
        "contradicts_resume": j.get("contradicts_resume", False),
        "followed_up": st["in_followup"],
        "follow_up_question": st["followup_question"],
        "flags": flags,
        "needs_review": bool(flags),
    })
    st["i"] += 1
    st["in_followup"] = False
    st["pending_answer"] = ""
    st["followup_question"] = ""
    st["cur_flags"] = []

    if st["i"] < len(qs):
        reply = "Thanks. Question " + str(st["i"] + 1) + ": " + qs[st["i"]].get("text", "")
    else:
        st["phase"] = "done"
        data = json.dumps({"transcript": st["transcript"]}).replace(">", "\\u003e")
        reply = "Thank you, the interview is complete!<!--INTERVIEW_COMPLETE " + data + "-->"
    return {"reply": reply, "new_state": json.dumps(st)}
