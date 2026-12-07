"""Public GitHub projects the candidate chose to share.

GitHub is read from the public API. LinkedIn is not used yet.
"""

import os
import re

import httpx

GITHUB_SKIP = {
    "features", "topics", "collections", "settings", "marketplace", "orgs",
    "organizations", "apps", "about", "pricing", "login", "signup", "explore",
    "sponsors", "customer-stories", "readme", "issues", "pulls", "site",
    "github", "enterprise", "security", "team", "features",
}
REPO_SKIP = {"issues", "pulls", "blob", "tree", "commit", "commits", "releases", "wiki", "actions", "projects", "security"}
LOGIN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
GITHUB_LINK = re.compile(r"github\.com/([A-Za-z0-9-]+)(?:/([A-Za-z0-9._-]+))?", re.I)


def _headers() -> dict:
    headers = {
        "User-Agent": "ai-hiring-agent",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _norm(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (value or "").lower()).strip()


def parse_github(value: str) -> tuple[str, list[str]]:
    """Return a login and repository names mentioned in a URL, username, or resume."""
    logins: list[str] = []
    repos: list[str] = []
    for match in GITHUB_LINK.finditer(value or ""):
        login, repo = match.group(1), match.group(2)
        if login.lower() in GITHUB_SKIP:
            continue
        logins.append(login)
        if repo and repo.lower() not in REPO_SKIP:
            repos.append(repo)
    if not logins:
        bare = (value or "").strip().strip("/")
        if LOGIN.fullmatch(bare) and bare.lower() not in GITHUB_SKIP:
            logins.append(bare)
    seen: list[str] = []
    for repo in repos:
        if repo not in seen:
            seen.append(repo)
    return (logins[0] if logins else "", seen)


def match_repos(resume: str, repos: list[dict], pinned: list[str]) -> list[dict]:
    """Keep public repos whose names are actually mentioned in the resume."""
    resume_norm = _norm(resume)
    pinned_names = {name.lower() for name in pinned}
    matched = []
    for repo in repos:
        name = str(repo.get("name") or "")
        phrase = _norm(name)
        reason = ""
        if name.lower() in pinned_names:
            reason = "linked_from_resume"
        elif len(phrase) >= 3 and f" {phrase} " in f" {resume_norm} ":
            reason = "name_in_resume"
        if not reason:
            continue
        item = dict(repo)
        item["match_reason"] = reason
        matched.append(item)
    matched.sort(key=lambda repo: (repo["match_reason"] != "linked_from_resume", -int(repo.get("stars") or 0), repo["name"]))
    return matched[:3]


async def _readme(client: httpx.AsyncClient, login: str, repo: str) -> str:
    try:
        response = await client.get(
            f"https://api.github.com/repos/{login}/{repo}/readme",
            headers={**_headers(), "Accept": "application/vnd.github.raw"},
        )
    except httpx.HTTPError:
        return ""
    if response.status_code >= 400:
        return ""
    text = response.text.replace("\r\n", "\n").strip()
    return text[:800]


async def fetch_github(login: str, resume: str, pinned: list[str]) -> dict:
    empty = {"login": login, "profile_url": f"https://github.com/{login}" if login else "", "repos": [], "error": ""}
    if not login:
        return empty
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            response = await client.get(
                f"https://api.github.com/users/{login}/repos",
                params={"per_page": 30, "sort": "updated", "type": "owner"},
                headers=_headers(),
            )
            if response.status_code == 404:
                empty["error"] = "No public GitHub user with that name."
                return empty
            if response.status_code >= 400:
                empty["error"] = f"GitHub returned {response.status_code}."
                return empty
            payload = response.json()
            if not isinstance(payload, list):
                empty["error"] = "GitHub did not return a repository list."
                return empty
            repos = []
            for item in payload:
                if not isinstance(item, dict) or item.get("private"):
                    continue
                repos.append({
                    "name": item.get("name") or "",
                    "url": item.get("html_url") or "",
                    "description": (item.get("description") or "")[:300],
                    "language": item.get("language") or "",
                    "stars": item.get("stargazers_count") or 0,
                })
            matched = match_repos(resume, repos, pinned)
            for repo in matched:
                repo["readme_excerpt"] = await _readme(client, login, repo["name"])
            empty["repos"] = matched
            return empty
    except httpx.HTTPError as exc:
        empty["error"] = f"Could not reach GitHub. {exc}"
        return empty


async def collect_sources(resume: str, github: str) -> dict:
    form_login, form_repos = parse_github(github)
    resume_login, resume_repos = parse_github(resume)
    login = form_login or resume_login
    pinned = list(dict.fromkeys([*form_repos, *resume_repos]))
    return {"github": await fetch_github(login, resume, pinned)}


def source_prompt(sources: dict) -> str:
    github = sources.get("github") or {}
    repos = github.get("repos") or []
    lines = ["GITHUB REPOS THAT MATCH THE RESUME:"]
    if github.get("error"):
        lines.append(github["error"])
    elif not repos:
        lines.append("None. Do not ask a GitHub question or invent a repository.")
    else:
        lines.append(f"Profile: {github.get('profile_url') or github.get('login')}")
        for repo in repos:
            lines.append(
                f"- {repo.get('name')} ({repo.get('language') or 'language not set'}) {repo.get('url')}\n"
                f"  Why it matched: {repo.get('match_reason')}\n"
                f"  Description: {repo.get('description') or 'none'}\n"
                f"  README excerpt:\n{repo.get('readme_excerpt') or 'none'}"
            )
    return "\n".join(lines)
