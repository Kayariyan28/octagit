"""Post-mortem recovery recommender.

When every option in the fallback chain failed, this module produces a
detailed recommendation telling the user *which model to use* and *why*,
based on:
  - the audited repo size + complexity
  - the failure pattern (rate-limited everywhere? hallucinated everywhere?
    context too small everywhere?)
  - what cloud / local options the user has access to

The output is structured (printed JSON-marked) so the web UI can render a
"next-step" panel instead of just dumping `OCTAGIT_RUN_FAILED`.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Optional


def _classify_failures(failures: list[dict]) -> dict:
    """Bucket the failures so the recommendation engine can reason about
    patterns ("everything rate-limited" vs "small models hallucinated")."""
    buckets = {
        "rate-limited":      [],
        "context-too-small": [],
        "hallucinated":      [],
        "error":             [],
        "setup-failed":      [],
    }
    for f in failures:
        buckets.setdefault(f["reason"], []).append(f)
    return buckets


def _is_local(provider: str) -> bool:
    return provider in {"ollama", "lmstudio", "llamacpp", "jan", "gpt4all", "vllm", "textgen"}


def build_recommendation(
    failures: list[dict],
    repo_stats: dict,
    issue_text: str = "",
    audit_api_key: Optional[str] = None,
) -> dict:
    """Produce a structured recovery recommendation.

    Returns:
        {
          "summary":         one-sentence verdict,
          "rootCause":       what pattern of failures we observed,
          "recommended":     [{"label", "command_or_url", "why", "tier"}],
          "llmRationale":    optional Claude-generated nuance (None if no key),
          "failures":        the original failure list (echoed for UI display)
        }
    """
    buckets = _classify_failures(failures)
    file_count = repo_stats.get("fileCount", 0)
    repo_tokens = repo_stats.get("repoTokens", 0)
    burst_tpm = repo_stats.get("effectiveTpm", 0)

    # Pattern 1: all hops rate-limited → user is on free tiers across the board
    rate_limited = buckets.get("rate-limited", [])
    hallucinated = buckets.get("hallucinated", [])
    ctx_too_small = buckets.get("context-too-small", [])

    recommended: list[dict] = []
    root_cause: str
    summary: str

    if rate_limited and not hallucinated:
        root_cause = (
            f"Every cloud key the chain tried hit a rate limit. The estimated burst "
            f"is {burst_tpm:,} TPM but your free tiers cap below that. Paid keys or "
            f"a capable local model are the only ways through."
        )
        summary = "Upgrade one cloud key to paid OR pull a larger local model."
        recommended.extend([
            {
                "label":   "Anthropic Sonnet 4.6 — 'Build' tier",
                "tier":    "100k TPM / $5 monthly minimum",
                "command_or_url": "https://console.anthropic.com/settings/billing",
                "why":     f"100k TPM comfortably exceeds your {burst_tpm:,} burst.",
            },
            {
                "label":   "qwen2.5-coder:14b via Ollama",
                "tier":    "free, local, no rate limit",
                "command_or_url": "ollama pull qwen2.5-coder:14b",
                "why":     "14B is the smallest qwen-coder size that does tool calls reliably; needs ~16GB RAM.",
            },
        ])

    elif hallucinated and not rate_limited:
        weak_locals = [f"{f['provider']}/{f['model']}" for f in hallucinated if _is_local(f['provider'])]
        root_cause = (
            f"Every model that ran ({', '.join(weak_locals) or 'all hops'}) produced "
            f"narrative output instead of invoking tools. These models are too small "
            f"for multi-turn agentic tool use."
        )
        summary = "Use a larger model — your current local models can't handle agentic tool calls."
        recommended.extend([
            {
                "label":   "qwen2.5-coder:14b via Ollama",
                "tier":    "free, local",
                "command_or_url": "ollama pull qwen2.5-coder:14b",
                "why":     "Smallest size that reliably handles structured tool calls (~16GB RAM).",
            },
            {
                "label":   "qwen2.5-coder:32b via Ollama",
                "tier":    "free, local",
                "command_or_url": "ollama pull qwen2.5-coder:32b",
                "why":     "Best local option if you have 32GB+ RAM. Near-cloud quality.",
            },
            {
                "label":   "Claude Haiku 4.5 (cheap cloud)",
                "tier":    "$0.80/$4 per Mtok — ~$0.05 for this run",
                "command_or_url": "https://console.anthropic.com/settings/keys",
                "why":     "Reliable tool use, low cost; bypasses local-model capability ceiling.",
            },
        ])

    elif ctx_too_small:
        root_cause = (
            f"Repo is {repo_tokens:,} tokens, exceeding the context windows of every "
            f"model the chain tried. You need a 1M-context model."
        )
        summary = "Switch to a 1M-context model OR narrow scope from the audit modal."
        recommended.extend([
            {
                "label":   "Claude Sonnet 4.6 (1M context)",
                "tier":    "paid Build tier — 100k TPM",
                "command_or_url": "https://console.anthropic.com/settings/billing",
                "why":     "Native 1M-token context window via beta header.",
            },
            {
                "label":   "GPT-4.1 (1M context)",
                "tier":    "tier1 — 800k TPM",
                "command_or_url": "https://platform.openai.com/account/limits",
                "why":     "Also handles 1M context; competitive pricing.",
            },
            {
                "label":   "Use the 'paste-section' input in audit modal",
                "tier":    "free, any model",
                "command_or_url": "(re-run, paste only the file/section you need analyzed)",
                "why":     "Sidesteps context limits entirely by analyzing a snippet.",
            },
        ])

    else:
        # Mixed failures — generic advice.
        root_cause = (
            "The chain hit a mix of rate-limit and capability failures — no single "
            "remedy fixes all of them."
        )
        summary = "Add a paid cloud key or pull a 14B+ local model."
        recommended.extend([
            {
                "label":   "Claude Haiku 4.5 (cheap cloud)",
                "tier":    "$0.80/$4 per Mtok",
                "command_or_url": "https://console.anthropic.com/settings/keys",
                "why":     "Reliable + low cost for typical issue-fixing workloads.",
            },
            {
                "label":   "qwen2.5-coder:14b via Ollama",
                "tier":    "free, local",
                "command_or_url": "ollama pull qwen2.5-coder:14b",
                "why":     "Eliminates rate limits AND has enough size for tool use.",
            },
        ])

    # LLM-augmented rationale (only if Anthropic key supplied).
    llm_rationale: Optional[str] = None
    if audit_api_key and audit_api_key.startswith("sk-ant-"):
        llm_rationale = _llm_postmortem(failures, repo_stats, issue_text, audit_api_key)

    return {
        "summary":      summary,
        "rootCause":    root_cause,
        "recommended":  recommended,
        "llmRationale": llm_rationale,
        "failures":     failures,
    }


def _llm_postmortem(
    failures: list[dict],
    repo_stats: dict,
    issue_text: str,
    api_key: str,
) -> Optional[str]:
    """Ask Claude Haiku to write a one-paragraph diagnosis of why everything
    failed and what concrete model to use. Returns None on any error."""
    prompt = (
        f"You are diagnosing why an issue-fixing AI agent failed. Here's what happened:\n\n"
        f"REPO STATS:\n  files: {repo_stats.get('fileCount')}\n"
        f"  tokens: {repo_stats.get('repoTokens')}\n"
        f"  burst TPM: {repo_stats.get('effectiveTpm')}\n\n"
        f"ISSUE (first 800 chars):\n{issue_text[:800]}\n\n"
        f"FALLBACK CHAIN FAILURES (in order):\n"
        + "\n".join(f"  - {f['provider']}/{f['model']}: {f['reason']}" for f in failures)
        + "\n\n"
        f"Write ONE paragraph (max 4 sentences) telling the user (1) what root cause "
        f"the failure pattern reveals, (2) the single most pragmatic next model to try, "
        f"and (3) the exact command or URL to set it up. Plain prose, no markdown."
    )
    body = json.dumps({
        "model":      "claude-haiku-4-5-20251001",
        "max_tokens": 400,
        "messages":   [{"role": "user", "content": prompt}],
    }).encode("utf-8")
    req = urllib.request.Request(
        "https://api.anthropic.com/v1/messages",
        data=body,
        headers={
            "x-api-key":         api_key,
            "anthropic-version": "2023-06-01",
            "content-type":      "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError):
        return None
    blocks = payload.get("content") or []
    text = next((b.get("text") for b in blocks if b.get("type") == "text"), None)
    return text.strip() if text else None
