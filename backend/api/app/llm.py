import json
import re

import httpx

from .config import settings


class LlmError(RuntimeError):
    pass


def parse_json_object(text: str) -> dict:
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        start, end = raw.find("{"), raw.rfind("}")
        if start == -1 or end == -1:
            raise LlmError("The model did not return JSON.")
        value = json.loads(raw[start : end + 1])
    if isinstance(value, dict) and isinstance(value.get("text"), str) and "usage" in value:
        return parse_json_object(value["text"])
    if not isinstance(value, dict):
        raise LlmError("The model returned JSON that is not an object.")
    return value


async def complete_json(system: str, user: str) -> dict:
    """One chat completion. Asks for JSON, then retries without response_format if the server rejects it."""
    url = settings.base_url + "/chat/completions"
    headers = {"Authorization": f"Bearer {settings.api_key}"} if settings.api_key else {}
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]
    payload = {
        "model": settings.model,
        "temperature": 0.2,
        "max_tokens": 1500,
        "messages": messages,
        "response_format": {"type": "json_object"},
    }
    try:
        async with httpx.AsyncClient(timeout=180) as client:
            response = await client.post(url, json=payload, headers=headers)
            if response.status_code >= 400:
                payload.pop("response_format", None)
                response = await client.post(url, json=payload, headers=headers)
            if response.status_code >= 400:
                detail = response.text[:300]
                raise LlmError(
                    f"The free LLM ({settings.provider}, model {settings.model}) returned {response.status_code}: {detail}"
                )
            body = response.json()
            message = body["choices"][0]["message"]
            content = (message.get("content") or "").strip()
            if not content:
                content = (message.get("reasoning") or "").strip()
    except LlmError:
        raise
    except (httpx.HTTPError, KeyError, IndexError, json.JSONDecodeError) as exc:
        raise LlmError(
            f"Could not reach the free LLM at {settings.base_url} (model {settings.model}). {exc}"
        ) from exc
    return parse_json_object(content)
