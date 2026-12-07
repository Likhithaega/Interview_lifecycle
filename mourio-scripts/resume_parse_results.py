import json

def _j(s):
    if isinstance(s, (dict, list)):
        return s
    s = (s or "").strip()
    start, end = s.find("{"), s.rfind("}")
    if start == -1 or end == -1:
        raise ValueError("no JSON")
    return json.loads(s[start:end + 1])

def _agent(s):
    obj = _j(s)
    # Tool wrapper: {"text": "<agent JSON>", "usage": ...}
    if isinstance(obj, dict) and isinstance(obj.get("text"), str) and "usage" in obj:
        obj = _j(obj["text"])
    return obj

def main(analysis_text: str, bank_text: str) -> dict:
    try:
        analysis = _agent(analysis_text)
        bank = _agent(bank_text)
    except Exception:
        analysis = {}
        bank = {}
    questions = bank.get("questions", []) if isinstance(bank, dict) else []
    for i, q in enumerate(questions):
        q["id"] = q.get("id") or ("q" + str(i + 1))
    return {
        "status": "ok" if questions else "flagged",
        "candidate_name": analysis.get("candidate_name", "") if isinstance(analysis, dict) else "",
        "resume_analysis": analysis,
        "question_bank": questions,
        "question_count": len(questions),
    }
