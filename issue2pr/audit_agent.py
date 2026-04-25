"""LLM-powered audit agent.

The static auditor (audit.py) does heuristic estimates: token counts, TPM math,
context-window viability. This module adds a real Claude call on top — it reads
the repo tree and issue text, then returns a structured recommendation:
which model to use, predicted turn count, risk flags, and a short rationale.

Called when the user supplies an Anthropic key. Falls back gracefully when
the API call fails.
"""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path
from typing import Optional

# Reuse the static auditor's repo scan + tier probe so the LLM gets the same
# numbers the heuristic auditor produces — its job is to interpret them, not
# recompute them.
from .audit import LATEST_MODELS

_AUDIT_MODEL = "claude-haiku-4-5-20251001"  # cheapest viable for a one-shot audit
_API_URL    = "https://api.anthropic.com/v1/messages"

_SYSTEM_PROMPT = """You are an expert auditor for a code-fixing agent (issue2pr).

You receive:
  - a GitHub issue description
  - a repository file tree with sizes
  - a catalogue of available LLMs with prices, context windows, and TPM tiers
  - the user's detected/declared TPM ceiling (or null if unknown)

You must return STRICT JSON with these fields:
  recommendedModel:    string — exact model id from the catalogue
  predictedTurns:      integer — your estimate of agent turns to converge
  complexity:          "low" | "medium" | "high"
  riskFlags:           string[] — short tags ("large-repo", "no-tests", "monorepo", etc.)
  rationale:           string — one sentence explaining the recommendation
  fallbackOK:          boolean — true if a cheaper fallback would also work

No prose outside the JSON. No markdown fences."""


def _build_tree_summary(repo_path: Path, max_files: int = 80) -> str:
    """Compact repo overview: file paths + sizes, capped to keep the audit cheap."""
    rows = []
    for p in sorted(repo_path.rglob("*")):
        if not p.is_file():
            continue
        if any(part in {".git", "node_modules", ".next", "__pycache__", ".venv"}
               for part in p.parts):
            continue
        try:
            rel = p.relative_to(repo_path)
        except ValueError:
            continue
        rows.append(f"  {rel}  ({p.stat().st_size}B)")
        if len(rows) >= max_files:
            rows.append(f"  … ({sum(1 for _ in repo_path.rglob('*')) - max_files} more files)")
            break
    return "\n".join(rows) if rows else "(empty repo)"


def run_llm_audit(
    repo_path: Path,
    issue_text: str,
    api_key: str,
    detected_tpm: Optional[int] = None,
) -> Optional[dict]:
    """Call Claude Haiku to audit the repo + issue. Returns structured advice
    or None if the call fails — caller should fall back to the heuristic.
    """
    if not api_key:
        return None

    catalogue = [
        {
            "model":         m["model"],
            "label":         m["label"],
            "contextWindow": m.get("fallbackContext"),
            "price":         m["fallbackPrice"],
        }
        for m in LATEST_MODELS
    ]

    user_prompt = (
        f"ISSUE:\n{issue_text[:4000]}\n\n"
        f"REPO TREE:\n{_build_tree_summary(repo_path)}\n\n"
        f"CATALOGUE:\n{json.dumps(catalogue, indent=2)}\n\n"
        f"DETECTED USER TPM CEILING: {detected_tpm if detected_tpm else 'unknown'}\n\n"
        "Return your audit as strict JSON now."
    )

    body = json.dumps({
        "model":      _AUDIT_MODEL,
        "max_tokens": 600,
        "system":     _SYSTEM_PROMPT,
        "messages":   [{"role": "user", "content": user_prompt}],
    }).encode("utf-8")

    req = urllib.request.Request(
        _API_URL,
        data=body,
        headers={
            "x-api-key":         api_key,
            "anthropic-version": "2023-06-01",
            "content-type":      "application/json",
        },
        method="POST",
    )
    try:
        # Tight timeout — LLM audit is a nice-to-have; if Anthropic doesn't
        # respond in 8 s it's not worth making the user wait longer. The
        # static audit already has everything needed to recommend a model.
        with urllib.request.urlopen(req, timeout=8) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, json.JSONDecodeError):
        return None

    # Anthropic returns content as a list of blocks; we only sent one user
    # message, so the assistant's first text block is our JSON.
    blocks = payload.get("content") or []
    text_block = next((b.get("text") for b in blocks if b.get("type") == "text"), None)
    if not text_block:
        return None

    try:
        recommendation = json.loads(text_block.strip())
    except json.JSONDecodeError:
        # Sometimes the model wraps in ```json fences despite instructions.
        cleaned = text_block.strip().strip("`").removeprefix("json").strip()
        try:
            recommendation = json.loads(cleaned)
        except json.JSONDecodeError:
            return None

    # Echo back the audit-model + token usage so the caller can show the cost.
    usage = payload.get("usage") or {}
    recommendation["_meta"] = {
        "auditModel":    _AUDIT_MODEL,
        "inputTokens":   usage.get("input_tokens"),
        "outputTokens":  usage.get("output_tokens"),
    }
    return recommendation
