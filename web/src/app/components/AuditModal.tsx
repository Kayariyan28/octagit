"use client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X, Sparkles, ExternalLink } from "lucide-react";

export interface AuditModel {
  provider: string;
  model: string;
  label: string;
  tiers: Record<string, number>;
  price: { input: number; output: number };
  priceSource:   "live" | "fallback" | "n/a";
  costUsd:       number;
  contextWindow: number;
  contextSource: "live" | "fallback";
  fitsContext:   boolean;
  minTier:       string | null;
  viable:        boolean;
  isUserSupplied?: boolean;
}

export interface AuditResult {
  repo: {
    fileCount:       number;
    totalChars:      number;
    estimatedTokens: number;
    effectiveTpm:    number;
    repoTokens:      number;
    perRequestBudgetFactor: number;
    runDurationMin:  number;
    maxTurns:        number;
    recommendedMaxTurns?: number;
  };
  pricing: {
    source: string | null;
    fetchedLive: boolean;
  };
  models:      AuditModel[];
  userModel:   (AuditModel & {
    tier: string;
    tierTpm: number | null;
    tpmOk: boolean;
    viableOnTier: boolean;
    tpmSource?: "probed" | "catalogue";
  }) | null;
  recommended: AuditModel | null;
  llmAudit?:   LlmAudit | null;
  /** Pre-validated fallback chain — only entries with real TPM headroom. */
  fallbackChain?: Array<{ provider: string; model: string; label: string; probedTpm: number | null }>;
  error?:      string;
}

export interface LlmAudit {
  recommendedModel: string;
  predictedTurns:   number;
  complexity:       "low" | "medium" | "high";
  riskFlags:        string[];
  rationale:        string;
  fallbackOK:       boolean;
  _meta?: { auditModel: string; inputTokens?: number; outputTokens?: number };
}

interface Props {
  open: boolean;
  repoUrl: string;
  provider: string;
  model: string;
  /** Forwarded to the auditor for live tier-detection (probes /v1/messages
   *  or /v1/chat/completions and reads x-ratelimit-limit-tokens header). */
  apiKey?: string;
  /** Forwarded so the LLM-powered audit agent has issue context. */
  issueText?: string;
  /** Multi-key Auto mode: keys the user already provided per provider. The
   *  modal uses these to skip the "needs new key" prompt when the
   *  recommended target's provider already has a key. */
  availableKeys?: { anthropic?: string; openai?: string; openrouter?: string };
  onClose: () => void;
  /**
   * Called with the approved provider + model, plus a provider-specific API
   * key when the user switched providers (the form's existing apiKey would be
   * wrong for the new provider). When the user narrows scope to a subpath
   * (because the full repo exceeds their budget), repoSubpath is set.
   */
  onApprove: (approved: {
    provider: string;
    model: string;
    apiKey?: string;
    repoSubpath?: string;
    pastedCode?: string;
    maxTurns?: number;
    knownTpmOverload?: boolean;
    auditorFallbackChain?: Array<{ provider: string; model: string }>;
  }) => void;
}

function fmtNum(n: number): string {
  return n.toLocaleString();
}

function fmtUsd(n: number): string {
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

export default function AuditModal({ open, repoUrl, provider, model, apiKey, issueText, availableKeys, onClose, onApprove }: Props) {
  const [audit,   setAudit]   = useState<AuditResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error,   setError]   = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);
  const [choice,  setChoice]  = useState<"user" | "recommended">("user");
  // Extra key the user must supply when the approved choice is on a provider
  // that differs from the one they picked on the form.
  const [switchKey, setSwitchKey] = useState("");
  // Optional subpath to narrow scope when the repo is too big for the
  // selected model's budget. If empty, the whole repo is analyzed.
  const [subpath, setSubpath] = useState("");
  // Optional pasted code section — alternative to subpath when the user
  // wants to point the analyst at a specific snippet they suspect is buggy.
  const [pastedCode, setPastedCode] = useState("");

  useEffect(() => { setMounted(true); }, []);

  useEffect(() => {
    if (!open) return;
    setLoading(true); setError(null); setAudit(null); setSwitchKey(""); setSubpath(""); setPastedCode("");
    fetch("/api/audit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl, provider, model, apiKey, issueText }),
    })
      .then(async (r) => {
        const json = await r.json();
        if (!r.ok || json.error) throw new Error(json.error ?? `audit failed (${r.status})`);
        return json as AuditResult;
      })
      .then((a) => {
        setAudit(a);
        // Default to the user's pick whenever it exists. Only auto-select the
        // recommended alternative when the user's pick is genuinely unusable
        // (context too small, TPM too low) AND the recommendation is on the
        // same provider — otherwise we'd silently switch providers, which is
        // the bug the user reported (Anthropic key → forced GPT-4.1).
        const userOk = a.userModel?.viableOnTier;
        const recOnSameProvider =
          a.recommended && a.userModel
            ? a.recommended.provider === a.userModel.provider
            : false;
        if (!userOk && a.recommended && (recOnSameProvider || !a.userModel)) {
          setChoice("recommended");
        } else {
          setChoice("user");
        }
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [open, repoUrl, provider, model, apiKey, issueText]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!mounted) return null;

  const user = audit?.userModel;
  const rec  = audit?.recommended;

  const approveUser = user ? { provider: user.provider, model: user.model } : null;
  const approveRec  = rec  ? { provider: rec.provider,  model: rec.model  } : null;

  // Honor the user's choice strictly. If they pick "user" we send their
  // selection even when not strictly viable — they may have narrowed scope
  // via the subpath input below, in which case the per-request budget no
  // longer matches the full-repo audit.
  const approveTarget =
    choice === "user" && approveUser  ? approveUser :
    choice === "recommended"          ? approveRec  :
    approveUser                       ? approveUser :
    approveRec;

  // If the approved target is on a different provider than the one the user
  // picked on the form, check whether they already have a key for it (Auto
  // mode collects multi-provider keys). Only prompt for a new key when no
  // existing key matches. Local providers (ollama) never need one.
  const targetProvider = approveTarget?.provider;
  const haveKeyForTarget =
    targetProvider === "anthropic"  ? !!availableKeys?.anthropic  :
    targetProvider === "openai"     ? !!availableKeys?.openai     :
    targetProvider === "openrouter" ? !!availableKeys?.openrouter :
    false;
  const needsNewKey =
    !!approveTarget &&
    approveTarget.provider !== provider &&
    approveTarget.provider !== "ollama" &&
    !haveKeyForTarget;
  const canSubmit   = !!approveTarget && (!needsNewKey || switchKey.length > 8);

  const providerLabel =
    targetProvider === "anthropic"  ? "Anthropic"  :
    targetProvider === "openai"     ? "OpenAI"     :
    targetProvider === "openrouter" ? "OpenRouter" :
    targetProvider ?? "";
  const keyPlaceholder =
    targetProvider === "anthropic"  ? "sk-ant-…" :
    targetProvider === "openrouter" ? "sk-or-…"  :
    "sk-…";

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="audit-backdrop"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          className="fixed inset-0 z-[120] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 font-mono font-light overflow-y-auto"
          onClick={onClose}
        >
          <motion.div
            key="audit-shell"
            initial={{ opacity: 0, scale: 0.97, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 12 }}
            transition={{ duration: 0.2 }}
            className="w-full max-w-[900px] bg-[#0c0d10] border border-white/10 rounded-[22px] overflow-hidden my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            {/* header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-white/5">
              <div className="flex items-center gap-3">
                <span className="w-8 h-8 rounded-full bg-[#e41e26]/15 flex items-center justify-center">
                  <Sparkles size={14} className="text-[#e41e26]" />
                </span>
                <div>
                  <p className="text-[13px] text-white">Pre-flight audit</p>
                  <p className="text-[11px] text-white/40">Live pricing · token budget · model viability</p>
                </div>
              </div>
              <button
                onClick={onClose}
                className="w-8 h-8 rounded-full bg-white/5 hover:bg-[#e41e26]/20 hover:text-[#e41e26] flex items-center justify-center text-white/60 transition-colors"
                aria-label="close"
              >
                <X size={14} />
              </button>
            </div>

            {/* body */}
            <div className="px-6 py-5 space-y-5">
              {loading && (
                <div className="py-8 flex items-center justify-center gap-3">
                  <motion.span
                    className="w-4 h-4 border-2 border-[#e41e26] border-t-transparent rounded-full"
                    animate={{ rotate: 360 }}
                    transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
                  />
                  <span className="text-[12px] text-white/60">
                    Cloning repo · fetching live prices · probing your key tiers · LLM audit…
                  </span>
                </div>
              )}

              {error && (
                <div className="py-6 text-center">
                  <p className="text-[12px] text-[#e41e26]">Audit failed: {error}</p>
                  <p className="text-[11px] text-white/40 mt-1">
                    You can still proceed, but no viability check was performed.
                  </p>
                </div>
              )}

              {audit && !audit.error && (
                <>
                  {/* Repo stats */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                    <Stat label="Files"          value={fmtNum(audit.repo.fileCount)} />
                    <Stat label="Repo tokens"    value={fmtNum(audit.repo.repoTokens)}    hint="≈ 1 token per 4 chars" />
                    <Stat label="Burst TPM"      value={fmtNum(audit.repo.effectiveTpm)}  hint="rate-limit test" />
                    <Stat label="Per-req budget" value={`${Math.round(audit.repo.perRequestBudgetFactor * 100)}%`} hint="of ctx window kept free for output" />
                  </div>

                  {/* Pricing source badge */}
                  <div className="flex items-center gap-2 text-[10px] text-white/40">
                    <span className={`w-1.5 h-1.5 rounded-full ${audit.pricing.fetchedLive ? "bg-[#e41e26]" : "bg-white/30"}`} />
                    {audit.pricing.fetchedLive
                      ? "Live prices from LiteLLM registry"
                      : "Using bundled fallback prices — live fetch failed"}
                    {audit.pricing.source && (
                      <a
                        href={audit.pricing.source}
                        target="_blank" rel="noreferrer"
                        className="flex items-center gap-1 hover:text-white/70 underline"
                      >
                        source <ExternalLink size={10} />
                      </a>
                    )}
                  </div>

                  {/* LLM-powered audit verdict — only shown when an Anthropic
                      key is present and the audit agent succeeded. */}
                  {audit.llmAudit && (
                    <div className="border border-[#e41e26]/30 bg-[#e41e26]/[0.05] rounded-lg p-4 space-y-2">
                      <div className="flex items-center gap-2">
                        <span className="text-[#e41e26] text-[12px]">◆</span>
                        <span className="text-[11px] text-white/85 font-medium">
                          LLM auditor (Claude Haiku) verdict
                        </span>
                        <span className="ml-auto text-[10px] text-white/35">
                          complexity: <span className="text-white/70">{audit.llmAudit.complexity}</span>
                          {audit.llmAudit._meta?.inputTokens && (
                            <span className="ml-2">· {audit.llmAudit._meta.inputTokens} tok in</span>
                          )}
                        </span>
                      </div>
                      <p className="text-[11px] text-white/75 leading-relaxed">
                        {audit.llmAudit.rationale}
                      </p>
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-white/55">
                        <span>recommends: <span className="text-white/85 font-mono">{audit.llmAudit.recommendedModel}</span></span>
                        <span>predicted turns: <span className="text-white/85">{audit.llmAudit.predictedTurns}</span></span>
                        <span>fallback ok: <span className="text-white/85">{audit.llmAudit.fallbackOK ? "yes" : "no"}</span></span>
                      </div>
                      {audit.llmAudit.riskFlags?.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {audit.llmAudit.riskFlags.map((flag) => (
                            <span key={flag} className="text-[9px] px-2 py-0.5 rounded-full bg-white/10 text-white/70">
                              {flag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* User's current choice */}
                  {user && (
                    <ChoiceRow
                      selected={choice === "user"}
                      onSelect={() => user.viableOnTier && setChoice("user")}
                      disabled={!user.viableOnTier}
                      heading="Your selection"
                      subheading={user.label}
                      tpmLimit={user.tierTpm}
                      repoTpm={audit.repo.effectiveTpm}
                      repoTokens={audit.repo.repoTokens}
                      contextWindow={user.contextWindow}
                      fitsContext={user.fitsContext}
                      tpmOk={user.tpmOk}
                      costUsd={user.costUsd}
                      price={user.price}
                      viable={user.viableOnTier}
                      tierName={user.tpmSource === "probed" ? "detected" : user.tier}
                    />
                  )}

                  {/* Recommended alternative */}
                  {rec && (!user || rec.model !== user.model) && (
                    <ChoiceRow
                      selected={choice === "recommended"}
                      onSelect={() => setChoice("recommended")}
                      heading={
                        user && !user.fitsContext
                          ? "Recommended (your pick's context window is too small)"
                          : user && !user.tpmOk
                          ? "Recommended (your pick's TPM limit is too low)"
                          : "Cheapest viable alternative"
                      }
                      subheading={rec.label}
                      tpmLimit={rec.minTier ? rec.tiers[rec.minTier] : null}
                      repoTpm={audit.repo.effectiveTpm}
                      repoTokens={audit.repo.repoTokens}
                      contextWindow={rec.contextWindow}
                      fitsContext={rec.fitsContext}
                      tpmOk
                      costUsd={rec.costUsd}
                      price={rec.price}
                      viable
                      tierName={rec.minTier ?? "?"}
                    />
                  )}

                  {needsNewKey && approveTarget && (
                    <div className="border border-[#e41e26]/30 bg-[#e41e26]/[0.05] rounded-lg p-4 space-y-2">
                      <p className="text-[11px] text-[#e41e26] font-medium">
                        Different provider — a {providerLabel} API key is required.
                      </p>
                      <p className="text-[10px] text-white/45">
                        The key you entered on the form is for a different provider and won&apos;t work with {approveTarget.model}.
                      </p>
                      <input
                        type="password"
                        value={switchKey}
                        onChange={(e) => setSwitchKey(e.target.value)}
                        placeholder={keyPlaceholder}
                        className="w-full bg-transparent border border-white/15 rounded-full px-4 py-2 text-white text-[12px] placeholder:text-white/25 focus:outline-none focus:border-[#e41e26]/60 transition-colors"
                        autoFocus
                      />
                    </div>
                  )}

                  {/* Scope narrowing — shown when the repo is too big for the
                      currently selected option. Lets the user point the analysis
                      at a subdirectory or single file so the analyst stays under
                      the chosen model's context budget. */}
                  {(user && !user.fitsContext) || (!user && rec && !rec.fitsContext) || (!rec && !user?.viableOnTier) ? (
                    <div className="border border-white/15 bg-white/[0.02] rounded-lg p-4 space-y-2">
                      <p className="text-[11px] text-white font-medium">
                        Repo too large? Narrow the scope.
                      </p>
                      <p className="text-[10px] text-white/45">
                        Enter a subdirectory or file path inside the repo (e.g. <span className="font-mono">src/api</span> or
                        <span className="font-mono"> issue2pr/audit.py</span>). The analyst will only inspect that subset,
                        and the context graph will map the analyzed portion in detail.
                      </p>
                      <input
                        type="text"
                        value={subpath}
                        onChange={(e) => setSubpath(e.target.value)}
                        placeholder="src/api  (leave blank to analyze whole repo)"
                        className="w-full bg-transparent border border-white/15 rounded-full px-4 py-2 text-white text-[12px] font-mono placeholder:text-white/25 focus:outline-none focus:border-white/40 transition-colors"
                      />
                      <p className="text-[10px] text-white/35 pt-2">
                        — or — paste the exact section you suspect (overrides subpath; written
                        to <span className="font-mono">__pasted__.txt</span> inside the analysis target):
                      </p>
                      <textarea
                        rows={4}
                        value={pastedCode}
                        onChange={(e) => setPastedCode(e.target.value)}
                        placeholder="paste a few lines of code here…"
                        className="w-full bg-transparent border border-white/15 rounded-lg px-4 py-2 text-white text-[12px] font-mono placeholder:text-white/25 focus:outline-none focus:border-white/40 transition-colors resize-none"
                      />
                    </div>
                  ) : null}

                  {!rec && (!user || !user.viableOnTier) && (
                    <div className="border border-[#e41e26]/30 bg-[#e41e26]/5 rounded-lg p-4">
                      <p className="text-[12px] text-[#e41e26] font-medium">No viable model found</p>
                      <p className="text-[11px] text-white/50 mt-1">
                        This repository exceeds every model&apos;s TPM limit in the catalogue.
                        Use the scope-narrowing input above, point at a subdirectory, or
                        upgrade to a higher API tier.
                      </p>
                    </div>
                  )}

                  {/* Full matrix */}
                  <details className="group">
                    <summary className="cursor-pointer text-[11px] text-white/50 hover:text-white/80 select-none">
                      <span className="mr-2 text-[#e41e26] group-open:rotate-90 inline-block transition-transform">▸</span>
                      Full model catalogue ({audit.models.length})
                    </summary>
                    <div className="mt-3 overflow-x-auto">
                      <table className="w-full text-[11px]">
                        <thead className="text-white/40">
                          <tr className="text-left">
                            <th className="font-normal py-1.5">model</th>
                            <th className="font-normal py-1.5">min tier</th>
                            <th className="font-normal py-1.5">in/out</th>
                            <th className="font-normal py-1.5 text-right">cost</th>
                            <th className="font-normal py-1.5">price</th>
                          </tr>
                        </thead>
                        <tbody className="text-white/80">
                          {audit.models.map((m) => (
                            <tr key={m.model} className="border-t border-white/5">
                              <td className="py-1.5 font-mono">{m.label}</td>
                              <td className="py-1.5">
                                {m.viable
                                  ? <span className="text-white/85">{m.minTier}</span>
                                  : <span className="text-[#e41e26]">unreachable</span>}
                              </td>
                              <td className="py-1.5 font-mono tabular-nums text-white/50">
                                ${m.price.input}/${m.price.output}
                              </td>
                              <td className="py-1.5 font-mono tabular-nums text-right">{fmtUsd(m.costUsd)}</td>
                              <td className="py-1.5 text-white/40">{m.priceSource}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                </>
              )}
            </div>

            {/* footer */}
            <div className="flex items-center justify-between px-6 py-4 border-t border-white/5">
              <p className="text-[10px] text-white/35">
                Cost estimates assume input-heavy agent runs (~20% output tokens).
              </p>
              <div className="flex items-center gap-2">
                <button
                  onClick={onClose}
                  className="px-4 py-1.5 rounded-full border border-white/15 text-[11px] text-white/60 hover:bg-white/5 transition-colors"
                >
                  cancel
                </button>
                <button
                  disabled={!canSubmit}
                  onClick={() => {
                    if (!approveTarget) return;
                    // Pick the right API key for the chosen target. Priority:
                    //   1. switchKey if user typed a new one (needsNewKey path)
                    //   2. Matching key from availableKeys (Auto mode collected it)
                    //   3. undefined → form keeps its existing apiKey
                    let resolvedKey: string | undefined;
                    if (needsNewKey && switchKey) {
                      resolvedKey = switchKey;
                    } else if (targetProvider && availableKeys) {
                      resolvedKey =
                        targetProvider === "anthropic"  ? availableKeys.anthropic  :
                        targetProvider === "openai"     ? availableKeys.openai     :
                        targetProvider === "openrouter" ? availableKeys.openrouter :
                        undefined;
                    }
                    onApprove({
                      ...approveTarget,
                      apiKey: resolvedKey,
                      repoSubpath: subpath.trim() || undefined,
                      pastedCode: pastedCode.trim() || undefined,
                      maxTurns: audit?.repo.recommendedMaxTurns,
                      // If user proceeds despite a viability warning, tell the
                      // analyst so it bails fast on the inevitable rate-limit
                      // instead of waiting 60s for a guaranteed second 429.
                      knownTpmOverload:
                        choice === "user" && user != null && !user.viableOnTier,
                      // Pass the auditor's pre-validated fallback chain so the
                      // backend uses real-TPM-viable hops, not the heuristic chain.
                      auditorFallbackChain: audit?.fallbackChain?.map((c) => ({
                        provider: c.provider,
                        model:    c.model,
                      })),
                    });
                  }}
                  className="px-5 py-1.5 rounded-full border border-[#e41e26]/60 text-[11px] text-[#e41e26] hover:bg-[#e41e26]/10 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                >
                  continue →
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

function Stat({ label, value, hint }: { readonly label: string; readonly value: string; readonly hint?: string }) {
  return (
    <div className="rounded-lg bg-white/[0.03] border border-white/5 px-3 py-2.5">
      <p className="text-[10px] text-white/40 uppercase tracking-widest">{label}</p>
      <p className="text-[13px] text-white font-mono tabular-nums mt-0.5">{value}</p>
      {hint && <p className="text-[9px] text-white/30 mt-0.5">{hint}</p>}
    </div>
  );
}

function ChoiceRow({
  selected, onSelect, disabled,
  heading, subheading,
  tpmLimit, repoTpm, repoTokens, contextWindow, fitsContext, tpmOk,
  costUsd, price, viable, tierName,
}: {
  readonly selected: boolean;
  readonly onSelect: () => void;
  readonly disabled?: boolean;
  readonly heading: string;
  readonly subheading: string;
  readonly tpmLimit: number | null;
  readonly repoTpm: number;
  readonly repoTokens: number;
  readonly contextWindow: number;
  readonly fitsContext: boolean;
  readonly tpmOk: boolean;
  readonly costUsd: number;
  readonly price: { input: number; output: number };
  readonly viable: boolean;
  readonly tierName: string;
}) {
  const ctxHint = contextWindow >= 1_000_000
    ? `${(contextWindow / 1_000_000).toFixed(0)}M`
    : `${(contextWindow / 1000).toFixed(0)}K`;
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      className={`w-full text-left border rounded-xl p-4 transition-colors
        ${selected && !disabled ? "border-[#e41e26]/60 bg-[#e41e26]/[0.05]" : "border-white/10 hover:border-white/25"}
        ${disabled ? "opacity-60 cursor-not-allowed" : "cursor-pointer"}`}
    >
      <div className="flex items-start gap-3">
        <span className={`mt-1 w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center flex-shrink-0
          ${selected && !disabled ? "border-[#e41e26]" : "border-white/30"}`}>
          {selected && !disabled && <span className="w-1.5 h-1.5 rounded-full bg-[#e41e26]" />}
        </span>
        <div className="flex-1 min-w-0">
          <p className="text-[10px] text-white/40 uppercase tracking-widest">{heading}</p>
          <p className="text-[13px] text-white mt-0.5">{subheading}</p>
          <div className="flex flex-wrap gap-x-5 gap-y-1 mt-2 text-[11px]">
            <span className="text-white/50">
              tier: <span className="text-white/80">{tierName}</span>
            </span>
            <span className={tpmOk ? "text-white/50" : "text-[#e41e26]"}>
              tpm: <span className="tabular-nums">{tpmLimit ? fmtNum(tpmLimit) : "?"}</span>
              <span className="opacity-70"> vs repo {fmtNum(repoTpm)}</span>
            </span>
            <span className={fitsContext ? "text-white/50" : "text-[#e41e26]"}>
              ctx: <span className="tabular-nums">{ctxHint}</span>
              <span className="opacity-70"> vs repo {fmtNum(repoTokens)}</span>
            </span>
            <span className="text-white/50">
              price: <span className="text-white/80 tabular-nums">${price.input}/${price.output}/Mtok</span>
            </span>
            <span className="text-white/50">
              est. cost: <span className="tabular-nums" style={{ color: "#e41e26" }}>{fmtUsd(costUsd)}</span>
            </span>
          </div>
        </div>
        <span className={`text-[10px] px-2 py-0.5 rounded-full whitespace-nowrap ${viable ? "bg-white/10 text-white/80" : "bg-[#e41e26]/15 text-[#e41e26]"}`}>
          {viable ? "viable" : !fitsContext ? "ctx too small" : "over limit"}
        </span>
      </div>
    </button>
  );
}
