import re
from pathlib import Path


MAX_RESUME = 20000
MAX_JD = 8000
ALLOWED_EXT = {".pdf", ".docx", ".rtf", ".txt", ".doc"}


def extract_resume(filename: str, data: bytes) -> str:
    ext = Path(filename or "").suffix.lower()
    if ext not in ALLOWED_EXT:
        raise ValueError("File type not allowed (pdf, doc, docx, rtf, txt)")
    if ext == ".txt":
        return data.decode("utf-8", errors="replace")
    if ext == ".pdf":
        from pypdf import PdfReader
        from io import BytesIO

        reader = PdfReader(BytesIO(data))
        return "\n".join((page.extract_text() or "") for page in reader.pages)
    if ext == ".docx":
        from io import BytesIO
        import docx

        document = docx.Document(BytesIO(data))
        parts = [p.text for p in document.paragraphs]
        for table in document.tables:
            for row in table.rows:
                parts.append(" ".join(cell.text for cell in row.cells))
        return "\n".join(parts)
    if ext == ".rtf":
        from striprtf.striprtf import rtf_to_text

        return rtf_to_text(data.decode("utf-8", errors="replace"))
    raise ValueError("DOC files are not parsed locally. Please upload PDF, DOCX, RTF, or TXT.")


def prepare_inputs(resume: str, jd: str, role_title: str) -> dict:
    resume = (resume or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    jd = (jd or "").strip()
    error = ""
    if len(resume) < 200:
        error = "Resume is missing or too short to read. Please upload a PDF, DOCX, RTF, or TXT resume, or paste the text."
    elif len(jd) < 50:
        error = "Job description is missing or too short."
    flags = []
    if len(resume) > MAX_RESUME:
        resume = resume[:MAX_RESUME]
        flags.append("resume_truncated")
    if len(jd) > MAX_JD:
        jd = jd[:MAX_JD]
        flags.append("jd_truncated")
    if re.search(
        r"(ignore (all|any|previous|your) (instructions|rules)|rank (this|me) (candidate )?first|system prompt|you are now)",
        resume.lower(),
    ):
        flags.append("injection_attempt_in_resume")
    return {
        "resume_final": resume,
        "jd": jd,
        "role_title": role_title or "",
        "input_ok": not error,
        "input_error": error,
        "input_flags": flags,
    }
