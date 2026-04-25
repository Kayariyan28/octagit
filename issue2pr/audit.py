"""Pre-flight audit. Emits JSON describing repo token cost vs available models,
using live LiteLLM pricing as the RAG-style source.

Invoked by the web UI via ``issue2pr-audit`` before a full analysis run.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
from typing import Optional

from .main import (
    PROVIDER_CATALOGUE,
    TEXT_EXTENSIONS,
    _LITELLM_PRICES_URL,
    _audit_repo,
    _estimate_cost,
    _fetch_live_prices,
    _MAX_TURNS,
    _RUN_DURATION_MINUTES,
    _ollama_available,
    adaptive_max_turns,
)

# Latest Anthropic model IDs as of April 2026. The stale Sonnet 4 id caused the
# 404-on-anthropic issue the user reported.
LATEST_MODELS: list[dict] = [
    {
        "provider":   "anthropic",
        "model":      "anthropic/claude-opus-4-7",
        "label":      "Claude Opus 4.7 (1M context)",
        "tiers":      {"free": 20_000, "build": 50_000, "scale": 200_000},
        "fallbackPrice":   {"input": 15.00, "output": 75.00},
        # Claude 4+ exposes a 1M-token context via the beta header
        "fallbackContext": 1_000_000,
    },
    {
        "provider":   "anthropic",
        "model":      "anthropic/claude-sonnet-4-6",
        "label":      "Claude Sonnet 4.6 (1M context)",
        "tiers":      {"free": 30_000, "build": 100_000, "scale": 400_000},
        "fallbackPrice":   {"input": 3.00, "output": 15.00},
        "fallbackContext": 1_000_000,
    },
    {
        "provider":   "anthropic",
        "model":      "anthropic/claude-haiku-4-5-20251001",
        "label":      "Claude Haiku 4.5 (200K context)",
        "tiers":      {"free": 50_000, "build": 200_000, "scale": 1_000_000},
        "fallbackPrice":   {"input": 0.80, "output": 4.00},
        "fallbackContext": 200_000,
    },
    {
        "provider":   "openai",
        "model":      "gpt-4.1",
        "label":      "GPT-4.1 (1M context)",
        "tiers":      {"tier1": 800_000, "tier2": 2_000_000},
        "fallbackPrice":   {"input": 2.00, "output": 8.00},
        "fallbackContext": 1_000_000,
    },
    {
        "provider":   "openai",
        "model":      "gpt-4.1-mini",
        "label":      "GPT-4.1 mini (1M context)",
        "tiers":      {"tier1": 2_000_000, "tier2": 4_000_000},
        "fallbackPrice":   {"input": 0.40, "output": 1.60},
        "fallbackContext": 1_000_000,
    },
    # OpenRouter — single key, many models. NOTE: free :free models are
    # rate-limited by REQUESTS/MINUTE (~20/min total across all free models)
    # with a ~32k per-request token cap, not by TPM. The number below is
    # honest: ~50k effective TPM for short bursts before the req/min cap hits.
    {
        "provider":   "openrouter",
        "model":      "openrouter/meta-llama/llama-3.3-70b-instruct:free",
        "label":      "Llama 3.3 70B via OpenRouter (free, 128K)",
        "tiers":      {"free": 50_000, "paid": 1_000_000},
        "fallbackPrice":   {"input": 0.0, "output": 0.0},
        "fallbackContext": 131_072,
    },
    {
        "provider":   "openrouter",
        "model":      "openrouter/deepseek/deepseek-chat",
        "label":      "DeepSeek V3 via OpenRouter (cheap, 64K)",
        "tiers":      {"paid": 1_000_000},
        "fallbackPrice":   {"input": 0.27, "output": 1.10},
        "fallbackContext": 64_000,
    },
]

_LITELLM_KEY_MAP: dict[str, str] = {
    "anthropic/claude-opus-4-7":           "claude-opus-4-7",
    "anthropic/claude-sonnet-4-6":         "claude-sonnet-4-6",
    "anthropic/claude-haiku-4-5-20251001": "claude-haiku-4-5-20251001",
    "gpt-4.1":                             "gpt-4.1",
    "gpt-4.1-mini":                        "gpt-4.1-mini",
}


def _fetch_live_prices_raw() -> tuple[dict[str, dict], Optional[str]]:
    """Fetch the full LiteLLM pricing JSON and return the subset we care about.

    Returns ({our_model: {input, output, contextWindow?}}, source_url) or ({}, None).
    """
    try:
        with urllib.request.urlopen(_LITELLM_PRICES_URL, timeout=8) as resp:
            data: dict = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
        return {}, None

    live: dict[str, dict] = {}
    for our_key, litellm_key in _LITELLM_KEY_MAP.items():
        entry = data.get(litellm_key) or data.get(f"anthropic/{litellm_key}")
        if not entry:
            continue
        inp = entry.get("input_cost_per_token") or 0
        out = entry.get("output_cost_per_token") or 0
        if inp > 0 and out > 0:
            row: dict = {
                "input":  round(inp * 1_000_000, 4),
                "output": round(out * 1_000_000, 4),
            }
            ctx = entry.get("max_input_tokens") or entry.get("max_tokens")
            if ctx:
                row["contextWindow"] = int(ctx)
            live[our_key] = row
    return live, _LITELLM_PRICES_URL


def probe_tier_tpm(provider: str, api_key: str, model: str) -> Optional[int]:
    """Send a 1-token throwaway request to detect the user's actual TPM ceiling.

    Reads the ``anthropic-ratelimit-tokens-limit`` (Anthropic) or
    ``x-ratelimit-limit-tokens`` (OpenAI) response header, which both providers
    return on every request. Returns the detected per-minute token cap, or
    None if the probe fails (network error, invalid key, model not found).

    No assumptions about tier: the actual number is whatever the org's billing
    plan grants for that model.
    """
    if not api_key or provider not in {"anthropic", "openai"}:
        return None

    if provider == "anthropic":
        url = "https://api.anthropic.com/v1/messages"
        bare_model = model.removeprefix("anthropic/")
        body = json.dumps({
            "model": bare_model,
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "."}],
        }).encode("utf-8")
        headers = {
            "x-api-key":         api_key,
            "anthropic-version": "2023-06-01",
            "content-type":      "application/json",
        }
        header_key = "anthropic-ratelimit-tokens-limit"
    else:  # openai
        url = "https://api.openai.com/v1/chat/completions"
        body = json.dumps({
            "model": model,
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "."}],
        }).encode("utf-8")
        headers = {
            "authorization": f"Bearer {api_key}",
            "content-type":  "application/json",
        }
        header_key = "x-ratelimit-limit-tokens"

    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        # 5 s is enough for a healthy provider API; anything slower is
        # network-pathological and not worth making the audit wait for.
        with urllib.request.urlopen(req, timeout=5) as resp:
            raw = resp.headers.get(header_key)
    except urllib.error.HTTPError as exc:
        # 429/400 still expose rate-limit headers — try to read them.
        raw = exc.headers.get(header_key) if exc.headers else None
    except (urllib.error.URLError, TimeoutError):
        return None

    if not raw:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _provider_default_model(provider: str) -> str:
    """Catalogue's default-pick model for a provider. Used as the probe target."""
    defaults = {
        "anthropic":  "anthropic/claude-sonnet-4-6",
        "openai":     "gpt-4.1-mini",
        "openrouter": "openrouter/meta-llama/llama-3.3-70b-instruct:free",
    }
    return defaults.get(provider, "")


def infer_provider_from_key(api_key: str) -> Optional[str]:
    """Infer provider from API key prefix. Used when the user picks "Auto" so
    the auditor knows which catalogue entries to probe + recommend."""
    if not api_key:
        return None
    if api_key.startswith("sk-ant-"):
        return "anthropic"
    if api_key.startswith("sk-or-"):
        return "openrouter"
    if api_key.startswith("sk-"):
        return "openai"
    return None


def _shallow_clone(repo_url: str) -> Path:
    tmp = Path(tempfile.mkdtemp(prefix="issue2pr-audit-"))
    target = tmp / "repo"
    proc = subprocess.run(
        ["git", "clone", "--depth", "1", repo_url, str(target)],
        capture_output=True, text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"git clone failed: {proc.stderr.strip()}")
    return target


def _build_user_supplied_row(
    user_provider: str,
    user_model: str,
    repo_tokens: int,
    effective_tpm: int,
    context_safety_factor: float,
) -> dict:
    """Synthesize a catalogue-style row for a model not in LATEST_MODELS.

    Used when the user picks Ollama / HuggingFace / a custom model so the
    audit modal can still surface their selection as a viable choice instead
    of silently falling back to the cheapest cloud model.
    """
    is_local = user_provider in {"ollama", "huggingface"}
    # Local models are free at the per-token level; cloud customs we don't price.
    fallback_price = {"input": 0.0, "output": 0.0}
    # Local Ollama context defaults to 8K but we don't actually know it. Use a
    # conservative 32K so small repos pass the fits-context check; larger ones
    # will fall back to a recommended cloud model anyway.
    fallback_context = 1_000_000 if user_provider == "huggingface" else 32_000
    per_request_budget = int(fallback_context * context_safety_factor)
    fits_context = repo_tokens <= per_request_budget
    return {
        "provider":      user_provider,
        "model":         user_model,
        "label":         f"{user_model}  (your selection — local)" if is_local
                          else f"{user_model}  (your selection — custom)",
        "tiers":         {"local": 10_000_000} if is_local else {"custom": 10_000_000},
        "price":         fallback_price,
        "priceSource":   "n/a" if is_local else "fallback",
        "costUsd":       0.0,
        "contextWindow": fallback_context,
        "contextSource": "fallback",
        "fitsContext":   fits_context,
        "minTier":       "local" if is_local else "custom",
        "viable":        fits_context,  # local has effectively unlimited TPM
        "isUserSupplied": True,
    }


def build_audit(
    repo_path: Path,
    user_provider: Optional[str],
    user_model: Optional[str],
    user_tier: Optional[str],
    api_key: Optional[str] = None,
    issue_text: Optional[str] = None,
) -> dict:
    from concurrent.futures import ThreadPoolExecutor
    # Kick off every external HTTP call concurrently before doing the local
    # file scan. The walk + math happens while prices / probe / LLM audit
    # are still in flight. Total wall time = max(slowest HTTP, scan).
    probed_tpm: Optional[int] = None
    llm_recommendation: Optional[dict] = None
    with ThreadPoolExecutor(max_workers=3) as _ex:
        prices_future = _ex.submit(_fetch_live_prices_raw)
        probe_future = (
            _ex.submit(probe_tier_tpm, user_provider, api_key, user_model)
            if api_key and user_provider in {"anthropic", "openai"} and user_model
            else None
        )
        llm_future = None
        if api_key and user_provider == "anthropic" and issue_text:
            from .audit_agent import run_llm_audit
            llm_future = _ex.submit(run_llm_audit, repo_path, issue_text, api_key, None)

        # Local work happens while the HTTP calls are in flight.
        file_count, total_chars, estimated_tokens = _audit_repo(repo_path)
        effective_tpm = max(1, estimated_tokens // _RUN_DURATION_MINUTES)

        # Collect remote results.
        try:
            live_prices, source_url = prices_future.result(timeout=6)
        except Exception:
            live_prices, source_url = {}, None
        if probe_future is not None:
            try:
                probed_tpm = probe_future.result(timeout=6)
            except Exception:
                pass
        if llm_future is not None:
            try:
                llm_recommendation = llm_future.result(timeout=9)
            except Exception:
                pass

    # Rough raw repo size (4 chars ≈ 1 token). This is what the agent could
    # plausibly stuff into a single request when tools pull files in.
    repo_tokens = int(total_chars / 4)
    # Reserve ~25% of the context window for the agent's own reasoning,
    # tool-schema overhead, and output tokens.
    context_safety_factor = 0.75

    model_rows: list[dict] = []
    for entry in LATEST_MODELS:
        price = live_prices.get(entry["model"], entry["fallbackPrice"])
        context_window = (
            live_prices.get(entry["model"], {}).get("contextWindow")
            or entry.get("fallbackContext")
            or 200_000
        )
        cost = _estimate_cost(estimated_tokens, price)

        viable_tiers = {t: tpm for t, tpm in entry["tiers"].items() if tpm >= effective_tpm}
        min_ok_tier = min(viable_tiers.items(), key=lambda kv: kv[1])[0] if viable_tiers else None

        # Context-window viability — the real killer in the bug report
        per_request_budget = int(context_window * context_safety_factor)
        fits_context = repo_tokens <= per_request_budget

        model_rows.append({
            "provider":      entry["provider"],
            "model":         entry["model"],
            "label":         entry["label"],
            "tiers":         entry["tiers"],
            "price":         price,
            "priceSource":   "live" if entry["model"] in live_prices else "fallback",
            "costUsd":       round(cost, 4),
            "contextWindow": context_window,
            "contextSource": "live" if live_prices.get(entry["model"], {}).get("contextWindow") else "fallback",
            "fitsContext":   fits_context,
            "minTier":       min_ok_tier,
            "viable":        min_ok_tier is not None and fits_context,
        })

    # (probed_tpm + llm_recommendation were populated by the ThreadPoolExecutor
    # above — no additional HTTP calls needed here.)

    # User-selected model: figure out viability at the user's tier
    user_row: Optional[dict] = None
    if user_model:
        match = next((r for r in model_rows if r["model"] == user_model), None)
        if match:
            # Prefer the live-probed TPM over the user-supplied or default tier.
            if probed_tpm is not None:
                tier = "detected"
                tier_tpm: Optional[int] = probed_tpm
            else:
                tier = user_tier or next(iter(match["tiers"].keys()))
                tier_tpm = match["tiers"].get(tier)
            tpm_ok = tier_tpm is not None and tier_tpm >= effective_tpm
            user_row = {
                **match,
                "tier":         tier,
                "tierTpm":      tier_tpm,
                "tpmOk":        tpm_ok,
                "viableOnTier": tpm_ok and match["fitsContext"],
                "isUserSupplied": False,
                "tpmSource":    "probed" if probed_tpm is not None else "catalogue",
            }
        elif user_provider:
            # The user picked a model we don't have in our catalogue (e.g.
            # ollama_chat/llama3.2:3b, a custom HuggingFace model). Synthesize
            # a row so the audit modal still surfaces their selection.
            synthetic = _build_user_supplied_row(
                user_provider, user_model, repo_tokens, effective_tpm,
                context_safety_factor,
            )
            user_row = {
                **synthetic,
                "tier":         synthetic["minTier"],
                "tierTpm":      next(iter(synthetic["tiers"].values())),
                "tpmOk":        True,
                "viableOnTier": synthetic["viable"],
            }
            # Also expose it in the catalogue so the modal's full table includes it.
            model_rows.append(synthetic)

    # Recommendation strategy:
    #   1. If user's selection is viable, RECOMMEND IT (don't override their pick).
    #   2. Else if user picked a known cloud provider, prefer that provider's
    #      cheapest viable model (so providing an Anthropic key never silently
    #      auto-routes to OpenAI).
    #   3. Else fall back to cheapest viable across all providers.
    cloud_viable = [r for r in model_rows
                    if r["viable"] and not r.get("isUserSupplied")]
    recommended: Optional[dict] = None
    if user_row and user_row.get("viableOnTier"):
        # Drop the synthetic-row marker fields the modal doesn't need.
        recommended = {k: v for k, v in user_row.items()
                        if k not in {"tier", "tierTpm", "tpmOk", "viableOnTier"}}
    elif user_provider in {"anthropic", "openai"}:
        same_provider = [r for r in cloud_viable if r["provider"] == user_provider]
        if same_provider:
            same_provider.sort(key=lambda r: r["costUsd"])
            recommended = same_provider[0]
    if recommended is None and cloud_viable:
        cloud_viable.sort(key=lambda r: r["costUsd"])
        recommended = cloud_viable[0]

    recommended_max_turns = adaptive_max_turns(file_count)

    # llm_recommendation was populated up-front (parallel with the tier probe)
    # — no second call needed here.
    return {
        "repo": {
            "fileCount":       file_count,
            "totalChars":      total_chars,
            "estimatedTokens": estimated_tokens,
            "effectiveTpm":    effective_tpm,
            "repoTokens":      repo_tokens,
            "perRequestBudgetFactor": context_safety_factor,
            "runDurationMin":  _RUN_DURATION_MINUTES,
            "maxTurns":        _MAX_TURNS,
            "recommendedMaxTurns": recommended_max_turns,
        },
        "pricing": {
            "source":      source_url,
            "fetchedLive": source_url is not None,
            "updatedAt":   None,  # LiteLLM JSON doesn't expose a timestamp
        },
        "models":      model_rows,
        "userModel":   user_row,
        "recommended": recommended,
        "llmAudit":    llm_recommendation,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run a pre-flight audit and emit JSON")
    parser.add_argument("--repo-path", help="Path to an already-cloned repo")
    parser.add_argument("--repo-url",  help="GitHub clone URL (auditor will shallow-clone)")
    parser.add_argument("--provider",  help="Provider the user selected (openai, anthropic, …)")
    parser.add_argument("--model",     help="Model the user selected")
    parser.add_argument("--tier",      help="User's account tier for that provider")
    parser.add_argument("--api-key",   help="API key for live tier-detection probe")
    parser.add_argument("--anthropic-key",  help="Multi-key Auto: Anthropic key")
    parser.add_argument("--openai-key",     help="Multi-key Auto: OpenAI key")
    parser.add_argument("--openrouter-key", help="Multi-key Auto: OpenRouter key")
    parser.add_argument("--issue-text", help="Issue text for LLM-powered audit (optional)")
    parser.add_argument("--cleanup",   action="store_true",
                        help="Delete the clone after audit (default: keep)")
    args = parser.parse_args()

    if not args.repo_path and not args.repo_url:
        print(json.dumps({"error": "one of --repo-path or --repo-url is required"}))
        sys.exit(2)

    temp_clone: Optional[Path] = None
    try:
        # Resolve provider/model up-front so we know which keys/probes to kick off.
        provider = args.provider
        model    = args.model
        if provider == "auto" and args.api_key:
            inferred = infer_provider_from_key(args.api_key)
            if inferred:
                provider = inferred
                if not model:
                    defaults = {
                        "anthropic":  "anthropic/claude-sonnet-4-6",
                        "openai":     "gpt-4.1-mini",
                        "openrouter": "openrouter/meta-llama/llama-3.3-70b-instruct:free",
                    }
                    model = defaults.get(inferred, "")

        # FAN OUT every slow call in parallel. Clone doesn't need prices,
        # prices don't need probes, probes don't need the repo. Total wall
        # time drops to max(step) instead of sum(steps).
        from concurrent.futures import ThreadPoolExecutor
        keys_by_provider = {
            "anthropic":  args.anthropic_key,
            "openai":     args.openai_key,
            "openrouter": args.openrouter_key,
        }
        active_keys = {p: k for p, k in keys_by_provider.items() if k}
        max_workers = max(2 + len(active_keys), 4)
        with ThreadPoolExecutor(max_workers=max_workers) as ex:
            # 1. Git clone (if needed) — runs in its own thread.
            clone_future = None
            if args.repo_path:
                repo_path = Path(args.repo_path).resolve()
                if not repo_path.exists():
                    print(json.dumps({"error": f"path does not exist: {repo_path}"}))
                    sys.exit(2)
            else:
                clone_future = ex.submit(_shallow_clone, args.repo_url)

            # 2. Multi-key chain probes (parallel among themselves too).
            chain_futures = {
                p: ex.submit(probe_tier_tpm, p, k, _provider_default_model(p))
                for p, k in active_keys.items()
            }

            # 3. Wait for clone so build_audit can run.
            if clone_future is not None:
                temp_clone = clone_future.result(timeout=60)
                repo_path = temp_clone

            # 4. build_audit itself does: audit_repo scan + live-prices fetch
            #    + primary probe + LLM audit (primary probe and LLM audit are
            #    already parallelized inside it).
            result = build_audit(repo_path, provider, model, args.tier,
                                  args.api_key, args.issue_text)

            # 5. Collect chain probes (likely already done by now).
            probed_tpms: dict[str, Optional[int]] = {}
            for p, fut in chain_futures.items():
                try:
                    probed_tpms[p] = fut.result(timeout=5)
                except Exception:
                    probed_tpms[p] = None

        # Echo the inferred provider so the UI can finalize the form.
        result["resolvedProvider"] = provider
        result["resolvedModel"]    = model

        viable_chain: list[dict] = []
        for prov, key in keys_by_provider.items():
            if not key:
                continue
            # For each provider with a key, find the cheapest viable model
            # from our catalogue using the already-probed TPM.
            tpm = probed_tpms.get(prov)
            for entry in LATEST_MODELS:
                if entry["provider"] != prov:
                    continue
                # Use probed TPM if available, else assume "free" tier.
                tier_tpm = tpm if tpm else min(entry["tiers"].values())
                if tier_tpm >= result["repo"]["effectiveTpm"]:
                    viable_chain.append({
                        "provider":   prov,
                        "model":      entry["model"],
                        "label":      entry["label"],
                        "probedTpm":  tpm,
                        "hasKey":     True,
                    })
                    break  # cheapest viable for this provider
        # Sort: providers with probed (real) TPM first, then catalogue order.
        viable_chain.sort(key=lambda r: (0 if r["probedTpm"] else 1,))
        result["fallbackChain"] = viable_chain
        print(json.dumps(result))
    except Exception as exc:  # noqa: BLE001 — surface any failure to caller as JSON
        print(json.dumps({"error": str(exc)}))
        sys.exit(1)
    finally:
        if temp_clone and args.cleanup:
            import shutil
            shutil.rmtree(temp_clone.parent, ignore_errors=True)


if __name__ == "__main__":
    main()
