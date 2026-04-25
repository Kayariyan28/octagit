"use client";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import OctopusIcon from "./OctopusIcon";

export interface RecommendationOption {
  label: string;
  tier: string;
  command_or_url: string;
  why: string;
}

export interface RecommendationPayload {
  kind?: "failure";
  summary: string;
  rootCause: string;
  recommended: RecommendationOption[];
  llmRationale: string | null;
  failures: Array<{ provider: string; model: string; reason: string; detail?: string }>;
}

/** Payload for the "This is what I got" success mode — the overlay shows the
 *  agent's final report inside the same speech cloud. */
export interface AnalysisReportPayload {
  kind: "success";
  /** The agent's final_output text (may contain newlines, code fences, etc.) */
  text: string;
}

type OverlayPayload = RecommendationPayload | AnalysisReportPayload;

interface Props {
  payload: OverlayPayload | null;
  onDismiss: () => void;
  /** When set, shows a "view context map" action inside the overlay so the
   *  user can inspect the partial repo graph without having to dismiss the
   *  overlay first. Called when the user clicks the action. */
  onOpenGraph?: () => void;
}

/** Streams text in character-by-character so the bubble feels alive. */
function useTypewriter(text: string, speed = 18, enabled = true): string {
  const [out, setOut] = useState("");
  useEffect(() => {
    if (!enabled) { setOut(text); return; }
    setOut("");
    let i = 0;
    const id = setInterval(() => {
      i += 1;
      setOut(text.slice(0, i));
      if (i >= text.length) clearInterval(id);
    }, speed);
    return () => clearInterval(id);
  }, [text, speed, enabled]);
  return out;
}

export default function OctopusRecommendationOverlay({ payload, onDismiss, onOpenGraph }: Props) {
  const [mounted, setMounted] = useState(false);
  // Reveal the recommendation list (or full report body) after the
  // typewriter intro finishes so the bubble feels like it's "thinking"
  // then producing the content.
  const [showOptions, setShowOptions] = useState(false);

  useEffect(() => { setMounted(true); }, []);

  // Reset reveal state whenever a new payload comes in.
  useEffect(() => {
    if (!payload) return;
    setShowOptions(false);
    const t = setTimeout(() => setShowOptions(true), 1400);
    return () => clearTimeout(t);
  }, [payload]);

  // Esc to dismiss
  useEffect(() => {
    if (!payload) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onDismiss(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [payload, onDismiss]);

  // Intro line changes per mode. "Don't lose hope" for recovery, "This is
  // what I got through checking" for successful / autoswitch analyses.
  const isSuccess = payload?.kind === "success";
  const intro = !payload
    ? ""
    : isSuccess
      ? "This is what I got through checking — here's the analysis:"
      : `Don't lose hope — ${(payload as RecommendationPayload).summary}`;
  const typedIntro = useTypewriter(intro, 22, !!payload);

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence>
      {payload && (
        <motion.div
          key="recovery-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
          className="fixed inset-0 z-[150] flex items-center justify-center p-4 font-mono font-light"
          style={{
            background: "rgba(0,0,0,0.55)",
            backdropFilter: "blur(14px) saturate(140%)",
            WebkitBackdropFilter: "blur(14px) saturate(140%)",
          }}
          onClick={onDismiss}
        >
          {/* The whole hero — octopus + speech cloud — anchored as one */}
          <motion.div
            key="recovery-hero"
            initial={{ opacity: 0, scale: 0.6, y: 30 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.7, y: 20 }}
            transition={{ type: "spring", damping: 14, stiffness: 180 }}
            className="relative flex flex-col md:flex-row items-center md:items-end gap-6 md:gap-10 max-w-[920px] w-full"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Animated growing octopus */}
            <motion.div
              className="relative shrink-0"
              animate={{
                scale: [1, 1.08, 1, 1.06, 1],
                rotate: [0, -4, 4, -2, 0],
                y: [0, -6, 0, -4, 0],
              }}
              transition={{ duration: 2.4, repeat: Infinity, ease: "easeInOut" }}
            >
              {/* glowing puddle under the octopus */}
              <motion.div
                className="absolute left-1/2 -translate-x-1/2 rounded-full"
                style={{
                  bottom: -22,
                  width: 140,
                  height: 18,
                  background:
                    "radial-gradient(ellipse, rgba(228,30,38,0.55) 0%, rgba(228,30,38,0) 70%)",
                  filter: "blur(6px)",
                }}
                animate={{ opacity: [0.55, 0.3, 0.55], scaleX: [1, 0.85, 1] }}
                transition={{ duration: 2.4, repeat: Infinity }}
              />
              <OctopusIcon size={170} color="#e41e26" />
            </motion.div>

            {/* Speech cloud — pops in after the octopus settles */}
            <motion.div
              initial={{ opacity: 0, scale: 0.4, x: -40 }}
              animate={{ opacity: 1, scale: 1, x: 0 }}
              transition={{ delay: 0.18, type: "spring", damping: 16, stiffness: 200 }}
              className="relative bg-[#0c0d10]/95 border border-white/10 rounded-3xl shadow-2xl px-6 py-5 md:px-7 md:py-6 max-w-[640px] w-full"
            >
              {/* Tail pointing back at the octopus (left side on md+, top on mobile) */}
              <span
                className="hidden md:block absolute left-[-14px] top-12 w-0 h-0"
                style={{
                  borderTop: "12px solid transparent",
                  borderBottom: "12px solid transparent",
                  borderRight: "14px solid rgba(255,255,255,0.10)",
                }}
              />
              <span
                className="hidden md:block absolute left-[-12px] top-[51px] w-0 h-0"
                style={{
                  borderTop: "10px solid transparent",
                  borderBottom: "10px solid transparent",
                  borderRight: "12px solid #0c0d10",
                }}
              />

              {/* Header */}
              <div className="flex items-start justify-between gap-3 pb-3 border-b border-white/5">
                <div>
                  <p className="text-[10px] text-white/40 uppercase tracking-widest">
                    OctaGit advisor
                  </p>
                  <p className="text-[15px] text-white mt-0.5">
                    {typedIntro}
                    {typedIntro.length < intro.length && (
                      <motion.span
                        className="inline-block w-[2px] h-3.5 bg-[#e41e26] align-middle ml-0.5"
                        animate={{ opacity: [1, 0, 1] }}
                        transition={{ duration: 0.6, repeat: Infinity }}
                      />
                    )}
                  </p>
                </div>
                <button
                  onClick={onDismiss}
                  className="text-white/40 hover:text-white/80 text-[18px] leading-none shrink-0"
                  aria-label="dismiss"
                >
                  ×
                </button>
              </div>

              {isSuccess ? (
                /* ── success mode: stream the agent's final report ────────── */
                <AnimatePresence>
                  {showOptions && (
                    <motion.div
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.3 }}
                      className="mt-3"
                    >
                      <div className="max-h-[55vh] overflow-y-auto pr-1">
                        <pre className="whitespace-pre-wrap break-words text-[11.5px] text-white/85 font-mono leading-relaxed">
                          {(payload as AnalysisReportPayload).text}
                        </pre>
                      </div>
                      {onOpenGraph && (
                        <button
                          onClick={onOpenGraph}
                          className="w-full mt-4 border border-[#e41e26]/40 bg-[#e41e26]/[0.06] hover:bg-[#e41e26]/15 rounded-lg px-4 py-3 text-left transition-colors flex items-center justify-between gap-3"
                        >
                          <div>
                            <p className="text-[12px] text-white font-medium">
                              View context map
                            </p>
                            <p className="text-[10px] text-white/55 mt-0.5">
                              3D terrain with zoom + waves, showing file dependencies + function/class structure.
                            </p>
                          </div>
                          <span className="text-[#e41e26] text-[13px]">→</span>
                        </button>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              ) : (
                /* ── failure mode: recovery recommendation ─────────────────── */
                <>
                  {/* Root cause */}
                  <p className="text-[11px] text-white/55 mt-3 italic leading-relaxed">
                    {(payload as RecommendationPayload).rootCause}
                  </p>

                  {/* LLM diagnosis if present */}
                  {(payload as RecommendationPayload).llmRationale && (
                    <motion.div
                      initial={{ opacity: 0 }}
                      animate={{ opacity: showOptions ? 1 : 0 }}
                      transition={{ duration: 0.4 }}
                      className="mt-4 border border-[#e41e26]/30 bg-[#e41e26]/[0.06] rounded-lg p-3"
                    >
                      <p className="text-[10px] text-[#e41e26] uppercase tracking-widest mb-1.5">
                        LLM diagnosis
                      </p>
                      <p className="text-[12px] text-white/80 leading-relaxed">
                        {(payload as RecommendationPayload).llmRationale}
                      </p>
                    </motion.div>
                  )}

                  {/* Recommended options stagger in */}
                  <AnimatePresence>
                    {showOptions && (
                      <motion.div
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.3 }}
                        className="mt-4 space-y-2"
                      >
                        <p className="text-[10px] text-white/40 uppercase tracking-widest">
                          Try one of these
                        </p>
                        {(payload as RecommendationPayload).recommended.map((opt, i) => (
                          <motion.div
                            key={i}
                            initial={{ opacity: 0, x: -10 }}
                            animate={{ opacity: 1, x: 0 }}
                            transition={{ delay: 0.18 + i * 0.12 }}
                            className="border border-white/10 rounded-lg p-3 hover:border-white/30 transition-colors"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0 flex-1">
                                <p className="text-[12.5px] text-white font-medium">{opt.label}</p>
                                <p className="text-[10px] text-white/45 mt-0.5">{opt.tier}</p>
                              </div>
                              <span className="text-[10px] text-[#e41e26] shrink-0">{i + 1}</span>
                            </div>
                            <code className="block mt-2 text-[11px] text-[#e41e26] font-mono break-all bg-black/30 rounded px-2 py-1">
                              {opt.command_or_url}
                            </code>
                            <p className="text-[10.5px] text-white/55 mt-2 leading-relaxed">{opt.why}</p>
                          </motion.div>
                        ))}
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {/* Jump to the context map even before dismissing the
                      overlay. The repo is still on disk (jobs.ts keeps it 5
                      min on failure) so the graph can still render whatever
                      was cloned — structural even without agent output. */}
                  {onOpenGraph && (
                    <button
                      onClick={onOpenGraph}
                      className="w-full mt-4 border border-[#e41e26]/40 bg-[#e41e26]/[0.06] hover:bg-[#e41e26]/15 rounded-lg px-4 py-3 text-left transition-colors flex items-center justify-between gap-3"
                    >
                      <div>
                        <p className="text-[12px] text-white font-medium">
                          View partial context map
                        </p>
                        <p className="text-[10px] text-white/55 mt-0.5">
                          The repo was cloned — see its structure even though the agent couldn't run.
                        </p>
                      </div>
                      <span className="text-[#e41e26] text-[13px]">→</span>
                    </button>
                  )}

                  {/* Footer: failures collapsible */}
                  <details className="mt-4 group">
                    <summary className="text-[10px] text-white/35 cursor-pointer hover:text-white/55 select-none">
                      <span className="mr-1.5 inline-block transition-transform group-open:rotate-90">▸</span>
                      What was tried ({(payload as RecommendationPayload).failures.length} attempts)
                    </summary>
                    <div className="mt-2 space-y-1 pl-4">
                      {(payload as RecommendationPayload).failures.map((f, i) => (
                        <div key={i} className="text-[10px] text-white/55 font-mono">
                          <span className="text-white/35">{i + 1}.</span> {f.provider}/{f.model}
                          {" → "}
                          <span className="text-[#e41e26]">{f.reason}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                </>
              )}
            </motion.div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
