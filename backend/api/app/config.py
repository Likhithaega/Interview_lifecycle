import os
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = ROOT / "data"


def _load_dotenv() -> None:
    path = ROOT / ".env"
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip())


_load_dotenv()


@dataclass(frozen=True)
class Settings:
    base_url: str
    model: str
    api_key: str
    provider: str
    app_env: str
    frontend_url: str
    data_dir: Path

    @property
    def is_development(self) -> bool:
        return self.app_env.lower() != "production"


def _provider_name(base_url: str) -> str:
    host = base_url.lower()
    if "11434" in host or "ollama" in host:
        return "ollama"
    if "groq" in host:
        return "groq"
    if "googleapis" in host or "gemini" in host:
        return "gemini"
    return "openai-compatible"


def load_settings() -> Settings:
    groq = os.environ.get("GROQ_API_KEY", "").strip()
    gemini = os.environ.get("GEMINI_API_KEY", "").strip()
    base = os.environ.get("LLM_BASE_URL", "").strip()
    model = os.environ.get("LLM_MODEL", "").strip()
    key = os.environ.get("LLM_API_KEY", "").strip()

    if not base and groq:
        base, model, key = "https://api.groq.com/openai/v1", model or "llama-3.1-8b-instant", groq
    elif not base and gemini:
        base = "https://generativelanguage.googleapis.com/v1beta/openai/"
        model = model or "gemini-2.0-flash"
        key = gemini
    else:
        base = base or "http://127.0.0.1:11434/v1"
        model = model or "llama3.2"
        key = key or "ollama"

    return Settings(
        base_url=base.rstrip("/"),
        model=model,
        api_key=key,
        provider=_provider_name(base),
        app_env=os.environ.get("APP_ENV", "development"),
        frontend_url=os.environ.get("FRONTEND_URL", "http://localhost:5173"),
        data_dir=DATA_DIR,
    )


settings = load_settings()
