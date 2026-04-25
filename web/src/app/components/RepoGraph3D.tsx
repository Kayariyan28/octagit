"use client";
import { useEffect, useRef, useState, useCallback } from "react";
import dynamic from "next/dynamic";
import { motion, AnimatePresence } from "framer-motion";

// Avoid SSR — Three.js requires window/document
const ForceGraph3D = dynamic(
  () => import("react-force-graph-3d"),
  { ssr: false },
);

// ── types ──────────────────────────────────────────────────────────────────
interface GNode {
  id: string;
  name: string;
  path: string;
  type: string;
  color: string;
  val: number;
  importance: number;
  lines: number;
  fx: number;
  fy: number;
  fz: number;
}

interface GEdge {
  source: string;
  target: string;
  value: number;
}

interface GraphData {
  nodes: GNode[];
  edges: GEdge[];
  stats: {
    total_files: number;
    total_edges: number;
    languages:   Record<string, number>;
  };
}

// ── legend data ────────────────────────────────────────────────────────────
const TYPE_COLORS: Record<string, string> = {
  python:     "#e41e26",
  typescript: "#3b82f6",
  javascript: "#f7df1e",
  go:         "#00add8",
  rust:       "#f97316",
  test:       "#ff6b35",
  config:     "#6b7280",
  docs:       "#a855f7",
  other:      "#374151",
};

// ── component ──────────────────────────────────────────────────────────────
export default function RepoGraph3D({ jobId }: { jobId: string }) {
  const [graph,        setGraph]        = useState<GraphData | null>(null);
  const [loading,      setLoading]      = useState(true);
  const [error,        setError]        = useState<string | null>(null);
  const [selected,     setSelected]     = useState<GNode | null>(null);
  const [highlighted,  setHighlighted]  = useState<Set<string>>(new Set());
  const containerRef                    = useRef<HTMLDivElement>(null);
  const [dims,         setDims]         = useState({ w: 800, h: 520 });

  // track container size
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setDims({ w: el.clientWidth, h: el.clientHeight }),
    );
    ro.observe(el);
    setDims({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // fetch graph data
  useEffect(() => {
    setLoading(true);
    setError(null);
    fetch(`/api/graph/${jobId}`)
      .then(async (r) => {
        const data = await r.json();
        if (!r.ok) throw new Error(data.error ?? "Failed to load graph");
        return data as GraphData;
      })
      .then(setGraph)
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [jobId]);

  const handleNodeClick = useCallback((node: object) => {
    const n = node as GNode;
    setSelected(n);
    // highlight the clicked node + its direct neighbours
    const nbrs = new Set([n.id]);
    graph?.edges.forEach((e) => {
      const src = typeof e.source === "object" ? (e.source as GNode).id : e.source;
      const tgt = typeof e.target === "object" ? (e.target as GNode).id : e.target;
      if (src === n.id) nbrs.add(tgt);
      if (tgt === n.id) nbrs.add(src);
    });
    setHighlighted(nbrs);
  }, [graph]);

  const handleBackgroundClick = useCallback(() => {
    setSelected(null);
    setHighlighted(new Set());
  }, []);

  // ── render ───────────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="flex items-center justify-center h-64 border border-white/10 rounded-lg bg-black">
        <div className="space-y-2 text-center">
          <motion.div
            className="w-6 h-6 border-2 border-[#e41e26] border-t-transparent rounded-full mx-auto"
            animate={{ rotate: 360 }}
            transition={{ repeat: Infinity, duration: 1, ease: "linear" }}
          />
          <p className="font-mono text-xs text-white/40">Extracting dependency graph…</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-32 border border-red-500/20 rounded-lg bg-black">
        <p className="font-mono text-xs text-red-400">Graph error: {error}</p>
      </div>
    );
  }

  if (!graph || graph.nodes.length === 0) {
    return (
      <div className="flex items-center justify-center h-32 border border-white/10 rounded-lg bg-black">
        <p className="font-mono text-xs text-white/30">No source files found in repo.</p>
      </div>
    );
  }

  const graphData = {
    nodes: graph.nodes,
    links: graph.edges.map((e) => ({ source: e.source, target: e.target })),
  };

  const presentTypes = Object.keys(
    graph.stats.languages ?? {},
  ).filter((t) => TYPE_COLORS[t]);

  return (
    <div className="space-y-2">
      {/* header row */}
      <div className="flex items-center justify-between px-1">
        <div className="flex items-center gap-2">
          <div className="w-1.5 h-1.5 rounded-full bg-[#e41e26]" />
          <span className="font-mono text-[11px] text-white/50">Context graph</span>
          <span className="font-mono text-[10px] text-white/25">
            {graph.stats.total_files} nodes · {graph.stats.total_edges} edges
          </span>
        </div>
        <div className="flex gap-3">
          {presentTypes.map((t) => (
            <span key={t} className="flex items-center gap-1 font-mono text-[10px] text-white/35">
              <span
                className="inline-block w-2 h-2 rounded-full"
                style={{ background: TYPE_COLORS[t] }}
              />
              {t}
            </span>
          ))}
        </div>
      </div>

      {/* graph canvas */}
      <div
        ref={containerRef}
        className="relative rounded-lg overflow-hidden border border-white/10 bg-black"
        style={{ height: 520 }}
        onClick={(e) => {
          if (e.target === containerRef.current) handleBackgroundClick();
        }}
      >
        {/* compass rose overlay */}
        <div className="absolute top-3 right-3 z-10 pointer-events-none opacity-20">
          <svg width="48" height="48" viewBox="0 0 48 48">
            <circle cx="24" cy="24" r="22" stroke="#e41e26" strokeWidth="0.5" fill="none" />
            {[0, 90, 180, 270].map((deg, i) => (
              <text
                key={deg}
                x="24"
                y="24"
                textAnchor="middle"
                dominantBaseline="middle"
                fill="#e41e26"
                fontSize="6"
                fontFamily="monospace"
                transform={`rotate(${deg}, 24, 24) translate(0, -17)`}
              >
                {["N", "E", "S", "W"][i]}
              </text>
            ))}
            <line x1="24" y1="4"  x2="24" y2="44" stroke="#e41e26" strokeWidth="0.3" />
            <line x1="4"  y1="24" x2="44" y2="24" stroke="#e41e26" strokeWidth="0.3" />
          </svg>
        </div>

        <ForceGraph3D
          graphData={graphData}
          width={dims.w}
          height={dims.h}
          backgroundColor="#000000"
          /* nodes */
          nodeId="id"
          nodeLabel={(n: object) => (n as GNode).path}
          nodeColor={(n: object) => {
            const node = n as GNode;
            if (highlighted.size === 0) return node.color;
            return highlighted.has(node.id)
              ? node.color
              : "rgba(255,255,255,0.08)";
          }}
          nodeVal={(n: object) => (n as GNode).val}
          nodeOpacity={0.92}
          /* links */
          linkSource="source"
          linkTarget="target"
          linkColor={() =>
            highlighted.size === 0
              ? "rgba(255,255,255,0.06)"
              : "rgba(255,255,255,0.15)"
          }
          linkWidth={0.5}
          linkDirectionalParticles={2}
          linkDirectionalParticleWidth={1.2}
          linkDirectionalParticleColor={() => "#e41e26"}
          linkDirectionalParticleSpeed={0.006}
          /* interaction */
          onNodeClick={handleNodeClick}
          onBackgroundClick={handleBackgroundClick}
          /* camera */
          enableNodeDrag={false}
        />
      </div>

      {/* selected node info panel */}
      <AnimatePresence>
        {selected && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            className="border border-white/10 rounded-lg bg-black/60 px-4 py-3 flex items-start justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              <span
                className="w-2.5 h-2.5 rounded-full mt-0.5 flex-shrink-0"
                style={{ background: selected.color }}
              />
              <div>
                <p className="font-mono text-xs text-white font-medium">{selected.name}</p>
                <p className="font-mono text-[10px] text-white/35 mt-0.5">{selected.path}</p>
              </div>
            </div>
            <div className="flex gap-5 flex-shrink-0">
              <div className="text-right">
                <p className="font-mono text-[10px] text-white/30 uppercase tracking-widest">type</p>
                <p className="font-mono text-xs text-white/70">{selected.type}</p>
              </div>
              <div className="text-right">
                <p className="font-mono text-[10px] text-white/30 uppercase tracking-widest">lines</p>
                <p className="font-mono text-xs text-white/70">{selected.lines}</p>
              </div>
              <div className="text-right">
                <p className="font-mono text-[10px] text-white/30 uppercase tracking-widest">centrality</p>
                <p className="font-mono text-xs" style={{ color: selected.color }}>
                  {(selected.importance * 100).toFixed(1)}%
                </p>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
