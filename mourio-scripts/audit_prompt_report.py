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

def main(candidate_name: str, role_title: str, transcript_json: str, xref: str, fair: str) -> dict:
    x = _agent(xref)
    f = _agent(fair)
    contradictions = x.get("contradictions", [])
    prompt = ("CANDIDATE: " + (candidate_name or "") + "\n"
              "ROLE: " + (role_title or "") + "\n\n"
              "TRANSCRIPT:\n" + (transcript_json or "[]") + "\n\n"
              "CONTRADICTIONS:\n" + json.dumps(contradictions) + "\n\n"
              "FAIRNESS AUDIT:\n" + json.dumps(f))
    return {
        "report_prompt": prompt,
        "contradictions_json": json.dumps(contradictions),
        "fairness_json": json.dumps(f),
    }
