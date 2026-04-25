"""Branch, commit, push, and open a draft PR on GitHub after the agent finishes."""
from __future__ import annotations

import json
import os
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

GIT_AUTHOR_NAME = os.getenv("ISSUE2PR_GIT_NAME", "issue2pr agent")
GIT_AUTHOR_EMAIL = os.getenv("ISSUE2PR_GIT_EMAIL", "issue2pr@users.noreply.github.com")


@dataclass
class PRResult:
    url: str
    number: int
    branch: str
    draft: bool


class PRError(RuntimeError):
    """Raised when any step of the branch/push/PR flow fails."""


# ---------- URL parsing -----------------------------------------------------

_GITHUB_URL_RE = re.compile(
    r"""^
    (?:https?://(?:[^@/]+@)?github\.com/|git@github\.com:)
    (?P<owner>[^/]+)/
    (?P<repo>[^/]+?)
    (?:\.git)?/?$
    """,
    re.VERBOSE,
)


def parse_github_repo(url: str) -> tuple[str, str]:
    m = _GITHUB_URL_RE.match(url.strip())
    if not m:
        raise PRError(f"Not a recognized GitHub URL: {url!r}")
    return m["owner"], m["repo"]


# ---------- agent-output parsing --------------------------------------------

_SECTION_NAMES = (
    "SUMMARY",
    "CHANGED_FILES",
    "TEST_RESULTS",
    "RISKS",
    "SUGGESTED_COMMIT_MESSAGE",
    "SUGGESTED_PR_TITLE",
    "SUGGESTED_PR_BODY",
)


def parse_sections(final_output: str) -> dict[str, str]:
    """Split the agent's trailing sections into a dict keyed by section name."""
    if not final_output:
        return {}
    names_alt = "|".join(_SECTION_NAMES)
    pattern = re.compile(rf"^\s*(?P<name>{names_alt})\s*:?\s*$", re.MULTILINE)
    matches = list(pattern.finditer(final_output))
    out: dict[str, str] = {}
    for i, m in enumerate(matches):
        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(final_output)
        out[m["name"]] = final_output[start:end].strip()
    return out


def _slugify(text: str, max_len: int = 40) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9]+", "-", text.strip().lower()).strip("-")
    return (cleaned or "fix")[:max_len].strip("-") or "fix"


# ---------- git + GitHub API -------------------------------------------------

def _git(args: list[str], cwd: Path, env: Optional[dict] = None) -> str:
    proc = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, env=env
    )
    if proc.returncode != 0:
        raise PRError(
            f"git {' '.join(args)} failed ({proc.returncode}):\n"
            f"{(proc.stdout + proc.stderr).strip()}"
        )
    return proc.stdout.strip()


def _detect_default_branch(repo_path: Path) -> str:
    """Return the upstream default branch if known, else fall back to current HEAD."""
    try:
        ref = _git(["symbolic-ref", "refs/remotes/origin/HEAD"], repo_path)
        # ref looks like "refs/remotes/origin/main"
        return ref.rsplit("/", 1)[-1]
    except PRError:
        pass
    try:
        return _git(["rev-parse", "--abbrev-ref", "HEAD"], repo_path)
    except PRError:
        return "main"


def _commit_env() -> dict:
    env = os.environ.copy()
    env["GIT_AUTHOR_NAME"] = GIT_AUTHOR_NAME
    env["GIT_AUTHOR_EMAIL"] = GIT_AUTHOR_EMAIL
    env["GIT_COMMITTER_NAME"] = GIT_AUTHOR_NAME
    env["GIT_COMMITTER_EMAIL"] = GIT_AUTHOR_EMAIL
    return env


def _token_remote_url(owner: str, repo: str, token: str) -> str:
    return f"https://x-access-token:{token}@github.com/{owner}/{repo}.git"


def _github_api_post(path: str, token: str, payload: dict) -> dict:
    url = f"https://api.github.com{path}"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "issue2pr",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise PRError(f"GitHub API {path} returned {exc.code}: {body}") from None
    except urllib.error.URLError as exc:
        raise PRError(f"GitHub API network error: {exc}") from None


def _repo_supports_drafts(owner: str, repo: str, token: str) -> bool:
    """Private repos on Free plans can't open draft PRs. Probe once."""
    url = f"https://api.github.com/repos/{owner}/{repo}"
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "User-Agent": "issue2pr",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return True  # assume yes; real attempt will raise clearly if it isn't
    if not data.get("private"):
        return True
    plan = (data.get("owner", {}).get("plan") or data.get("organization", {}).get("plan") or {})
    # The "free" plan name is what GitHub returns; paid plans (team/business/enterprise) allow drafts on private repos.
    return str(plan.get("name", "")).lower() != "free"


# ---------- orchestration ----------------------------------------------------

def open_pr_from_agent_run(
    *,
    repo_path: Path,
    repo_url: str,
    final_output: str,
    changed_files: list[str],
    token: str,
    base_branch: Optional[str],
    draft: bool = True,
    branch_prefix: str = "issue2pr",
) -> PRResult:
    """
    Stage changed files, commit, push, and open a draft PR.
    Returns PRResult. Raises PRError on any failure.
    """
    if not changed_files:
        raise PRError("No files were changed by the agent — nothing to PR.")
    if not token:
        raise PRError("GitHub token not provided — set --github-token or GITHUB_TOKEN.")

    owner, repo = parse_github_repo(repo_url)
    sections = parse_sections(final_output)

    title = sections.get("SUGGESTED_PR_TITLE") or f"Fix: {repo}"
    # Strip optional surrounding quotes or stray markdown the model may add.
    title = title.strip().strip('"').splitlines()[0][:120]

    body = sections.get("SUGGESTED_PR_BODY") or sections.get("SUMMARY") or "Automated change."
    commit_msg = sections.get("SUGGESTED_COMMIT_MESSAGE", "").strip().splitlines()
    commit_subject = (commit_msg[0].strip() if commit_msg else title)[:72]
    commit_body_lines = commit_msg[1:] if len(commit_msg) > 1 else []
    commit_body = "\n".join(l for l in commit_body_lines if l).strip()

    base = base_branch or _detect_default_branch(repo_path)
    branch = f"{branch_prefix}/{_slugify(title)}"

    env = _commit_env()

    # Branch + commit
    _git(["checkout", "-B", branch], repo_path, env=env)
    _git(["add", "--", *changed_files], repo_path, env=env)
    # Abort cleanly if the working tree is clean after staging (edge case: rewrite-to-same content)
    status = _git(["status", "--porcelain"], repo_path, env=env)
    if not status.strip():
        raise PRError("Working tree is clean after staging — nothing to commit.")
    full_message = commit_subject if not commit_body else f"{commit_subject}\n\n{commit_body}"
    _git(["commit", "-m", full_message], repo_path, env=env)

    # Push with token-auth URL so we don't depend on the host's git credentials.
    push_url = _token_remote_url(owner, repo, token)
    _git(["push", "-u", push_url, f"HEAD:{branch}"], repo_path, env=env)

    # Open the PR. Fall back to non-draft only if the repo rejects drafts.
    payload = {
        "title": title,
        "head": branch,
        "base": base,
        "body": body,
        "draft": draft,
        "maintainer_can_modify": True,
    }
    try:
        pr = _github_api_post(f"/repos/{owner}/{repo}/pulls", token, payload)
    except PRError as exc:
        if draft and "draft pull requests are not supported" in str(exc).lower():
            payload["draft"] = False
            pr = _github_api_post(f"/repos/{owner}/{repo}/pulls", token, payload)
            return PRResult(url=pr["html_url"], number=pr["number"], branch=branch, draft=False)
        raise

    return PRResult(
        url=pr["html_url"],
        number=pr["number"],
        branch=branch,
        draft=bool(pr.get("draft", draft)),
    )
