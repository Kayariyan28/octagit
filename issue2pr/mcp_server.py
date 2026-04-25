"""MCP server that exposes issue2pr so Claude Code / Copilot / other MCP clients
can run the same issue-to-draft-PR workflow.

Install: `pip install 'issue2pr[mcp]'`
Run:     `issue2pr-mcp` (stdio transport)

Tools exposed:
  - issue2pr_run:        clone → agent → tests → (optional) draft PR
  - issue2pr_open_pr:    push + open draft PR against an already-prepared local repo
"""
from __future__ import annotations

import asyncio
import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Optional

try:
    from mcp.server import Server
    from mcp.server.stdio import stdio_server
    from mcp.types import TextContent, Tool
except ModuleNotFoundError as exc:  # pragma: no cover - import-time guard
    raise SystemExit(
        "issue2pr MCP server requires the 'mcp' package. "
        "Install with: pip install 'issue2pr[mcp]'"
    ) from exc


server: Server = Server("issue2pr")


@server.list_tools()
async def list_tools() -> list[Tool]:
    return [
        Tool(
            name="issue2pr_run",
            description=(
                "Clone a GitHub repo, run the issue2pr agent against an issue "
                "description, run the test command, and optionally open a draft PR. "
                "Streams CLI output back as the tool result."
            ),
            inputSchema={
                "type": "object",
                "required": ["repo_url", "issue_text"],
                "properties": {
                    "repo_url":      {"type": "string", "description": "HTTPS clone URL (github.com/owner/repo.git)"},
                    "issue_text":    {"type": "string", "description": "Issue body / bug description"},
                    "provider":      {"type": "string", "default": "auto"},
                    "model":         {"type": "string"},
                    "api_key":       {"type": "string", "description": "API key for the provider (stored in env)"},
                    "test_command":  {"type": "string", "default": 'python -m pytest -q || echo "no tests"'},
                    "open_pr":       {"type": "boolean", "default": True},
                    "github_token":  {"type": "string", "description": "GitHub PAT with repo scope"},
                    "base_branch":   {"type": "string"},
                    "max_files":     {"type": "integer", "default": 6},
                },
            },
        ),
        Tool(
            name="issue2pr_open_pr",
            description=(
                "Given an already-prepared local clone that has uncommitted changes, "
                "commit them, push a new branch, and open a draft PR. Useful when a "
                "separate coding tool produced the edits and you want to ship them."
            ),
            inputSchema={
                "type": "object",
                "required": ["repo_path", "repo_url", "github_token", "title"],
                "properties": {
                    "repo_path":     {"type": "string", "description": "Local path to the clone"},
                    "repo_url":      {"type": "string"},
                    "github_token":  {"type": "string"},
                    "title":         {"type": "string"},
                    "body":          {"type": "string", "default": "Automated change."},
                    "base_branch":   {"type": "string"},
                    "draft":         {"type": "boolean", "default": True},
                    "changed_files": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Paths (repo-relative) to stage. If omitted, stages everything.",
                    },
                },
            },
        ),
    ]


@server.call_tool()
async def call_tool(name: str, arguments: dict) -> list[TextContent]:
    if name == "issue2pr_run":
        return await _run_issue2pr(arguments)
    if name == "issue2pr_open_pr":
        return await _open_pr_only(arguments)
    return [TextContent(type="text", text=f"Unknown tool: {name}")]


async def _run_issue2pr(args: dict) -> list[TextContent]:
    repo_url = args["repo_url"]
    issue_text = args["issue_text"]

    workdir = Path(tempfile.mkdtemp(prefix="issue2pr-mcp-"))
    issue_file = workdir / "issue.md"
    issue_file.write_text(issue_text, encoding="utf-8")
    clone_path = workdir / "repo"

    env = os.environ.copy()
    if args.get("api_key"):
        provider = args.get("provider", "auto")
        if provider == "openai":
            env["OPENAI_API_KEY"] = args["api_key"]
        elif provider == "anthropic":
            env["ANTHROPIC_API_KEY"] = args["api_key"]
    if args.get("github_token"):
        env["GITHUB_TOKEN"] = args["github_token"]

    try:
        clone = await asyncio.create_subprocess_exec(
            "git", "clone", "--depth", "1", repo_url, str(clone_path),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=env,
        )
        stdout, _ = await clone.communicate()
        if clone.returncode != 0:
            return [TextContent(type="text", text=f"git clone failed:\n{stdout.decode(errors='replace')}")]

        cli = [
            "issue2pr",
            "--repo",         str(clone_path),
            "--issue-file",   str(issue_file),
            "--provider",     args.get("provider", "auto"),
            "--test-command", args.get("test_command", 'python -m pytest -q || echo "no tests"'),
            "--max-files",    str(args.get("max_files", 6)),
            "--no-fallback",
            "--max-retries",  "0",
        ]
        if args.get("model"):
            cli += ["--model", args["model"]]
        if args.get("open_pr", True) and args.get("github_token"):
            cli += ["--open-pr", "--repo-url", repo_url]
            if args.get("base_branch"):
                cli += ["--base-branch", args["base_branch"]]

        proc = await asyncio.create_subprocess_exec(
            *cli,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, env=env,
        )
        out, _ = await proc.communicate()
        text = out.decode(errors="replace")
        if proc.returncode != 0:
            text = f"[exit {proc.returncode}]\n{text}"
        return [TextContent(type="text", text=text)]
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


async def _open_pr_only(args: dict) -> list[TextContent]:
    from .pr import PRError, open_pr_from_agent_run

    repo_path = Path(args["repo_path"]).resolve()
    changed = args.get("changed_files")
    if not changed:
        proc = subprocess.run(
            ["git", "status", "--porcelain"], cwd=repo_path, capture_output=True, text=True,
        )
        changed = [line[3:] for line in proc.stdout.splitlines() if line.strip()]

    final_output = f"SUGGESTED_PR_TITLE\n{args['title']}\n\nSUGGESTED_PR_BODY\n{args.get('body', 'Automated change.')}"

    try:
        pr = open_pr_from_agent_run(
            repo_path=repo_path,
            repo_url=args["repo_url"],
            final_output=final_output,
            changed_files=list(changed),
            token=args["github_token"],
            base_branch=args.get("base_branch"),
            draft=bool(args.get("draft", True)),
        )
    except PRError as exc:
        return [TextContent(type="text", text=f"PR creation failed: {exc}")]

    kind = "draft PR" if pr.draft else "PR"
    return [TextContent(
        type="text",
        text=f"Opened {kind} #{pr.number} on branch {pr.branch}\n{pr.url}",
    )]


def main() -> None:
    async def _run() -> None:
        async with stdio_server() as (read, write):
            await server.run(read, write, server.create_initialization_options())
    asyncio.run(_run())


if __name__ == "__main__":
    main()
