from __future__ import annotations

import argparse
import logging
import os
import re
import json
import shlex
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional, Tuple

from dotenv import load_dotenv
from rich.console import Console

# Suppress LiteLLM's "Give Feedback" banner and verbose HTTP logs
os.environ.setdefault("LITELLM_LOG", "ERROR")
logging.getLogger("LiteLLM").setLevel(logging.ERROR)
logging.getLogger("httpx").setLevel(logging.WARNING)

import litellm as _litellm  # noqa: E402  (import after env is set)
_litellm.suppress_debug_info = True

from openai import AsyncOpenAI

from agents import (
    Agent,
    OpenAIChatCompletionsModel,
    RunConfig,
    RunContextWrapper,
    Runner,
    function_tool,
    set_tracing_disabled,
)
from agents.extensions.models.litellm_provider import LitellmProvider

console = Console()

TEXT_EXTENSIONS = {
    ".py", ".md", ".txt", ".toml", ".yaml", ".yml", ".json",
    ".ini", ".cfg", ".js", ".ts", ".tsx", ".jsx", ".html", ".css",
    ".sh", ".sql", ".env", ".gitignore", ".ipynb", ".rst", ".go",
    ".rs", ".java", ".c", ".cpp", ".h", ".rb", ".php",
}


@dataclass
class RepoContext:
    repo_path: str
    test_command: str
    max_files: int = 6
    changed_files: List[str] = field(default_factory=list)

    @property
    def root(self) -> Path:
        return Path(self.repo_path).resolve()


def _safe_path(ctx: RepoContext, relative_path: str) -> Path:
    root = ctx.root
    candidate = (root / relative_path).resolve()
    if candidate != root and root not in candidate.parents:
        raise ValueError(f"Path escapes repository root: {relative_path}")
    return candidate


def _run(cmd: list[str], cwd: Path) -> str:
    proc = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    combined = (proc.stdout + "\n" + proc.stderr).strip()
    combined = combined[:12000]
    return f"$ {' '.join(cmd)}\nexit_code={proc.returncode}\n{combined}"


def _ollama_available() -> bool:
    url = os.getenv("OLLAMA_API_BASE", "http://localhost:11434").rstrip("/") + "/api/tags"
    try:
        with urllib.request.urlopen(url, timeout=1.5) as response:
            return response.status == 200
    except (urllib.error.URLError, TimeoutError, ValueError):
        return False


def _lmstudio_available() -> bool:
    """Detect a running LM Studio local server (OpenAI-compatible at /v1)."""
    base = os.getenv("LMSTUDIO_API_BASE", "http://localhost:1234").rstrip("/")
    try:
        with urllib.request.urlopen(f"{base}/v1/models", timeout=1.5) as response:
            return response.status == 200
    except (urllib.error.URLError, TimeoutError, ValueError):
        return False


# Registry of OpenAI-compatible local LLM servers we can talk to. Each entry
# defines the env-var override, default base URL, default model name, and the
# health-probe path. Add more by appending — the dispatch + auto-detect logic
# pick them up automatically.
_LOCAL_PROVIDERS: dict[str, dict] = {
    "llamacpp": {
        "env_base":     "LLAMACPP_API_BASE",
        "default_base": "http://localhost:8080",
        "probe_path":   "/v1/models",
        "default_model": "default",
        "label":        "llama.cpp server",
    },
    "jan": {
        "env_base":     "JAN_API_BASE",
        "default_base": "http://localhost:1337",
        "probe_path":   "/v1/models",
        "default_model": "default",
        "label":        "Jan.ai",
    },
    "gpt4all": {
        "env_base":     "GPT4ALL_API_BASE",
        "default_base": "http://localhost:4891",
        "probe_path":   "/v1/models",
        "default_model": "default",
        "label":        "GPT4All",
    },
    "vllm": {
        "env_base":     "VLLM_API_BASE",
        "default_base": "http://localhost:8000",
        "probe_path":   "/v1/models",
        "default_model": "default",
        "label":        "vLLM",
    },
    "textgen": {
        "env_base":     "TEXTGEN_API_BASE",
        "default_base": "http://localhost:5000",
        "probe_path":   "/v1/models",
        "default_model": "default",
        "label":        "Text-generation-webui",
    },
}


def _local_provider_available(name: str) -> bool:
    """Probe any registered local OpenAI-compatible server."""
    cfg = _LOCAL_PROVIDERS.get(name)
    if not cfg:
        return False
    base = os.getenv(cfg["env_base"], cfg["default_base"]).rstrip("/")
    try:
        with urllib.request.urlopen(f"{base}{cfg['probe_path']}", timeout=1.5) as response:
            return response.status == 200
    except (urllib.error.URLError, TimeoutError, ValueError):
        return False


def _query_loaded_models(base_url: str) -> list[str]:
    """Fetch the list of model ids currently loaded in a local OpenAI-compatible
    server's /v1/models endpoint. Returns [] on any error."""
    import json as _json
    try:
        with urllib.request.urlopen(f"{base_url.rstrip('/')}/v1/models", timeout=2.0) as resp:
            data = _json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, _json.JSONDecodeError, ValueError):
        return []
    items = data.get("data") or []
    return [m.get("id") for m in items if m.get("id")]


def _pick_best_loaded_model(model_ids: list[str]) -> Optional[str]:
    """When a local server has multiple models loaded, prefer ones known to
    handle tool calls reliably. Falls back to the first available.

    Filters out Ollama "*-cloud" variants — they're not actually local and
    defeat the rate-limit-bypass guarantee of using a local server.
    """
    if not model_ids:
        return None
    # Strip cloud-hosted variants (e.g. Ollama's "deepseek-v3.1:671b-cloud").
    # If filtering empties the list, fall back to whatever was there.
    truly_local = [m for m in model_ids if "cloud" not in m.lower()] or model_ids
    # Tool-use friendly model families, ordered by preference.
    preferred_keywords = ["coder", "code", "qwen", "deepseek", "instruct", "chat"]
    for keyword in preferred_keywords:
        for mid in truly_local:
            if keyword in mid.lower():
                return mid
    return truly_local[0]


def _resolve_local_model(provider: str, requested: str) -> str:
    """For local OpenAI-compatible servers, query /v1/models to find what's
    actually loaded and use that. Falls back to the requested name if the
    server has no models loaded or the probe fails."""
    cfg = _LOCAL_PROVIDERS.get(provider) or {
        # Hardcoded entries for ollama/lmstudio (not in _LOCAL_PROVIDERS table)
        "lmstudio": {"env_base": "LMSTUDIO_API_BASE", "default_base": "http://localhost:1234"},
        "ollama":   {"env_base": "OLLAMA_API_BASE",   "default_base": "http://localhost:11434"},
    }.get(provider)
    if not cfg:
        return requested
    base = os.getenv(cfg["env_base"], cfg["default_base"]).rstrip("/")
    loaded = _query_loaded_models(base)
    if not loaded:
        return requested  # server reachable but reports no models — use requested
    # If the requested model is one of the loaded ones, honor the choice.
    bare = requested.split("/", 1)[-1] if "/" in requested else requested
    if bare in loaded:
        return bare
    # Otherwise auto-pick the best loaded model — what the user actually has
    # is what they want to use, regardless of what was passed in.
    picked = _pick_best_loaded_model(loaded)
    return picked or requested


def _setup_local_openai_compat(provider: str, model: str) -> "_ProviderResult":
    """Generic setup for any local OpenAI-compatible server in _LOCAL_PROVIDERS.

    All these servers (llama.cpp, Jan, GPT4All, vLLM, text-gen-webui) speak
    the same OpenAI Chat Completions wire format, so a single helper covers
    them all — they just differ in default port and label.

    The model parameter is treated as a hint — we query /v1/models to use
    whatever the user has actually loaded.
    """
    cfg = _LOCAL_PROVIDERS[provider]
    if not _local_provider_available(provider):
        raise RuntimeError(
            f"{cfg['label']} not reachable at {cfg['default_base']}. "
            f"Start the local server or set {cfg['env_base']} to override."
        )
    set_tracing_disabled(True)
    base_url = os.getenv(cfg["env_base"], cfg["default_base"]).rstrip("/") + "/v1"
    # Strip any provider-prefix the caller might have included (e.g. "vllm/foo")
    bare_model = model.split("/", 1)[-1] if "/" in model else model
    actual_model = _resolve_local_model(provider, bare_model)
    client = AsyncOpenAI(base_url=base_url, api_key="local")
    model_obj = OpenAIChatCompletionsModel(model=actual_model, openai_client=client)
    label = f"Local {cfg['label']} via OpenAI-compatible endpoint"
    if actual_model != bare_model:
        label += f"  (auto-selected loaded model: {actual_model})"
    return None, label, model_obj


@function_tool
def list_files(run_ctx: RunContextWrapper[RepoContext], pattern: str = "**/*.py", limit: int = 200) -> str:
    """List repository files matching a glob pattern."""
    root = run_ctx.context.root
    matches = []
    for p in root.glob(pattern):
        if p.is_file():
            matches.append(str(p.relative_to(root)))
        if len(matches) >= limit:
            break
    return "\n".join(matches) if matches else "(no matches)"


def _scan_file_for_query(p: Path, root: Path, query: str, hits: list, limit: int) -> bool:
    """Append matching lines from *p* to *hits*. Returns True if *limit* reached."""
    try:
        text = p.read_text(encoding="utf-8")
    except Exception:
        return False
    for i, line in enumerate(text.splitlines(), start=1):
        if query.lower() in line.lower():
            hits.append(f"{p.relative_to(root)}:{i}: {line.strip()}")
            if len(hits) >= limit:
                return True
    return False


@function_tool
def search_code(run_ctx: RunContextWrapper[RepoContext], query: str, limit: int = 20) -> str:
    """Search text files in the repository for a query string."""
    root = run_ctx.context.root
    hits: list[str] = []
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        if p.suffix.lower() not in TEXT_EXTENSIONS and p.name not in {"Dockerfile", "Makefile"}:
            continue
        if _scan_file_for_query(p, root, query, hits, limit):
            return "\n".join(hits)
    return "\n".join(hits) if hits else "(no matches)"


@function_tool
def read_file(
    run_ctx: RunContextWrapper[RepoContext],
    path: str,
    start_line: int = 1,
    end_line: int = 250,
) -> str:
    """Read a text file from the repository with line numbers."""
    ctx = run_ctx.context
    target = _safe_path(ctx, path)
    if not target.exists():
        raise FileNotFoundError(path)
    if target.suffix.lower() not in TEXT_EXTENSIONS and target.name not in {"Dockerfile", "Makefile"}:
        raise ValueError("Only text-like source/config files may be read")
    text = target.read_text(encoding="utf-8")
    lines = text.splitlines()
    start = max(1, start_line)
    end = min(len(lines), end_line)
    chunk = lines[start - 1:end]
    numbered = [f"{i}: {line}" for i, line in enumerate(chunk, start=start)]
    return "\n".join(numbered)


@function_tool
def write_file(run_ctx: RunContextWrapper[RepoContext], path: str, content: str) -> str:
    """Write a text file inside the repository root."""
    ctx = run_ctx.context
    target = _safe_path(ctx, path)

    if target.suffix.lower() not in TEXT_EXTENSIONS and target.name not in {"Dockerfile", "Makefile"}:
        raise ValueError("Only text-like source/config files may be written")

    rel = str(target.relative_to(ctx.root))
    if rel not in ctx.changed_files and len(ctx.changed_files) >= ctx.max_files:
        raise ValueError(f"Refusing to touch more than {ctx.max_files} files in one run")

    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")

    if rel not in ctx.changed_files:
        ctx.changed_files.append(rel)

    return f"wrote {rel}"


@function_tool
def git_status(run_ctx: RunContextWrapper[RepoContext]) -> str:
    """Return git status for the target repository."""
    return _run(["git", "status", "--short", "--branch"], run_ctx.context.root)


@function_tool
def git_diff(run_ctx: RunContextWrapper[RepoContext]) -> str:
    """Return git diff for the target repository."""
    return _run(["git", "diff", "--", "."], run_ctx.context.root)


@function_tool
def run_tests(run_ctx: RunContextWrapper[RepoContext]) -> str:
    """Run the configured test command in the repository."""
    cmd = shlex.split(run_ctx.context.test_command)
    return _run(cmd, run_ctx.context.root)


DEFAULT_OPENAI_MODEL      = "gpt-4.1"
DEFAULT_OPENAI_MINI_MODEL = "gpt-4.1-mini"
DEFAULT_ANTHROPIC_MODEL   = "anthropic/claude-sonnet-4-6"


def default_model_for(provider: str) -> str:
    defaults = {
        "openai": DEFAULT_OPENAI_MODEL,
        "anthropic": DEFAULT_ANTHROPIC_MODEL,
        "ollama": "ollama_chat/qwen2.5-coder:7b",
        # LM Studio default — qwen2.5-coder is the best small model for tool
        # use; the user's actual loaded model name overrides this if different.
        "lmstudio": "qwen2.5-coder-7b-instruct",
        "huggingface": "huggingface/meta-llama/Llama-3.3-70B-Instruct",
        "github": "github/Phi-4",
        # OpenRouter routes to many models with a single key. Llama 3.3 70B is
        # free and handles tool calls reliably — much higher TPM allowance
        # than Anthropic / OpenAI free tiers.
        "openrouter": "openrouter/meta-llama/llama-3.3-70b-instruct:free",
        # Local OpenAI-compatible servers — model name comes from whatever the
        # user loaded into that server. "default" works for llama.cpp /
        # text-gen-webui (they accept any model id and use the active model);
        # vLLM / Jan / GPT4All require the actual loaded model name and the
        # user can override via the form.
        "llamacpp": "default",
        "jan":      "default",
        "gpt4all":  "default",
        "vllm":     "default",
        "textgen":  "default",
    }
    return defaults[provider]


def resolve_provider_and_model(provider: str, model_override: Optional[str]) -> Tuple[str, str, str]:
    provider = provider.lower()

    if provider != "auto":
        return provider, model_override or default_model_for(provider), provider

    # Auto-pick: prefer providers with higher TPM headroom first. OpenRouter's
    # free tier is ~7x Anthropic's, so it goes ahead of paid Anthropic/OpenAI
    # only when no other key is supplied. With a key for any provider, we
    # honor the user's explicit choice.
    if os.getenv("OPENAI_API_KEY"):
        return "openai", model_override or default_model_for("openai"), "auto→openai"
    if os.getenv("ANTHROPIC_API_KEY"):
        return "anthropic", model_override or default_model_for("anthropic"), "auto→anthropic"
    if os.getenv("OPENROUTER_API_KEY"):
        return "openrouter", model_override or default_model_for("openrouter"), "auto→openrouter"
    if _ollama_available():
        return "ollama", model_override or default_model_for("ollama"), "auto→ollama"
    if os.getenv("HF_TOKEN"):
        return "huggingface", model_override or default_model_for("huggingface"), "auto→huggingface"
    if os.getenv("GITHUB_API_KEY"):
        return "github", model_override or default_model_for("github"), "auto→github-models"

    raise RuntimeError(
        "No usable model configuration found. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, "
        "OPENROUTER_API_KEY, HF_TOKEN, GITHUB_API_KEY, or run a local Ollama server."
    )


def build_agent(model: str | OpenAIChatCompletionsModel) -> Agent[RepoContext]:
    return Agent[RepoContext](
        name="Issue2PR",
        model=model,
        instructions=(
            "You are a careful software engineer working inside a local git repository.\n"
            "Your job is to turn a single issue description into the smallest safe code change.\n\n"
            "Rules:\n"
            "1. Start by inspecting the repository with git_status, list_files, search_code, and read_file.\n"
            "2. Make the narrowest fix that solves the issue.\n"
            "3. Avoid broad refactors.\n"
            "4. Touch as few files as possible.\n"
            "5. After each meaningful edit, run run_tests.\n"
            "6. If tests fail, inspect, fix, and run tests again.\n"
            "7. Never invent files or frameworks unless clearly required.\n"
            "8. Prefer minimal diffs and readable code.\n"
            "9. At the end, output exactly these sections:\n"
            "SUMMARY\nCHANGED_FILES\nTEST_RESULTS\nRISKS\nSUGGESTED_COMMIT_MESSAGE\nSUGGESTED_PR_TITLE\nSUGGESTED_PR_BODY\n"
        ),
        tools=[
            list_files,
            search_code,
            read_file,
            write_file,
            git_status,
            git_diff,
            run_tests,
        ],
    )


_ProviderResult = Tuple[Optional[RunConfig], str, "str | OpenAIChatCompletionsModel"]


def _setup_openai(model: str) -> _ProviderResult:
    if not os.getenv("OPENAI_API_KEY"):
        raise RuntimeError("OPENAI_API_KEY is required when provider resolves to openai")
    set_tracing_disabled(False)
    return None, "OpenAI default provider", model


def _setup_anthropic(model: str) -> _ProviderResult:
    if not os.getenv("ANTHROPIC_API_KEY"):
        raise RuntimeError("ANTHROPIC_API_KEY is required when provider resolves to anthropic")
    if not os.getenv("OPENAI_API_KEY"):
        set_tracing_disabled(True)
    return RunConfig(model_provider=LitellmProvider()), "Anthropic via LiteLLM", model


def _setup_ollama(model: str) -> _ProviderResult:
    if not _ollama_available():
        raise RuntimeError(
            "Ollama server not reachable. Start Ollama locally and ensure "
            "http://localhost:11434 is available, or set OLLAMA_API_BASE to your server."
        )
    set_tracing_disabled(True)
    base_url = os.getenv("OLLAMA_API_BASE", "http://localhost:11434").rstrip("/") + "/v1"
    ollama_model_hint = model.removeprefix("ollama_chat/").removeprefix("ollama/")
    # Auto-detect installed models — if the requested model isn't pulled,
    # pick the best from what the user actually has installed.
    actual_model = _resolve_local_model("ollama", ollama_model_hint)
    client = AsyncOpenAI(base_url=base_url, api_key="ollama")
    model_obj = OpenAIChatCompletionsModel(model=actual_model, openai_client=client)
    label = "Local Ollama via OpenAI-compatible endpoint"
    if actual_model != ollama_model_hint:
        label += f"  (auto-selected installed model: {actual_model})"
    return None, label, model_obj


def _setup_lmstudio(model: str) -> _ProviderResult:
    """Run against a local LM Studio server (OpenAI-compatible at :1234).

    The model parameter is treated as a hint — we query /v1/models to find
    what's actually loaded in LM Studio and use that. This way the user can
    load any model (Ministral 3B, Qwen, Llama, anything from
    https://lmstudio.ai/models/) and the agent uses whatever's running, no
    config required.
    """
    if not _lmstudio_available():
        raise RuntimeError(
            "LM Studio server not reachable. In LM Studio, click the 'Local Server' "
            "tab → 'Start Server', or set LMSTUDIO_API_BASE."
        )
    set_tracing_disabled(True)
    base_root = os.getenv("LMSTUDIO_API_BASE", "http://localhost:1234").rstrip("/")
    base_url  = f"{base_root}/v1"
    lm_model_hint = model.removeprefix("lmstudio/").removeprefix("lm_studio/")
    # Auto-detect whatever model is loaded in the LM Studio server.
    actual_model = _resolve_local_model("lmstudio", lm_model_hint)
    client = AsyncOpenAI(base_url=base_url, api_key="lm-studio")
    model_obj = OpenAIChatCompletionsModel(model=actual_model, openai_client=client)
    label = "Local LM Studio via OpenAI-compatible endpoint"
    if actual_model != lm_model_hint:
        label += f"  (auto-selected loaded model: {actual_model})"
    return None, label, model_obj


def _setup_litellm(provider: str, env_var: str, label: str, model: str) -> _ProviderResult:
    if not os.getenv(env_var):
        raise RuntimeError(f"{env_var} is required when provider resolves to {provider}")
    if not os.getenv("OPENAI_API_KEY"):
        set_tracing_disabled(True)
    return RunConfig(model_provider=LitellmProvider()), label, model


def build_run_config(provider: str, model: str) -> _ProviderResult:
    provider = provider.lower()
    dispatch = {
        "openai":       lambda m: _setup_openai(m),
        "anthropic":    lambda m: _setup_anthropic(m),
        "ollama":       lambda m: _setup_ollama(m),
        "lmstudio":     lambda m: _setup_lmstudio(m),
        "huggingface":  lambda m: _setup_litellm("huggingface", "HF_TOKEN", "Hugging Face via LiteLLM", m),
        "github":       lambda m: _setup_litellm("github", "GITHUB_API_KEY", "GitHub Models via LiteLLM", m),
        "openrouter":   lambda m: _setup_litellm("openrouter", "OPENROUTER_API_KEY", "OpenRouter via LiteLLM", m),
        # Bulk-register every entry in _LOCAL_PROVIDERS — they all share the
        # same OpenAI-compatible setup, so one helper covers all of them.
        **{p: (lambda m, _p=p: _setup_local_openai_compat(_p, m)) for p in _LOCAL_PROVIDERS},
    }
    setup = dispatch.get(provider)
    if setup is None:
        raise ValueError(f"Unsupported provider: {provider}")
    return setup(model)


# ---------------------------------------------------------------------------
# Auditor — pre-flight token budget check
# ---------------------------------------------------------------------------

# Known TPM limits per provider / model / tier.
# Prices are per million tokens (input / output) as of April 2026.
# Verify current prices at the URLs in _PRICING_URLS before making spending decisions.
PROVIDER_CATALOGUE: dict[str, list[dict]] = {
    "anthropic": [
        {
            "model": "anthropic/claude-haiku-4-5-20251001",
            "label": "Claude Haiku 4.5  (fast, cheap)",
            "tiers": {"free": 50_000, "build": 200_000, "scale": 1_000_000},
            "price": {"input": 0.80, "output": 4.00},
        },
        {
            "model": DEFAULT_ANTHROPIC_MODEL,
            "label": "Claude Sonnet 4   (powerful)",
            "tiers": {"free": 30_000, "build": 100_000, "scale": 400_000},
            "price": {"input": 3.00, "output": 15.00},
        },
    ],
    "openai": [
        {
            "model": DEFAULT_OPENAI_MINI_MODEL,
            "label": "gpt-4.1-mini      (fast, cheap)",
            "tiers": {"tier1": 2_000_000, "tier2": 4_000_000},
            "price": {"input": 0.40, "output": 1.60},
        },
        {
            "model": DEFAULT_OPENAI_MODEL,
            "label": "gpt-4.1           (powerful)",
            "tiers": {"tier1": 800_000, "tier2": 2_000_000},
            "price": {"input": 2.00, "output": 8.00},
        },
    ],
}

_PRICING_URLS: dict[str, str] = {
    "anthropic": "https://www.anthropic.com/pricing",
    "openai":    "https://openai.com/api/pricing/",
}

# LiteLLM maintains a machine-readable pricing JSON we can fetch at runtime.
_LITELLM_PRICES_URL = (
    "https://raw.githubusercontent.com/BerriAI/litellm/main/"
    "model_prices_and_context_window.json"
)
# Maps our internal model strings to the keys used in that JSON file.
_LITELLM_KEY_MAP: dict[str, str] = {
    "anthropic/claude-haiku-4-5-20251001": "claude-haiku-4-5-20251001",
    "anthropic/claude-sonnet-4-6":         "claude-sonnet-4-6",
    "anthropic/claude-opus-4-7":           "claude-opus-4-7",
    DEFAULT_OPENAI_MINI_MODEL:                        DEFAULT_OPENAI_MINI_MODEL,
    DEFAULT_OPENAI_MODEL:                  DEFAULT_OPENAI_MODEL,
}

# Tokens generated per minute across a typical agent run (conservative estimate).
# We assume a run takes ~2 min; total_tokens / 2 ≈ effective burst TPM.
_RUN_DURATION_MINUTES = 2
# Tokens added to every request beyond repo content:
#   system prompt (~500) + 7 tool schemas (~350 each) + issue text buffer (~300)
_PROMPT_OVERHEAD_TOKENS = 3_300
# Default agent turn budget. Overridable via --max-turns. 12 was too low for
# anything but trivial fixes (the agent spends turns exploring before editing);
# 25 handles the vast majority of issues without runaway loops.
_MAX_TURNS = 25


def adaptive_max_turns(file_count: int) -> int:
    """Pick a turn budget proportional to repo size. The agent needs more turns
    to explore larger repos; small ones converge quickly.
    """
    if file_count <= 10:
        return 15
    if file_count <= 50:
        return 25
    if file_count <= 200:
        return 35
    return 45


def _audit_repo(repo_path: Path) -> tuple[int, int, int]:
    """Scan repo text files. Returns (file_count, total_chars, estimated_run_tokens).

    The estimate accounts for:
      - The full context being resent on every turn (context accumulation)
      - System prompt + tool-schema overhead on every request
      - Adaptive turn budget based on repo size (small repos converge faster)
    """
    total_chars = 0
    file_count = 0
    for p in repo_path.rglob("*"):
        if not p.is_file():
            continue
        if p.suffix.lower() not in TEXT_EXTENSIONS and p.name not in {"Dockerfile", "Makefile"}:
            continue
        try:
            total_chars += len(p.read_text(encoding="utf-8", errors="ignore"))
            file_count += 1
        except OSError:
            pass
    # Per-request token cost = repo content (growing context) + fixed overhead.
    # Context roughly doubles mid-run, so use 1.5× repo tokens as the average.
    repo_tokens = int(total_chars / 4)
    per_request = int(repo_tokens * 1.5) + _PROMPT_OVERHEAD_TOKENS
    # Use adaptive turn budget — the actual run will use this same number, so
    # the audit estimate stays truthful instead of always projecting 25 turns.
    estimated_tokens = per_request * adaptive_max_turns(file_count)
    return file_count, total_chars, estimated_tokens


def _fetch_live_prices(console: Console) -> dict[str, dict]:
    """
    Fetch current per-token prices from LiteLLM's public pricing JSON.
    Returns a mapping of our model strings → {"input": $/MTok, "output": $/MTok}.
    Returns an empty dict on any network or parse failure (caller falls back to
    the hardcoded prices stored in PROVIDER_CATALOGUE).
    """
    import json as _json

    console.print("  [dim]Fetching live pricing data from LiteLLM…[/dim]", end="")
    try:
        with urllib.request.urlopen(_LITELLM_PRICES_URL, timeout=6) as resp:
            data: dict = _json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        console.print(f" [dim yellow]failed ({exc}); using built-in prices.[/dim yellow]")
        return {}

    live: dict[str, dict] = {}
    for our_key, litellm_key in _LITELLM_KEY_MAP.items():
        # LiteLLM stores Anthropic models both with and without the provider prefix.
        entry = data.get(litellm_key) or data.get(f"anthropic/{litellm_key}")
        if not entry:
            continue
        inp = entry.get("input_cost_per_token") or 0
        out = entry.get("output_cost_per_token") or 0
        if inp > 0 and out > 0:
            live[our_key] = {
                "input":  round(inp * 1_000_000, 4),
                "output": round(out * 1_000_000, 4),
            }

    console.print(f" [dim]got prices for {len(live)}/{len(_LITELLM_KEY_MAP)} models.[/dim]")
    return live


def _model_price(model: str, live_prices: dict[str, dict]) -> dict:
    """Return the live price for a model, falling back to the hardcoded catalogue value."""
    if model in live_prices:
        return live_prices[model]
    for entries in PROVIDER_CATALOGUE.values():
        for e in entries:
            if e["model"] == model:
                return e["price"]
    return {"input": 0.0, "output": 0.0}


def _ask_selected_providers() -> tuple[bool, bool]:
    """Ask user which cloud providers they have and return (has_anthropic, has_openai)."""
    from rich.prompt import Prompt
    has_anthropic = Prompt.ask("  Anthropic?", choices=["y", "n"], default="n") == "y"
    has_openai    = Prompt.ask("  OpenAI?",    choices=["y", "n"], default="n") == "y"
    return has_anthropic, has_openai


def _build_viability_table(effective_tpm: int, has_anthropic: bool, has_openai: bool) -> tuple[list[dict], object]:
    """Build the rich viability table and return (viable_options, table)."""
    from rich.prompt import Prompt
    from rich.table import Table
    from rich import box

    viable: list[dict] = []
    table = Table(title="Model Viability", box=box.SIMPLE_HEAD, show_lines=True)
    table.add_column("Provider",  style="cyan",   width=12)
    table.add_column("Model",     style="yellow",  width=42)
    table.add_column("Your tier", style="white",   width=10)
    table.add_column("TPM limit", style="white",   width=12, justify="right")
    table.add_column("Status",    style="white",   width=10)

    for provider, entries in PROVIDER_CATALOGUE.items():
        if (provider == "anthropic" and not has_anthropic) or (provider == "openai" and not has_openai):
            continue
        tier_choices = list(next(iter(entries))["tiers"].keys())
        tier = Prompt.ask(f"  Your {provider} tier", choices=tier_choices, default=tier_choices[0])
        for entry in entries:
            tpm    = entry["tiers"][tier]
            ok     = effective_tpm <= tpm
            status = "[green]✔ viable[/green]" if ok else "[red]✘ too large[/red]"
            table.add_row(provider, entry["label"], tier, f"{tpm:,}", status)
            if ok:
                viable.append({"provider": provider, "model": entry["model"],
                                "label": entry["label"], "tpm": tpm})
    return viable, table


def _pick_best(viable: list[dict]) -> dict:
    """Return user-selected model from viable list (default: highest TPM)."""
    from rich.prompt import Prompt
    viable.sort(key=lambda x: x["tpm"], reverse=True)
    best = viable[0]
    if len(viable) > 1:
        idx = Prompt.ask(
            "Use recommended or pick another?",
            choices=[str(i + 1) for i in range(len(viable))],
            default="1",
        )
        best = viable[int(idx) - 1]
    return best


def run_auditor(repo_path: Path, console: Console) -> tuple[str, str, str] | None:
    """
    Pre-flight check. Estimates token budget, asks the user which providers
    they have, and returns (provider, model, api_key) for a viable option.
    Returns None if the user decides to abort.
    """
    from rich.prompt import Prompt

    console.rule("[bold magenta]Auditor — Pre-flight Token Check[/bold magenta]")

    file_count, total_chars, estimated_tokens = _audit_repo(repo_path)
    effective_tpm = estimated_tokens // _RUN_DURATION_MINUTES

    console.print(f"  Repo text files : [cyan]{file_count}[/cyan]")
    console.print(f"  Total characters: [cyan]{total_chars:,}[/cyan]")
    console.print(f"  Estimated tokens: [cyan]{estimated_tokens:,}[/cyan]  "
                  f"(≈ {effective_tpm:,} TPM assuming a {_RUN_DURATION_MINUTES}-min run)\n")

    console.print("[bold]Which cloud providers do you have API access to?[/bold]")
    has_anthropic, has_openai = _ask_selected_providers()

    if not has_anthropic and not has_openai:
        console.print("[yellow]No cloud providers selected — skipping auditor.[/yellow]\n")
        return None

    viable, table = _build_viability_table(effective_tpm, has_anthropic, has_openai)
    console.print(table)

    if not viable:
        console.print(
            "[bold red]✘ This repository is too large for all of your available model tiers.[/bold red]\n"
            f"  Estimated burst TPM needed : [red]{effective_tpm:,}[/red]\n"
            "  Options:\n"
            "    • Use a smaller / more focused repository\n"
            "    • Upgrade to a higher API tier\n"
            "    • Point --repo at a subdirectory instead of the whole repo\n"
        )
        return None

    best = _pick_best(viable)
    console.print(f"[bold green]✔ Recommended model:[/bold green] {best['label']}  "
                  f"(provider: {best['provider']}, TPM limit: {best['tpm']:,})\n")

    api_key = Prompt.ask(f"Enter your {best['provider'].capitalize()} API key", password=True)
    console.print()
    return best["provider"], best["model"], api_key


# ---------------------------------------------------------------------------

_RAW_TOOL_CALL_RE = re.compile(
    r'\{"name":\s*"(?:list_files|read_file|write_file|git_status|git_diff|run_tests|search_code)"'
)

# "Intent-without-action" patterns: small local models often produce a plan
# ("Let's modify X", "Proposed Fix:", "I'll update Y") without ever invoking
# the write_file tool. If the output is full of these but ctx.changed_files
# is empty, the model just talked — it didn't fix anything.
_INTENT_VERB = r"(?:modify|change|fix|update|create|add|edit|write|make|adjust|implement|apply|propose)"
_INTENT_PRONOUN = r"(?:let'?s|let me|i(?:'?ll|'?m going to|\s+will|\s+propose|\s+suggest))"
_INTENT_RE = re.compile(
    rf"\b{_INTENT_PRONOUN}\s+(?:\w+\s+){{0,3}}{_INTENT_VERB}",
    re.IGNORECASE,
)
# Headings that small models love to emit instead of doing the work.
_PROPOSAL_HEADING_RE = re.compile(
    r"^\s*#+\s*(proposed\s+fix|suggested\s+(?:change|fix|edit)|hypothesis|next\s+steps)",
    re.IGNORECASE | re.MULTILINE,
)


def _run_failed(result, ctx: RepoContext) -> bool:
    """Return True if the agent produced no useful output, hallucinated tool calls as text,
    or described changes without actually writing any files."""
    if not result.final_output:
        return True
    if _RAW_TOOL_CALL_RE.search(result.final_output):
        return True
    out = result.final_output
    if not ctx.changed_files and "CHANGED_FILES" in out:
        return True
    # Narrative-only output: model talks about a fix but never wrote one.
    # Two signals make this more confident than either alone:
    #   - "Let's modify X" / "I'll fix Y" intent phrasing, OR
    #   - "## Proposed Fix" / "## Hypothesis" plan-style headings
    # AND no files were actually touched.
    if not ctx.changed_files and (_INTENT_RE.search(out) or _PROPOSAL_HEADING_RE.search(out)):
        return True
    return False


def _prompt_cloud_fallback(console: Console) -> tuple[str, str, str] | None:
    """Interactively ask the user for a cloud provider and API key. Returns (provider, model, key) or None."""
    from rich.prompt import Prompt

    console.print("\n[bold yellow]⚠  Local model did not execute tools reliably.[/bold yellow]")
    choice = Prompt.ask(
        "Retry with a cloud provider?",
        choices=["openai", "anthropic", "no"],
        default="no",
    )
    if choice == "no":
        return None

    if choice == "openai":
        model_str = Prompt.ask("Model", default=DEFAULT_OPENAI_MODEL)
        key = Prompt.ask("OpenAI API key", password=True)
        return "openai", model_str, key

    model_str = Prompt.ask("Model", default=DEFAULT_ANTHROPIC_MODEL)
    key = Prompt.ask("Anthropic API key", password=True)
    return "anthropic", model_str, key


def _resolve_with_audit(args: argparse.Namespace, repo_path: Path) -> tuple[str, str, str] | tuple[None, None, None]:
    """Run optional auditor and return (provider, model, provider_label), or (None,None,None) to abort."""
    audit_override: tuple[str, str, str] | None = None
    if args.audit:
        audit_override = run_auditor(repo_path, console)
        if audit_override is None and args.provider in ("openai", "anthropic"):
            console.print("[yellow]Auditor aborted. Exiting.[/yellow]")
            return None, None, None

    provider = audit_override[0] if audit_override else args.provider
    model_arg = audit_override[1] if audit_override else args.model
    resolved_provider, model, provider_label = resolve_provider_and_model(provider, model_arg)

    if audit_override:
        env_key = "OPENAI_API_KEY" if audit_override[0] == "openai" else "ANTHROPIC_API_KEY"
        os.environ[env_key] = audit_override[2]

    return resolved_provider, model, provider_label


def _estimate_cost(tokens: int, price: dict) -> float:
    """Rough USD cost estimate: input tokens + 20 % output tokens."""
    output_tokens = int(tokens * 0.20)
    return (tokens / 1_000_000) * price["input"] + (output_tokens / 1_000_000) * price["output"]


def _viable_alternatives(
    effective_tpm: int,
    estimated_tokens: int,
    live_prices: dict[str, dict],
) -> list[dict]:
    """Return all catalogue entries whose highest tier can serve the estimated TPM."""
    results = []
    for provider, entries in PROVIDER_CATALOGUE.items():
        for entry in entries:
            max_tpm = max(entry["tiers"].values())
            if max_tpm < effective_tpm:
                continue
            min_ok_tier = min(
                (t for t, tpm in entry["tiers"].items() if tpm >= effective_tpm),
                key=lambda t, tiers=entry["tiers"]: tiers[t],
            )
            results.append({
                "provider": provider,
                "model":    entry["model"],
                "label":    entry["label"].strip(),
                "min_tier": min_ok_tier,
                "min_tpm":  entry["tiers"][min_ok_tier],
                "cost":     _estimate_cost(
                    estimated_tokens,
                    _model_price(entry["model"], live_prices),
                ),
            })
    results.sort(key=lambda x: x["cost"])
    return results


def _ask_alternative(
    alternatives: list[dict],
    current_provider: str,
    current_model: str,
    current_cost: Optional[float],
    console: Console,
) -> tuple[str, str] | None:
    """
    Show alternatives table and ask the user to continue / switch / halt.
    Returns (provider, model) to use, or None if the user chose to halt.
    """
    from rich.prompt import Prompt
    from rich.table import Table
    from rich import box

    if alternatives:
        table = Table(
            title="Models that can handle this repository",
            box=box.SIMPLE_HEAD, show_lines=True,
        )
        table.add_column("#",               style="dim",    width=4)
        table.add_column("Provider",        style="cyan",   width=12)
        table.add_column("Model",           style="yellow", width=34)
        table.add_column("Min tier needed", width=15)
        table.add_column("TPM limit",       justify="right", width=12)
        table.add_column("Est. cost (USD)", justify="right", style="green", width=16)
        for i, alt in enumerate(alternatives, 1):
            table.add_row(
                str(i), alt["provider"], alt["label"],
                alt["min_tier"], f"{alt['min_tpm']:,}", f"${alt['cost']:.4f}",
            )
        console.print(table)
    else:
        console.print("\n[bold red]No catalogue model can handle this repo on any known tier.[/bold red]")

    if current_cost is not None:
        console.print(
            f"  Estimated cost to continue with [bold]current[/bold] model"
            f" anyway: [bold yellow]${current_cost:.4f} USD[/bold yellow]"
        )

    console.print("\n  [dim]Prices as of April 2026 — verify before committing:[/dim]")
    for p, url in _PRICING_URLS.items():
        console.print(f"    {p}: {url}")
    console.print()

    choices = [str(i) for i in range(1, len(alternatives) + 1)] + ["current", "halt"]
    choice = Prompt.ask(
        "Switch to a viable model [#], keep [bold]current[/bold] model, or [bold]halt[/bold]?",
        choices=choices,
        default="current",
    )

    if choice == "halt":
        console.print("[red]Analysis halted by user.[/red]")
        return None

    if choice == "current":
        return current_provider, current_model

    selected = alternatives[int(choice) - 1]
    console.print(f"\n[green]Switching to:[/green] {selected['label']}  "
                  f"(provider: {selected['provider']}, est. cost: ${selected['cost']:.4f})")

    if selected["provider"] != current_provider:
        api_key = Prompt.ask(
            f"Enter your {selected['provider'].capitalize()} API key", password=True
        )
        env_key = "OPENAI_API_KEY" if selected["provider"] == "openai" else "ANTHROPIC_API_KEY"
        os.environ[env_key] = api_key

    return selected["provider"], selected["model"]


def _preflight_audit(
    repo_path: Path,
    provider: str,
    model: str,
    console: Console,
    no_fallback: bool = False,
) -> tuple[str, str] | None:
    """
    Pre-flight token audit.  Always prints estimates.
    When over the free-tier limit:
      - non-interactive (web) mode: logs a warning and continues.
      - interactive (CLI) mode: shows viable alternatives with cost estimates
        and lets the user switch model, continue anyway, or halt (returns None).
    Returns (provider, model) to use — possibly changed by the user — or None to abort.
    """
    file_count, total_chars, estimated_tokens = _audit_repo(repo_path)
    effective_tpm = max(1, estimated_tokens // _RUN_DURATION_MINUTES)

    console.print("\n[bold magenta]─── Pre-flight audit ───────────────────────────────────[/bold magenta]")
    console.print(f"  Repo text files  : [cyan]{file_count}[/cyan]")
    console.print(f"  Total chars      : [cyan]{total_chars:,}[/cyan]")
    console.print(f"  Estimated tokens : [cyan]{estimated_tokens:,}[/cyan]"
                  f"  (≈ [cyan]{effective_tpm:,}[/cyan] TPM over a {_RUN_DURATION_MINUTES}-min run)")

    live_prices = _fetch_live_prices(console)

    entries = PROVIDER_CATALOGUE.get(provider, [])
    match = next((e for e in entries if e["model"] == model), None)
    over_limit = False
    current_cost: Optional[float] = None

    if match:
        min_tpm = min(match["tiers"].values())
        current_cost = _estimate_cost(estimated_tokens, _model_price(model, live_prices))
        if effective_tpm > min_tpm:
            over_limit = True
            console.print(
                f"\n  [bold yellow]⚠  WARNING:[/bold yellow] Estimated burst TPM"
                f" ([yellow]{effective_tpm:,}[/yellow]) exceeds the free-tier limit"
                f" for [cyan]{match['label'].strip()}[/cyan] ([yellow]{min_tpm:,}[/yellow] TPM)."
            )
        else:
            console.print(
                f"\n  [green]✔ Looks viable[/green] — estimated TPM is within the"
                f" free-tier limit of [cyan]{min_tpm:,}[/cyan]."
                f"  Est. cost: [green]${current_cost:.4f} USD[/green]."
            )

    console.print("[bold magenta]────────────────────────────────────────────────────────[/bold magenta]\n")

    if not over_limit:
        return provider, model

    # Over the limit — find alternatives.
    alternatives = _viable_alternatives(effective_tpm, estimated_tokens, live_prices)

    if no_fallback:
        # Web / non-interactive: just list alternatives and continue.
        if alternatives:
            console.print("  [dim]Viable alternatives (re-run with one of these to avoid rate limits):[/dim]")
            for alt in alternatives:
                console.print(
                    f"    • {alt['provider']} / {alt['label']}"
                    f"  (min tier: {alt['min_tier']}, est. cost: ${alt['cost']:.4f})"
                )
        console.print("  [yellow]Continuing with original model in non-interactive mode.[/yellow]\n")
        return provider, model

    return _ask_alternative(alternatives, provider, model, current_cost, console)


def _build_prompt(repo_name: str, issue_text: str, max_files: int) -> str:
    return f"""
Repository name: {repo_name}

Issue to solve:
{issue_text}

Execution constraints:
- Work only inside the repository root.
- Make the smallest safe fix.
- Run tests before finishing.
- Do not modify more than {max_files} files.
- Return the final answer in the required section format.
""".strip()


def _retry_after(exc: Exception) -> int | None:
    """Parse seconds-to-wait from a rate-limit error, if the provider includes it."""
    msg = str(exc)
    # "retry after X seconds" / "retry-after: X"
    m = re.search(r"retry.{0,15}after\D*(\d+)", msg, re.IGNORECASE)
    if m:
        return int(m.group(1)) + 2
    # "Please try again in Xs" (Anthropic format)
    m = re.search(r"try again in\D*(\d+(?:\.\d+)?)\s*s", msg, re.IGNORECASE)
    if m:
        return int(float(m.group(1))) + 2
    return None


def _run_agent(agent, prompt: str, ctx: RepoContext, run_config, base_delay: int = 60, max_retries: int = 3, max_turns: int = _MAX_TURNS, known_tpm_overload: bool = False):
    # Never wait less than 60 s — the free-tier TPM window is 1 minute.
    min_wait = 60
    for attempt in range(max_retries + 1):
        try:
            return Runner.run_sync(agent, prompt, context=ctx, run_config=run_config, max_turns=max_turns)
        except Exception as exc:
            msg = str(exc)
            is_rate_limit = (
                "RateLimitError" in type(exc).__name__
                or "rate_limit" in msg.lower()
                or "429" in msg
            )
            # Fast-halt: when the auditor already knows the user's tier can't
            # sustain the burst, retrying just burns 60s for a guaranteed
            # second 429. Bail immediately with a marker the UI consumes.
            if is_rate_limit and known_tpm_overload:
                console.print(
                    "\n[bold red]Rate limit hit — and the auditor already flagged this as unsustainable.[/bold red]\n"
                    "[yellow]Skipping retry.[/yellow] Pick a higher-tier key, switch to a model with higher TPM, "
                    "or narrow scope from the audit step.\n"
                )
                console.print("OCTAGIT_TIER_OVERLOAD")
                raise
            if not is_rate_limit or attempt == max_retries:
                raise
            parsed = _retry_after(exc)
            wait = parsed if parsed is not None else max(min_wait, base_delay * (2 ** attempt))
            console.print(
                f"\n[yellow]Rate limit hit — waiting {wait}s before retry "
                f"(attempt {attempt + 1}/{max_retries - 1})…[/yellow]"
            )
            time.sleep(wait)
    raise RuntimeError("unreachable")


_RATE_LIMIT_LIMIT_RE = re.compile(r"rate limit of ([\d,]+)\s+(?:input\s+)?tokens?", re.IGNORECASE)


def _handle_fallback_rate_limit(exc: Exception, fallback_model: str, console: Console):
    """Parse a 429 from the fallback retry, print a clean message, emit a UI
    marker, and return None so the caller can short-circuit instead of letting
    the traceback escape to the user."""
    msg = str(exc)
    m = _RATE_LIMIT_LIMIT_RE.search(msg)
    detected_limit = m.group(1).replace(",", "") if m else None
    console.print(
        f"\n[bold red]Fallback rate-limited.[/bold red]  "
        f"[cyan]{fallback_model}[/cyan] hit your organisation's TPM ceiling on the first request.\n"
    )
    if detected_limit:
        console.print(
            f"  [yellow]Detected tier limit:[/yellow] {int(detected_limit):,} input TPM.\n"
            f"  This run needs more headroom. Options:\n"
            f"    • Switch to a higher-tier API key on this provider\n"
            f"    • Pick a model with a larger TPM budget (e.g. Haiku is cheaper but rate-limited too)\n"
            f"    • Narrow scope from the audit step (paste a smaller section)\n"
        )
    else:
        console.print(
            "  Pick a model with a higher TPM budget, upgrade your tier, or narrow the analysis scope.\n"
        )
    # Marker so the web UI can surface the upgrade panel instead of a stack trace.
    console.print("OCTAGIT_TIER_OVERLOAD")


def _walk_fallback_chain(
    chain: list[dict],
    prompt: str,
    ctx: RepoContext,
    console: Console,
    failures: Optional[list[dict]] = None,
    *,
    max_turns: int = _MAX_TURNS,
    max_retries: int = 0,
    base_delay: int = 60,
    reason: str = "primary failed",
):
    """Try each (provider, model) hop in the chain until one returns a non-
    failed result. Returns the successful result, or None if every hop failed.

    Used for both rate-limit/context errors AND for hallucination (where the
    primary model returned text-only output without invoking tools). Each hop
    starts with a clean ctx.changed_files so a partial bad edit doesn't leak.

    The optional ``failures`` list is appended to in-place so the caller can
    build a recovery recommendation when every hop fails.
    """
    if failures is None:
        failures = []
    if not chain:
        return None
    console.print(
        f"\n[yellow]{reason} — walking {len(chain)}-entry fallback chain…[/yellow]"
    )
    for i, hop in enumerate(chain, 1):
        hop_provider = hop["provider"]
        hop_model    = hop["model"]
        console.print(
            f"  [cyan]→ hop {i}/{len(chain)}:[/cyan] {hop_provider} / {hop_model}"
        )
        try:
            hop_run_config, hop_label, hop_agent_model = build_run_config(hop_provider, hop_model)
        except Exception as build_exc:
            console.print(f"    [red]skip:[/red] {build_exc}")
            failures.append({"provider": hop_provider, "model": hop_model,
                             "reason": "setup-failed", "detail": str(build_exc)})
            continue
        ctx.changed_files.clear()
        # Per-hop timeout: local models with huge prompts can hang indefinitely
        # (the 7B qwen chewing through a 1.7M-token repo context is a real case
        # we hit). Run the agent in a thread and bail after HOP_TIMEOUT seconds
        # so the chain keeps moving and the user sees the recovery panel.
        from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutTimeout
        # Cloud hops: 60s is plenty for a first response. Local hops: 120s —
        # a 7B model on a laptop can take ~30-60s just to warm up the KV cache.
        HOP_TIMEOUT = 120 if hop_provider in {
            "ollama", "lmstudio", "llamacpp", "jan", "gpt4all", "vllm", "textgen",
        } else 60
        _hop_ex = ThreadPoolExecutor(max_workers=1)
        _hop_future = _hop_ex.submit(
            _run_agent,
            build_agent(hop_agent_model), prompt, ctx, hop_run_config,
            base_delay, max_retries, max_turns, False,
        )
        try:
            result = _hop_future.result(timeout=HOP_TIMEOUT)
        except FutTimeout:
            console.print(f"    [red]timed out after {HOP_TIMEOUT}s;[/red] trying next hop")
            # LiteLLM's background logging worker may be mid-request inside the
            # abandoned thread; suppress its "Task was destroyed" warning so
            # the output stays readable.
            import warnings, logging
            warnings.filterwarnings("ignore", message=".*Task was destroyed.*")
            logging.getLogger("asyncio").setLevel(logging.CRITICAL)
            failures.append({"provider": hop_provider, "model": hop_model,
                             "reason": "timeout",
                             "detail": f"hop exceeded {HOP_TIMEOUT}s wall time"})
            # Thread can't be force-killed in Python; abandon it. The executor
            # shuts down in the background — not ideal but acceptable for a
            # short-lived CLI subprocess.
            _hop_ex.shutdown(wait=False)
            continue
        except Exception as hop_exc:
            _hop_ex.shutdown(wait=False)
            name = type(hop_exc).__name__
            raw  = str(hop_exc)
            msg  = raw.lower()
            # Show a trimmed-but-real first line of the actual provider error
            # so the user can distinguish rate-limit from auth / credit /
            # wrong-model errors instead of blindly trusting our classifier.
            short = raw.splitlines()[0][:240] if raw else ""
            if "RateLimitError" in name or "rate_limit" in msg or " 429" in msg:
                console.print(f"    [red]rate-limited:[/red] {short}")
                failures.append({"provider": hop_provider, "model": hop_model,
                                 "reason": "rate-limited", "detail": raw[:400]})
                continue
            if "ContextWindowExceededError" in name or "context window" in msg:
                console.print(f"    [red]context window too small:[/red] {short}")
                failures.append({"provider": hop_provider, "model": hop_model,
                                 "reason": "context-too-small", "detail": raw[:400]})
                continue
            if "AuthenticationError" in name or " 401" in msg or "invalid api key" in msg:
                console.print(f"    [red]bad credentials:[/red] {short}")
                failures.append({"provider": hop_provider, "model": hop_model,
                                 "reason": "auth", "detail": raw[:400]})
                continue
            if "credit balance" in msg or "insufficient" in msg:
                console.print(f"    [red]billing / credits:[/red] {short}")
                failures.append({"provider": hop_provider, "model": hop_model,
                                 "reason": "billing", "detail": raw[:400]})
                continue
            if "NotFoundError" in name or "model_not_found" in msg or " 404" in msg:
                console.print(f"    [red]model not found:[/red] {short}")
                failures.append({"provider": hop_provider, "model": hop_model,
                                 "reason": "bad-model", "detail": raw[:400]})
                continue
            # Non-recoverable error from this hop — log and try next anyway.
            console.print(f"    [red]hop error ({name}):[/red] {short}")
            failures.append({"provider": hop_provider, "model": hop_model,
                             "reason": "error", "detail": str(hop_exc)[:200]})
            continue
        # Hop returned — clean up the thread pool, then check if it was useful.
        _hop_ex.shutdown(wait=False)
        if _run_failed(result, ctx):
            console.print(f"    [yellow]model hallucinated tool calls;[/yellow] trying next hop")
            failures.append({"provider": hop_provider, "model": hop_model,
                             "reason": "hallucinated"})
            continue
        console.print(f"  [green]✔ {hop_provider} succeeded.[/green]\n")
        console.print("OCTAGIT_AUTO_SWITCHED")  # UI hook
        return result
    console.print("[red]All fallback hops exhausted.[/red]\n")
    return None


def _maybe_retry_with_fallback(
    result,
    ctx: RepoContext,
    prompt: str,
    console: Console,
    no_fallback: bool = False,
    fallback_provider: Optional[str] = None,
    fallback_model: Optional[str] = None,
    fallback_key: Optional[str] = None,
    max_turns: int = _MAX_TURNS,
    max_retries: int = 3,
    known_tpm_overload: bool = False,
    fallback_chain: Optional[list[dict]] = None,
):
    if not _run_failed(result, ctx):
        return result

    # Non-interactive auto-escalation (web mode with pre-configured fallback)
    if fallback_provider and fallback_model and fallback_key:
        console.print(
            "\n[bold yellow]⚠  Local model did not execute tools reliably.[/bold yellow]"
            f"  Auto-escalating to [cyan]{fallback_provider}[/cyan] / [cyan]{fallback_model}[/cyan]…\n"
        )
        env_key = {
            "openai":     "OPENAI_API_KEY",
            "anthropic":  "ANTHROPIC_API_KEY",
            "openrouter": "OPENROUTER_API_KEY",
        }.get(fallback_provider, "ANTHROPIC_API_KEY")
        os.environ[env_key] = fallback_key
        ctx.changed_files.clear()
        fb_run_config, fb_run_label, fb_agent_model = build_run_config(fallback_provider, fallback_model)
        console.print(f"[bold cyan]Retrying with:[/bold cyan] {fb_run_label} / {fallback_model}\n")
        try:
            return _run_agent(build_agent(fb_agent_model), prompt, ctx, fb_run_config,
                              max_turns=max_turns, max_retries=max_retries,
                              known_tpm_overload=known_tpm_overload)
        except Exception as exc:
            # Fast-fail rate-limit on the fallback: don't dump a stack trace
            # at the user. Parse the actual TPM limit from Anthropic/OpenAI's
            # 429 response and surface a clean message + UI marker.
            name = type(exc).__name__
            if "RateLimitError" in name or "rate_limit" in str(exc).lower() or "429" in str(exc):
                _handle_fallback_rate_limit(exc, fallback_model, console)
                return result
            raise

    # Interactive fallback (CLI mode)
    if not no_fallback:
        fallback = _prompt_cloud_fallback(console)
        if fallback:
            fb_provider, fb_model_str, fb_key = fallback
            os.environ["OPENAI_API_KEY" if fb_provider == "openai" else "ANTHROPIC_API_KEY"] = fb_key
            ctx.changed_files.clear()
            fb_run_config, fb_run_label, fb_agent_model = build_run_config(fb_provider, fb_model_str)
            console.print(f"\n[bold cyan]Retrying with:[/bold cyan] {fb_run_label} / {fb_model_str}\n")
            try:
                return _run_agent(build_agent(fb_agent_model), prompt, ctx, fb_run_config,
                                  max_turns=max_turns, max_retries=max_retries,
                                  known_tpm_overload=known_tpm_overload)
            except Exception as exc:
                name = type(exc).__name__
                if "RateLimitError" in name or "rate_limit" in str(exc).lower() or "429" in str(exc):
                    _handle_fallback_rate_limit(exc, fb_model_str, console)
                    return result
                raise

    # Last resort: walk the multi-hop fallback chain. Triggers when:
    #   - the local primary hallucinated tool calls (no rate limit raised), AND
    #   - the single-fallback either wasn't configured or also hallucinated/failed
    # This is the path the user was hitting: Ollama returns text-only "tool
    # calls", _run_failed flags it, but no exception was raised so the
    # exception-driven chain walk never fired.
    chain_failures: list[dict] = []
    if fallback_chain:
        console.print(
            "\n[bold yellow]⚠  Local model did not execute tools reliably. "
            f"Falling through to {len(fallback_chain)}-entry chain…[/bold yellow]"
        )
        chain_result = _walk_fallback_chain(
            fallback_chain, prompt, ctx, console, chain_failures,
            max_turns=max_turns, max_retries=max_retries,
            reason="hallucination",
        )
        if chain_result is not None:
            return chain_result

    # Every option exhausted — but don't just dump OCTAGIT_RUN_FAILED. Build a
    # detailed recovery recommendation so the user knows exactly which model
    # to pick and how to set it up for a successful re-run.
    _print_recovery_recommendation(chain_failures, ctx, prompt, console)
    console.print("OCTAGIT_RUN_FAILED")
    return result


def _print_recovery_recommendation(
    chain_failures: list[dict],
    ctx: RepoContext,
    prompt: str,
    console: Console,
) -> None:
    """Compute + print a structured recovery recommendation. The web UI parses
    the OCTAGIT_RECOMMENDATION JSON marker to render a 'next-step' panel."""
    from .recovery import build_recommendation

    repo_path = Path(ctx.repo_path)
    file_count, total_chars, estimated_tokens = _audit_repo(repo_path)
    repo_stats = {
        "fileCount":    file_count,
        "repoTokens":   int(total_chars / 4),
        "effectiveTpm": max(1, estimated_tokens // _RUN_DURATION_MINUTES),
    }
    # Use the user's anthropic key (already in env) for the LLM post-mortem.
    audit_key = os.getenv("ANTHROPIC_API_KEY")
    issue_text = ""
    # The prompt embeds "Issue to solve:\n<text>\n\nExecution constraints" — extract it.
    m = re.search(r"Issue to solve:\n(.+?)\n\nExecution constraints", prompt, re.DOTALL)
    if m:
        issue_text = m.group(1).strip()

    rec = build_recommendation(
        chain_failures, repo_stats,
        issue_text=issue_text,
        audit_api_key=audit_key,
    )

    console.print("\n[bold magenta]─── Recovery recommendation ─────────────────────────────[/bold magenta]")
    console.print(f"  [bold]Verdict:[/bold] {rec['summary']}")
    console.print(f"  [dim]{rec['rootCause']}[/dim]\n")
    if rec.get("llmRationale"):
        console.print(f"  [italic]LLM diagnosis:[/italic]\n  {rec['llmRationale']}\n")
    console.print("  [bold]Try one of these next:[/bold]")
    for i, opt in enumerate(rec["recommended"], 1):
        console.print(f"    {i}. [cyan]{opt['label']}[/cyan]  ({opt['tier']})")
        console.print(f"       [dim]→ {opt['command_or_url']}[/dim]")
        console.print(f"       [dim]   {opt['why']}[/dim]")
    console.print("[bold magenta]─────────────────────────────────────────────────────────[/bold magenta]\n")
    # Machine-readable marker for the web UI. Use plain print() (NOT rich's
    # console.print which soft-wraps at terminal width ~80 chars and would
    # split the JSON across multiple lines, breaking the UI's startsWith parser).
    print("OCTAGIT_RECOMMENDATION " + json.dumps(rec), flush=True)


def _print_report(result, console: Console) -> None:
    console.print("\n[bold green]Final report[/bold green]\n")
    if result.final_output:
        console.print(result.final_output)
        # Machine-readable marker so the web UI can render the report inside
        # the octopus-advisor overlay ("This is what I got through checking").
        # Plain print() — rich's console.print soft-wraps at ~80 cols and would
        # split the JSON across multiple lines, breaking the frontend parser.
        print("OCTAGIT_FINAL_REPORT " + json.dumps({"text": result.final_output}), flush=True)
    else:
        console.print("[yellow]Model returned no final text. Last messages:[/yellow]")
        for msg in result.to_input_list()[-4:]:
            console.print(msg)


def main() -> None:
    load_dotenv()

    parser = argparse.ArgumentParser(description="Turn an issue file into a tested local code change")
    parser.add_argument("--repo", required=True, help="Path to the target repository")
    parser.add_argument("--issue-file", required=True, help="Markdown or text file containing the issue")
    parser.add_argument("--test-command", default="pytest -q", help="Command to run tests")
    parser.add_argument("--max-files", type=int, default=6, help="Max files the agent may modify")
    parser.add_argument(
        "--provider",
        default=os.getenv("ISSUE2PR_PROVIDER", "auto"),
        choices=["auto", "openai", "anthropic", "ollama", "lmstudio",
                 "huggingface", "github", "openrouter",
                 "llamacpp", "jan", "gpt4all", "vllm", "textgen"],
        help="LLM provider to use",
    )
    parser.add_argument(
        "--model",
        default=os.getenv("ISSUE2PR_MODEL"),
        help=(
            "Model name override, e.g. gpt-4.1, anthropic/claude-sonnet-4-20250514, "
            "ollama_chat/qwen2.5-coder:7b, huggingface/meta-llama/Llama-3.3-70B-Instruct"
        ),
    )
    parser.add_argument(
        "--audit",
        action="store_true",
        default=False,
        help="Run pre-flight token budget check before the agent",
    )
    parser.add_argument(
        "--cleanup",
        action="store_true",
        default=False,
        help="Delete the repo directory after analysis to free disk space",
    )
    parser.add_argument(
        "--no-fallback",
        action="store_true",
        default=False,
        help="Disable interactive cloud-provider fallback (for non-TTY / web use)",
    )
    parser.add_argument(
        "--retry-delay",
        type=int,
        default=60,
        help="Base seconds to wait on rate-limit retry (doubles each attempt; default 60)",
    )
    parser.add_argument(
        "--max-retries",
        type=int,
        default=3,
        help="Max rate-limit retries before giving up (0 = fail immediately; default 3)",
    )
    parser.add_argument(
        "--max-turns",
        type=int,
        default=_MAX_TURNS,
        help=(
            f"Maximum agent turns before forcing termination (default {_MAX_TURNS}). "
            "Increase for large repos; decrease for trivial fixes to cap cost."
        ),
    )
    parser.add_argument(
        "--known-tpm-overload",
        action="store_true",
        default=False,
        help=(
            "Set when the auditor already detected the user's tier can't sustain "
            "the estimated burst — disables the 60s rate-limit retry that would "
            "otherwise hit the same 429 a second time."
        ),
    )
    parser.add_argument(
        "--fallback-chain",
        default=None,
        help=(
            "JSON list of {provider,model} pairs the agent will hop to on "
            "rate-limit / context errors instead of surfacing a panel. "
            "Provider env vars must already be set."
        ),
    )
    parser.add_argument(
        "--fallback-provider",
        default=None,
        choices=["openai", "anthropic", "openrouter"],
        help="Cloud provider to auto-escalate to if the primary model fails (non-interactive)",
    )
    parser.add_argument(
        "--fallback-model",
        default=None,
        help="Model string for the fallback provider",
    )
    parser.add_argument(
        "--fallback-key",
        default=None,
        help="API key for the fallback provider",
    )
    parser.add_argument(
        "--open-pr",
        action="store_true",
        default=False,
        help="After a successful run, push the branch and open a draft PR on GitHub",
    )
    parser.add_argument(
        "--repo-url",
        default=None,
        help="Upstream GitHub URL for the repo (required with --open-pr; inferred from git remote otherwise)",
    )
    parser.add_argument(
        "--github-token",
        default=os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN"),
        help="GitHub token with repo scope (falls back to GITHUB_TOKEN / GH_TOKEN env)",
    )
    parser.add_argument(
        "--base-branch",
        default=None,
        help="Base branch for the PR (defaults to the repo's default branch)",
    )
    parser.add_argument(
        "--no-draft",
        action="store_true",
        default=False,
        help="Open the PR as ready-for-review instead of draft",
    )
    args = parser.parse_args()

    repo_path = Path(args.repo).resolve()
    issue_file = Path(args.issue_file).resolve()

    if not repo_path.exists():
        raise FileNotFoundError(f"Repository path not found: {repo_path}")
    if not issue_file.exists():
        raise FileNotFoundError(f"Issue file not found: {issue_file}")

    resolved_provider, model, provider_label = _resolve_with_audit(args, repo_path)
    if resolved_provider is None:
        return

    issue_text = issue_file.read_text(encoding="utf-8")
    ctx = RepoContext(repo_path=str(repo_path), test_command=args.test_command, max_files=args.max_files)
    run_config, run_label, agent_model = build_run_config(resolved_provider, model)
    prompt = _build_prompt(repo_path.name, issue_text, args.max_files)

    console.print(f"[bold cyan]Provider selection:[/bold cyan] {provider_label}")
    console.print(f"[bold cyan]Resolved provider:[/bold cyan] {run_label}")
    console.print(f"[bold cyan]Model:[/bold cyan] {model}")

    audit_result = _preflight_audit(repo_path, resolved_provider, model, console, args.no_fallback)
    if audit_result is None:
        return  # user chose to halt
    if audit_result != (resolved_provider, model):
        resolved_provider, model = audit_result
        run_config, run_label, agent_model = build_run_config(resolved_provider, model)
        console.print(f"[bold cyan]Switched model:[/bold cyan] {model}\n")

    # Parse the fallback chain (multi-key Auto). On rate-limit / context
    # errors, hop to the next entry instead of failing the whole run. Each
    # hop uses a fresh build_run_config so the right env var / provider is
    # active for that model.
    fallback_chain: list[dict] = []
    if args.fallback_chain:
        try:
            fallback_chain = json.loads(args.fallback_chain)
        except json.JSONDecodeError:
            console.print("[yellow]Invalid --fallback-chain JSON; ignoring.[/yellow]")

    def _is_switch_worthy(exc: Exception) -> bool:
        n = type(exc).__name__
        m = str(exc).lower()
        return (
            "RateLimitError" in n
            or "ContextWindowExceededError" in n
            or "rate_limit" in m or "429" in m
            or "prompt is too long" in m or "context window" in m
        )

    # Track failures here too so the recovery recommendation has full context
    # whether the primary failed via exception (rate-limit) or hallucination.
    primary_chain_failures: list[dict] = []

    try:
        result = _run_agent(build_agent(agent_model), prompt, ctx, run_config,
                            base_delay=args.retry_delay, max_retries=args.max_retries,
                            max_turns=args.max_turns,
                            known_tpm_overload=args.known_tpm_overload)
    except Exception as primary_exc:
        # Record the primary's failure so the recommendation knows what was tried
        primary_name = type(primary_exc).__name__
        primary_msg  = str(primary_exc).lower()
        primary_reason = (
            "rate-limited"      if "RateLimitError" in primary_name or "rate_limit" in primary_msg or "429" in primary_msg
            else "context-too-small" if "ContextWindowExceededError" in primary_name or "context window" in primary_msg
            else "error"
        )
        primary_chain_failures.append({
            "provider": resolved_provider, "model": model,
            "reason": primary_reason, "detail": str(primary_exc)[:200],
        })
        # Mid-run auto-switch via the shared chain-walk helper.
        switched = False
        if _is_switch_worthy(primary_exc) and fallback_chain:
            chain_result = _walk_fallback_chain(
                fallback_chain, prompt, ctx, console, primary_chain_failures,
                max_turns=args.max_turns, max_retries=args.max_retries,
                base_delay=args.retry_delay,
                reason=f"Primary failed ({primary_name})",
            )
            if chain_result is not None:
                result = chain_result
                switched = True
        if switched:
            # `result` is set by the successful hop — skip the error block
            # entirely and continue with normal report flow.
            exc = None  # type: ignore
        else:
            exc = primary_exc
        if exc is None:
            msg = ""; lower = ""; name = ""
        else:
            msg = str(exc); lower = msg.lower(); name = type(exc).__name__
        if exc is None:
            pass  # success path after auto-switch
        elif "ContextWindowExceededError" in name or "prompt is too long" in lower or "context window" in lower:
            console.print(
                "\n[bold red]Context window exceeded.[/bold red] "
                "The repository is too large for this model's context window.\n"
                "[yellow]Fix:[/yellow] switch to a 1M-context model such as "
                "[cyan]anthropic/claude-sonnet-4-6[/cyan] or [cyan]gpt-4.1[/cyan], "
                "or point --repo at a subdirectory.\n"
            )
            # Marker the web UI can detect to surface a clean error
            console.print("OCTAGIT_CONTEXT_EXCEEDED")
        elif "Max turns" in msg and "exceeded" in lower:
            console.print(
                f"\n[bold red]Agent ran out of turns ({args.max_turns}).[/bold red] "
                "The agent didn't converge in the allotted budget.\n"
                "[yellow]Fix:[/yellow] re-run with [cyan]--max-turns[/cyan] set higher, or "
                "narrow the issue scope so the agent has less to explore.\n"
            )
            # Marker the web UI uses to suggest bumping the cap.
            console.print("OCTAGIT_MAX_TURNS")
        elif "rate_limit" in lower or "429" in msg or "RateLimitError" in name:
            console.print(
                "\n[bold red]Rate limit exhausted.[/bold red] "
                "The model's free-tier token quota was exceeded after all retries.\n"
                "[yellow]Options:[/yellow]\n"
                "  • Wait ~60 s and run again\n"
                "  • Switch to a model with a higher TPM limit "
                "(e.g. anthropic/claude-sonnet-4-6 on a paid key)\n"
                "  • Use Ollama for unlimited local inference\n"
            )
        elif exc is not None:
            console.print(f"\n[bold red]Agent error:[/bold red] {exc}\n")
        if exc is not None:
            # Surface a structured recovery recommendation before bailing so
            # the user (and the web UI) knows exactly which model to pick next.
            _print_recovery_recommendation(primary_chain_failures, ctx, prompt, console)
            raise SystemExit(1) from None

    result = _maybe_retry_with_fallback(
        result, ctx, prompt, console,
        no_fallback=args.no_fallback,
        fallback_provider=args.fallback_provider,
        fallback_model=args.fallback_model,
        fallback_key=args.fallback_key,
        max_turns=args.max_turns,
        max_retries=args.max_retries,
        known_tpm_overload=args.known_tpm_overload,
        fallback_chain=fallback_chain,
    )

    _print_report(result, console)

    if args.open_pr:
        _maybe_open_pr(result, ctx, repo_path, args, console)

    if args.cleanup:
        _cleanup_repo(repo_path, console)


def _resolve_repo_url(explicit: Optional[str], repo_path: Path) -> Optional[str]:
    if explicit:
        return explicit
    try:
        proc = subprocess.run(
            ["git", "config", "--get", "remote.origin.url"],
            cwd=repo_path, capture_output=True, text=True,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _maybe_open_pr(result, ctx: RepoContext, repo_path: Path,
                   args: argparse.Namespace, console: Console) -> None:
    """Open a draft PR on GitHub using the agent's changes + suggested title/body."""
    from .pr import PRError, open_pr_from_agent_run

    if _run_failed(result, ctx):
        console.print("\n[yellow]Skipping PR: agent run did not produce reliable output.[/yellow]")
        return
    if not ctx.changed_files:
        console.print("\n[yellow]Skipping PR: no files were changed.[/yellow]")
        return

    repo_url = _resolve_repo_url(args.repo_url, repo_path)
    if not repo_url:
        console.print(
            "\n[red]Cannot open PR:[/red] no --repo-url provided and repository has no origin remote."
        )
        return
    if not args.github_token:
        console.print(
            "\n[red]Cannot open PR:[/red] set --github-token or GITHUB_TOKEN env var."
        )
        return

    console.print("\n[bold magenta]Opening draft PR…[/bold magenta]")
    try:
        pr = open_pr_from_agent_run(
            repo_path=repo_path,
            repo_url=repo_url,
            final_output=result.final_output or "",
            changed_files=list(ctx.changed_files),
            token=args.github_token,
            base_branch=args.base_branch,
            draft=not args.no_draft,
        )
    except PRError as exc:
        console.print(f"[red]PR creation failed:[/red] {exc}")
        return

    kind = "draft PR" if pr.draft else "PR"
    console.print(
        f"[green]✔ Opened {kind} #{pr.number} on branch [bold]{pr.branch}[/bold][/green]"
    )
    # Machine-readable marker so the web UI / other callers can pick up the URL.
    console.print(f"PR_URL: {pr.url}")


def _cleanup_repo(repo_path: Path, console: Console) -> None:
    """Delete the repo directory after analysis to free disk space.

    In a non-TTY context (web flow / CI), deletes immediately without
    prompting. Interactive CLI users still get a confirmation prompt.
    """
    console.print(f"\n[bold yellow]Cleanup:[/bold yellow] About to delete [cyan]{repo_path}[/cyan]")

    if not sys.stdin.isatty():
        shutil.rmtree(repo_path, ignore_errors=True)
        console.print(f"[green]✔ Deleted {repo_path}[/green]  (non-interactive cleanup)")
        # Marker so the web UI can confirm cleanup happened.
        console.print("OCTAGIT_CLEANED")
        return

    from rich.prompt import Prompt
    confirm = Prompt.ask("Confirm deletion?", choices=["y", "n"], default="n")
    if confirm == "y":
        shutil.rmtree(repo_path, ignore_errors=True)
        console.print(f"[green]✔ Deleted {repo_path}[/green]")
    else:
        console.print("[dim]Skipped cleanup.[/dim]")


if __name__ == "__main__":
    main()
