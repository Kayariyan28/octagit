"use client";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X, Layers, Map as MapIcon, MoreHorizontal, Compass, Upload } from "lucide-react";
import RepoTerrain3D, { type PinInfo, type RepoTerrainData } from "./RepoTerrain3D";
import OctopusIcon from "./OctopusIcon";

interface LogEntry {
  id: string;
  kind: "start" | "camp" | "edit" | "test";
  label: string;
  path: string;
  time: string;
}

export interface FallbackPayload {
  /** Chain attempts from the recovery recommendation (failure case). */
  failures?: Array<{ provider: string; model: string; reason: string; detail?: string }>;
  /** Final report text (success case) — used to extract file mentions. */
  reportText?: string;
  /** Recommended next-step models (appended as satellite nodes). */
  recommended?: Array<{ label: string }>;
  /** Optional headline to show in the map when no real graph is available. */
  summary?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  jobId: string;
  /** When the /api/graph/<jobId> endpoint errors (demo mode, expired clone,
   *  server restart), synthesize a graph from whatever we already have in
   *  the advisor overlay payload — so the map never shows a bare error. */
  fallback?: FallbackPayload;
}

/** Build a RepoTerrainData from the advisor payload so the 3D terrain can
 *  render *something* even when the backend graph endpoint has nothing to
 *  serve (job expired, demo mode, server restarted). The result is a
 *  constellation of the models that were tried + any files mentioned in
 *  the final report, arranged radially. */
function synthesizeFallbackGraph(fb: FallbackPayload): RepoTerrainData {
  type GNode = {
    id: string; name: string; path: string; type: string; color: string;
    importance: number; lines: number;
  };
  type GEdge = { source: string; target: string };

  const nodes: GNode[] = [];
  const edges: GEdge[] = [];

  // Centre node — the "peak" is whatever summary / tag we have.
  const peakId = "__center__";
  nodes.push({
    id: peakId,
    name: fb.summary?.slice(0, 40) || "Analysis result",
    path: "(synthesized from available data)",
    type: "docs",
    color: "#e41e26",
    importance: 1.0,
    lines: 0,
  });

  // Failure chain → one node per hop, colored by reason.
  const reasonColor: Record<string, string> = {
    "rate-limited":      "#e41e26",
    "context-too-small": "#f59e0b",
    "hallucinated":      "#f97316",
    "timeout":           "#8b5cf6",
    "error":             "#6b7280",
    "setup-failed":      "#6b7280",
  };
  (fb.failures ?? []).forEach((f, i) => {
    const id = `hop/${i}/${f.provider}/${f.model}`;
    nodes.push({
      id,
      name: `${f.provider}/${f.model.split("/").pop()}`,
      path: `attempt ${i + 1}: ${f.reason}`,
      type: f.reason === "rate-limited" ? "test" : "config",
      color: reasonColor[f.reason] ?? "#6b7280",
      importance: Math.max(0.2, 0.9 - i * 0.15),
      lines: 1,
    });
    edges.push({ source: peakId, target: id });
    if (i > 0) {
      // Chain edge so the sequence is visible as a path
      const prev = `hop/${i - 1}/${fb.failures![i - 1].provider}/${fb.failures![i - 1].model}`;
      edges.push({ source: prev, target: id });
    }
  });

  // Recommended next steps → satellite nodes (green/teal).
  (fb.recommended ?? []).forEach((r, i) => {
    const id = `rec/${i}`;
    nodes.push({
      id,
      name: r.label.split(/[(:]/)[0].trim().slice(0, 28),
      path: r.label,
      type: "docs",
      color: "#22c55e",
      importance: 0.4,
      lines: 1,
    });
    edges.push({ source: peakId, target: id });
  });

  // File mentions parsed out of the final-report text — if we see any
  // "src/foo.py" or similar, those become file nodes.
  if (fb.reportText) {
    const fileRe = /[\w./-]+\.(?:py|ts|tsx|js|jsx|go|rs|md|yml|yaml|json)(?=\s|$|[:,)])/g;
    const seen = new Set<string>();
    const matches = fb.reportText.match(fileRe) ?? [];
    matches.slice(0, 12).forEach((p, i) => {
      if (seen.has(p)) return;
      seen.add(p);
      const id = `file/${p}`;
      nodes.push({
        id,
        name: p.split("/").pop() ?? p,
        path: p,
        type: p.endsWith(".md") ? "docs"
          : (/\.(ts|tsx|js|jsx)$/.test(p) ? "typescript"
          : /\.py$/.test(p) ? "python"
          : "other"),
        color: "#60a5fa",
        importance: 0.35 + (1 - i / matches.length) * 0.3,
        lines: 1,
      });
      edges.push({ source: peakId, target: id });
    });
  }

  return {
    nodes,
    edges,
    stats: {
      total_files: nodes.length,
      total_edges: edges.length,
      languages: {},
    },
  };
}

const PIN_KIND_LABEL: Record<PinInfo["kind"], string> = {
  peak:    "Peak · most central file",
  entry:   "Entry · program entrypoint",
  test:    "Test · test or spec file",
  config:  "Config · build or tooling config",
  docs:    "Docs · README / documentation",
  hotspot: "Hotspot · high-connectivity file",
};

function fmtTime(i: number): string {
  const base = new Date();
  base.setMinutes(base.getMinutes() - i * 7);
  return base.toTimeString().slice(0, 5);
}

export default function RepoTerrainModal({ open, onClose, jobId, fallback }: Props) {
  const [data, setData]     = useState<RepoTerrainData | null>(null);
  const [error, setError]   = useState<string | null>(null);
  const [usedFallback, setUsedFallback] = useState(false);
  const [loading, setLoading] = useState(true);
  // Fallback payload read via ref so the fetch-effect doesn't re-fire every
  // time the parent re-renders (the `fallback={{...}}` object literal is a
  // fresh reference each render, which otherwise triggers an infinite loop).
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;
  const [selectedPin, setSelectedPin] = useState<PinInfo | null>(null);
  const [mounted, setMounted] = useState(false);
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const [dims, setDims] = useState({ w: 900, h: 520 });

  // portal needs window
  useEffect(() => { setMounted(true); }, []);

  // measure the canvas area — only adopt non-zero measurements so a brief
  // pre-paint zero-width measurement doesn't blank the canvas (the
  // dims.w > 0 guard further down would otherwise hide it indefinitely).
  useEffect(() => {
    if (!open) return;
    const el = canvasContainerRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0) setDims({ w, h });
    };
    const ro = new ResizeObserver(update);
    ro.observe(el);
    update();
    return () => ro.disconnect();
  }, [open]);

  // fetch graph data when opening; fall back to synthesizing from the
  // advisor payload if the backend endpoint has nothing to serve.
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setError(null);
    setData(null);
    setUsedFallback(false);
    fetch(`/api/graph/${jobId}`)
      .then(async (r) => {
        const json = await r.json();
        if (!r.ok) throw new Error(json.error ?? "Failed to load graph");
        // Defensive: backend returned a 200 but malformed body. Treat as
        // failure so we fall through to the synthesized fallback below.
        if (!json || !Array.isArray(json.nodes)) {
          throw new Error("Graph response had no nodes array");
        }
        return json as RepoTerrainData;
      })
      .then((real) => {
        setData(real);
        setUsedFallback(false);
      })
      .catch((e: Error) => {
        // Real graph unavailable. If the advisor passed us fallback data,
        // synthesize a graph so the user still sees the animated terrain.
        const fb = fallbackRef.current;
        if (fb && (fb.failures?.length || fb.reportText || fb.recommended?.length)) {
          setData(synthesizeFallbackGraph(fb));
          setUsedFallback(true);
          setError(null);
        } else {
          setError(e.message);
        }
      })
      .finally(() => setLoading(false));
    // `fallback` is intentionally excluded — we read it via ref to avoid the
    // infinite fetch loop caused by the parent passing a fresh object literal
    // on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, jobId]);

  // esc to close
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Build synthetic log entries from graph + pins
  const log: LogEntry[] = (data?.nodes ?? [])
    .slice()
    .sort((a, b) => b.importance - a.importance)
    .slice(0, 6)
    .map((n, i) => ({
      id: n.id,
      kind: i === 0 ? "start" : (i === 1 ? "camp" : (n.type === "test" ? "test" : "edit")),
      label: i === 0 ? "Started to climb" : (i === 1 ? "First camp" : (n.type === "test" ? "Test run" : "File edit")),
      path: n.path,
      time: fmtTime(i),
    }));

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="terrain-backdrop"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-[100] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 md:p-6 font-mono font-light overflow-y-auto"
          onClick={onClose}
        >
          <motion.div
            key="terrain-shell"
            initial={{ opacity: 0, scale: 0.97, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 10 }}
            transition={{ duration: 0.22 }}
            className="w-full max-w-[1200px] max-h-[95vh] flex flex-col gap-3 my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            {/* ─── Map panel ─────────────────────────────────────────────── */}
            <div className="bg-[#0c0d10] border border-white/5 rounded-[22px] overflow-hidden shadow-2xl">
              {/* header */}
              <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/5">
                <div className="flex items-center gap-3">
                  <span className="w-8 h-8 rounded-full bg-white/5 border border-white/10 flex items-center justify-center">
                    <Compass size={15} className="text-white/70" />
                  </span>
                  <span className="text-[13px] text-white">Route covered</span>
                  <span className="text-white/20">|</span>
                  <span className="text-[13px] text-white/45">New view</span>
                </div>
                <div className="flex items-center gap-1">
                  {[Layers, Upload, MapIcon, MoreHorizontal].map((Icon, i) => (
                    <button key={i} className="w-8 h-8 rounded-full bg-white/5 border border-white/5 hover:bg-white/10 flex items-center justify-center text-white/60 transition-colors">
                      <Icon size={14} />
                    </button>
                  ))}
                  <button
                    onClick={onClose}
                    className="ml-1 w-8 h-8 rounded-full bg-white/5 border border-white/5 hover:bg-[#e41e26]/20 hover:border-[#e41e26]/40 flex items-center justify-center text-white/60 hover:text-[#e41e26] transition-colors"
                    aria-label="close"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>

              {/* terrain canvas area */}
              <div
                ref={canvasContainerRef}
                className="relative bg-gradient-to-b from-[#0c0d10] via-[#0a0b0e] to-[#111316] h-[min(520px,55vh)]"
              >
                {/* subtle grain overlay */}
                <div
                  className="absolute inset-0 pointer-events-none opacity-[0.07] mix-blend-overlay"
                  style={{
                    backgroundImage: "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 0.5 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>\")",
                  }}
                />

                {loading && (
                  <div className="absolute inset-0 flex items-center justify-center">
                    <div className="text-center space-y-3">
                      <motion.div
                        className="w-8 h-8 border-2 border-[#e41e26] border-t-transparent rounded-full mx-auto"
                        animate={{ rotate: 360 }}
                        transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
                      />
                      <p className="text-[11px] text-white/40">Mapping context terrain…</p>
                    </div>
                  </div>
                )}

                {error && (
                  <div className="absolute inset-0 flex items-center justify-center">
                    <p className="text-[11px] text-[#e41e26]">Graph error: {error}</p>
                  </div>
                )}

                {data && Array.isArray(data.nodes) && data.nodes.length > 0 && dims.w > 0 && (
                  <>
                    <RepoTerrain3D
                      data={data}
                      width={dims.w}
                      height={dims.h}
                      onPinClick={setSelectedPin}
                      selectedPinId={selectedPin?.id ?? null}
                    />
                    {usedFallback && (
                      <div className="absolute top-3 left-3 bg-black/60 border border-white/15 rounded-full px-3 py-1 text-[10px] text-white/65 font-mono pointer-events-none">
                        ◇ synthesized view — live repo clone unavailable
                      </div>
                    )}
                  </>
                )}

                {data && (!Array.isArray(data.nodes) || data.nodes.length === 0) && (
                  <div className="absolute inset-0 flex items-center justify-center">
                    <p className="text-[11px] text-white/30">No source files found in repo.</p>
                  </div>
                )}

                {/* bottom legend */}
                <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-5 px-4 py-1.5 rounded-full bg-black/50 border border-white/5 backdrop-blur">
                  {(["peak","entry","test","docs","config","hotspot"] as PinInfo["kind"][]).map((k) => (
                    <span key={k} className="flex items-center gap-1.5 text-[10px] text-white/55">
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ background: k === "peak" ? "#f4f4f4" : k === "entry" ? "#e41e26" : k === "test" ? "#e41e26" : k === "docs" ? "#c9d1d9" : k === "config" ? "#6b7280" : "#8b95a1" }}
                      />
                      {k}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* ─── Climbing log panel ───────────────────────────────────── */}
            <div className="bg-[#0c0d10] border border-white/5 rounded-[22px] overflow-hidden shadow-2xl">
              <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/5">
                <div className="flex items-center gap-3">
                  <span className="w-8 h-8 rounded-full bg-white/5 border border-white/10 flex items-center justify-center">
                    <OctopusIcon size={16} color="#e41e26" />
                  </span>
                  <span className="text-[13px] text-white">Climbing log</span>
                  <span className="text-white/20">|</span>
                  <span className="text-[13px] text-white/45">Archived</span>
                </div>
                <div className="flex items-center gap-1">
                  <button className="w-8 h-8 rounded-full bg-white/5 border border-white/5 hover:bg-white/10 flex items-center justify-center text-white/60 transition-colors">
                    <Upload size={14} />
                  </button>
                  <button className="w-8 h-8 rounded-full bg-white/5 border border-white/5 hover:bg-white/10 flex items-center justify-center text-white/60 transition-colors">
                    <MoreHorizontal size={14} />
                  </button>
                </div>
              </div>

              <div className="px-5 py-4 max-h-[28vh] overflow-y-auto">
                {selectedPin ? (
                  <div className="flex items-start gap-4 p-3 rounded-lg bg-white/[0.02] border border-white/5">
                    <span
                      className="mt-1 w-7 h-7 rounded-full flex items-center justify-center text-black text-[11px] font-medium"
                      style={{ background: selectedPin.color }}
                    >
                      {selectedPin.kind === "peak" ? "F" : selectedPin.kind[0].toUpperCase()}
                    </span>
                    <div className="flex-1">
                      <p className="text-[13px] text-white">{selectedPin.label}</p>
                      <p className="text-[11px] text-white/40 mt-0.5">{PIN_KIND_LABEL[selectedPin.kind]}</p>
                    </div>
                    <button
                      onClick={() => setSelectedPin(null)}
                      className="text-[11px] text-white/40 hover:text-white/70"
                    >
                      clear
                    </button>
                  </div>
                ) : (
                  <ul className="divide-y divide-white/5">
                    {log.map((entry) => (
                      <li key={entry.id} className="flex items-center gap-4 py-3">
                        <span
                          className="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-medium text-black"
                          style={{
                            background:
                              entry.kind === "start" ? "#f4f4f4" :
                              entry.kind === "camp"  ? "#4aa3d9" :
                              entry.kind === "test"  ? "#f97316" : "#e41e26",
                          }}
                        >
                          {entry.kind[0].toUpperCase()}
                        </span>
                        <div className="flex-1 min-w-0">
                          <p className="text-[13px] text-white truncate">{entry.label}</p>
                          <p className="text-[11px] text-white/40 mt-0.5">{entry.path}</p>
                        </div>
                        <span className="text-[11px] text-white/40 tabular-nums">{entry.time}</span>
                      </li>
                    ))}
                    {log.length === 0 && !loading && (
                      <li className="py-6 text-center text-[11px] text-white/30">
                        No entries yet.
                      </li>
                    )}
                  </ul>
                )}
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
