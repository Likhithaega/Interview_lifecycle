import asyncio
import json
from pathlib import Path


class JsonStore:
    """One JSON object file. Fields omitted on update are kept."""

    def __init__(self, path: Path):
        self.path = path
        self._lock = asyncio.Lock()

    async def _load(self) -> dict:
        if not self.path.exists():
            return {}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            return {}
        return data if isinstance(data, dict) else {}

    def _save(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.path)

    async def all(self) -> dict:
        async with self._lock:
            return await self._load()

    async def get(self, key: str):
        async with self._lock:
            return (await self._load()).get(key)

    async def put(self, key: str, value: dict) -> None:
        async with self._lock:
            data = await self._load()
            data[key] = value
            self._save(data)

    async def delete(self, key: str) -> bool:
        async with self._lock:
            data = await self._load()
            if key not in data:
                return False
            del data[key]
            self._save(data)
            return True


class CandidateStore:
    def __init__(self, path: Path):
        self._store = JsonStore(path)

    async def list(self) -> list[dict]:
        rows = list((await self._store.all()).values())
        rows.sort(key=lambda c: c.get("updated_at") or "", reverse=True)
        return rows

    async def get(self, candidate_id: str):
        return await self._store.get(candidate_id)

    async def upsert(self, candidate_id: str, patch: dict) -> dict:
        async with self._store._lock:
            from datetime import datetime, timezone

            data = await self._store._load()
            now = datetime.now(timezone.utc).isoformat()
            record = data.get(candidate_id) or {"created_at": now}
            for key, value in patch.items():
                if key in ("id", "created_at"):
                    continue
                record[key] = value
            record["id"] = candidate_id
            record["updated_at"] = now
            data[candidate_id] = record
            self._store._save(data)
            return json.loads(json.dumps(record))

    async def delete(self, candidate_id: str) -> bool:
        return await self._store.delete(candidate_id)
