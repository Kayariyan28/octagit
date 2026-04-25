"use client";
import React, { Fragment, useEffect, useRef, useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import AnalyzerView from "./components/AnalyzerView";
import InfoPanel, { type InfoVariant } from "./components/InfoPanel";
import CylinderText from "./components/CylinderText";
import WordHighlightList from "./components/WordHighlightList";

interface Cell {
  x: number; y: number;
  baseX: number; baseY: number;
  vx: number; vy: number;
  alive: number;
  nx: number; ny: number;
  spacing: number;
}

function inEyes(nx: number, ny: number, t: number): boolean {
  const eyeRX  = 0.08;
  const eyeRY  = 0.1;
  const blink  = (t % 5) < 0.15;
  const eyeScY = blink ? 0.1 : 1;
  const left   = Math.pow((nx + 0.22) / eyeRX, 2) + Math.pow((ny + 0.15) / (eyeRY * eyeScY), 2);
  const right  = Math.pow((nx - 0.22) / eyeRX, 2) + Math.pow((ny + 0.15) / (eyeRY * eyeScY), 2);
  return left < 1 || right < 1;
}

function inTentacles(nx: number, ny: number, t: number): boolean {
  if (ny < -0.05 || ny >= 0.85) return false;
  const bases = [-0.35, -0.12, 0.12, 0.35];
  for (let i = 0; i < bases.length; i++) {
    const phase = i * 1.2;
    const wave  = Math.sin(ny * 5 - t * 4 + phase) * 0.8 + Math.cos(ny * 7 - t * 3) * 0.2;
    const tx    = bases[i] + wave * 0.15 * (ny + 0.1);
    const thick = 0.09 * (1.1 - ny);
    if (Math.abs(nx - tx) < thick) return true;
  }
  return false;
}

function isOctopus(nx: number, ny: number, t: number): boolean {
  const pulse    = Math.sin(t * 3) * 0.02;
  const headRadX = 0.55 + pulse;
  const headRadY = 0.45 + pulse;
  if (ny < 0.05) {
    const hDist = Math.pow(nx / headRadX, 2) + Math.pow((ny + 0.3) / headRadY, 2);
    if (hDist < 1 && !inEyes(nx, ny, t)) return true;
  }
  return inTentacles(nx, ny, t);
}

function cellAlpha(alive: number): number {
  if (alive > 0.7) return 1;
  if (alive > 0.3) return 0.5;
  return 0.15;
}

function applyPhysics(cell: Cell, mouse: { x: number; y: number }): void {
  const dx   = mouse.x - cell.x;
  const dy   = mouse.y - cell.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 100 && mouse.x !== -1000) {
    const force = (100 - dist) / 100;
    cell.vx -= (dx / dist) * force * 10;
    cell.vy -= (dy / dist) * force * 10;
  }
  cell.vx += (cell.baseX - cell.x) * 0.15;
  cell.vy += (cell.baseY - cell.y) * 0.15;
  cell.vx *= 0.75;
  cell.vy *= 0.75;
  cell.x  += cell.vx;
  cell.y  += cell.vy;
}

export default function Home() {
  const canvasRef    = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [dimensions, setDimensions]   = useState({ width: 0, height: 0 });
  const [showAnalyzer, setShowAnalyzer] = useState(false);
  const [activePanel, setActivePanel]   = useState<InfoVariant | null>(null);

  useEffect(() => {
    const update = () => {
      if (containerRef.current) {
        setDimensions({
          width:  containerRef.current.offsetWidth,
          height: containerRef.current.offsetHeight,
        });
      }
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useEffect(() => {
    // Re-initialize when the landing view mounts or remounts. When the user
    // navigates into the analyzer and back, the canvas element is recreated —
    // without this dependency the old animation loop would draw into a
    // detached canvas and the octopus would appear frozen.
    if (showAnalyzer) return;
    const canvas = canvasRef.current;
    if (!canvas || dimensions.width === 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width  = dimensions.width  * dpr;
    canvas.height = dimensions.height * dpr;
    ctx.scale(dpr, dpr);

    let cells: Cell[] = [];
    let rafId: number;
    let time = 0;
    const mouse = { x: -1000, y: -1000 };

    const onMove = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      mouse.x = e.clientX - rect.left;
      mouse.y = e.clientY - rect.top;
    };
    const onLeave = () => { mouse.x = -1000; mouse.y = -1000; };
    canvas.addEventListener("mousemove", onMove);
    canvas.addEventListener("mouseleave", onLeave);

    const initGrid = () => {
      cells = [];
      const cols = 55;
      const rows = 55;
      const gridSize = Math.min(dimensions.width * 0.85, dimensions.height * 0.85);
      const spacing  = gridSize / cols;
      const startX   = dimensions.width  / 2 - (cols * spacing) / 2;
      const startY   = dimensions.height / 2 - (rows * spacing) / 2;
      for (let i = 0; i < cols; i++) {
        for (let j = 0; j < rows; j++) {
          cells.push({
            x: startX + i * spacing, y: startY + j * spacing,
            baseX: startX + i * spacing, baseY: startY + j * spacing,
            vx: 0, vy: 0, alive: 0,
            nx: (i / cols) * 2 - 1,
            ny: (j / rows) * 2 - 1,
            spacing,
          });
        }
      }
    };

    const animate = () => {
      ctx.clearRect(0, 0, dimensions.width, dimensions.height);
      time += 0.02;

      for (const cell of cells) {
        const octo = isOctopus(cell.nx, cell.ny, time);

        if (!octo && Math.random() < 0.0015) cell.alive = 0.8;
        if (octo) { cell.alive = 1; } else { cell.alive -= 0.1; if (cell.alive < 0) cell.alive = 0; }

        applyPhysics(cell, mouse);

        if (cell.alive > 0.05) {
          const alpha      = cellAlpha(cell.alive);
          ctx.fillStyle    = `rgba(228,30,38,${alpha})`;
          const renderSize = Math.floor(cell.spacing * 0.8);
          ctx.fillRect(Math.floor(cell.x), Math.floor(cell.y), renderSize, renderSize);
        }
      }

      rafId = requestAnimationFrame(animate);
    };

    initGrid();
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      canvas.removeEventListener("mousemove", onMove);
      canvas.removeEventListener("mouseleave", onLeave);
    };
  }, [dimensions, showAnalyzer]);

  const INTRO_TEXT   = "Introducing OctaGit";
  const TAGLINE_TEXT = "Ready to bring\nyour GitHub\nissues to life?";

  const [headingPhase, setHeadingPhase] = useState<"intro" | "tagline">("intro");
  const [typedChars,   setTypedChars]   = useState(0);
  const [cursorOn,     setCursorOn]     = useState(true);

  // blinking cursor
  useEffect(() => {
    const id = setInterval(() => setCursorOn((v) => !v), 530);
    return () => clearInterval(id);
  }, []);

  // typewriter cycle
  useEffect(() => {
    const text = headingPhase === "intro" ? INTRO_TEXT : TAGLINE_TEXT;
    setTypedChars(0);
    let i = 0;
    let switchId: ReturnType<typeof setTimeout>;

    function tick() {
      i++;
      setTypedChars(i);
      if (i >= text.length) {
        clearInterval(typeId);
        switchId = setTimeout(
          () => setHeadingPhase((p) => (p === "intro" ? "tagline" : "intro")),
          1600,
        );
      }
    }

    const typeId = setInterval(tick, 52);
    return () => { clearInterval(typeId); clearTimeout(switchId); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headingPhase]);

  const openAnalyzer = useCallback(() => setShowAnalyzer(true), []);

  const navItems: { label: string; variant: InfoVariant }[] = [
    { label: "Analyze",      variant: "analyze" },
    { label: "How It Works", variant: "how" },
    { label: "Providers",    variant: "providers" },
  ];

  return (
    <Fragment>
    {showAnalyzer ? (
        <motion.div key="analyzer"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
        >
          <div className="fixed top-3 right-6 z-50">
            <button
              onClick={() => setShowAnalyzer(false)}
              className="font-mono text-[11px] text-white/30 hover:text-white/60 transition-colors"
            >
              ← landing
            </button>
          </div>
          <AnalyzerView />
        </motion.div>
      ) : (
        <motion.div key="landing"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ duration: 0.25 }}
          className="min-h-screen bg-[#111] text-[#ececec] font-sans flex items-center justify-center p-4 sm:p-8 lg:p-12 selection:bg-white selection:text-black"
        >
          {/* Main Framed Container */}
          <div
            className="w-full max-w-[1400px] bg-[#141414] border border-[#2a2a2a] rounded-sm flex flex-col relative overflow-hidden shadow-2xl"
            style={{ minHeight: "85vh" }}
          >

            {/* Navigation — single flex row, identical sizing per item */}
            <nav className="absolute top-0 right-0 p-6 lg:p-8 z-20">
              <ul className="flex items-center gap-6 lg:gap-10 font-mono text-[10px] tracking-[0.22em] uppercase whitespace-nowrap">
                {navItems.map((item) => (
                  <li key={item.variant}>
                    <button
                      onClick={() => setActivePanel(item.variant)}
                      className={`relative py-1.5 transition-colors duration-200 ${
                        activePanel === item.variant
                          ? "text-[#e41e26]"
                          : "text-gray-400 hover:text-white"
                      }`}
                    >
                      {item.label}
                      {activePanel === item.variant && (
                        <motion.span
                          layoutId="nav-underline"
                          className="absolute left-0 right-0 -bottom-0.5 h-px bg-[#e41e26]"
                        />
                      )}
                    </button>
                  </li>
                ))}
                <li>
                  <a
                    href="https://github.com"
                    target="_blank"
                    rel="noreferrer"
                    className="py-1.5 text-[#e41e26] hover:text-[#ff3a42] transition-colors duration-200"
                  >
                    GitHub
                  </a>
                </li>
              </ul>
            </nav>

            {/* Hero */}
            <div className="flex-1 flex flex-col lg:flex-row relative z-10">

              {/* Left — heading + CTA */}
              <div className="lg:w-[55%] flex flex-col justify-center px-8 sm:px-12 lg:px-16 pt-32 pb-16 lg:py-0">
                <h1
                  className="font-medium leading-[1.05] tracking-tight mb-12 lg:mb-16"
                  style={{
                    // Scales smoothly with viewport — big enough on desktop,
                    // never so wide that "Ready to bring" wraps awkwardly.
                    fontSize: "clamp(2.25rem, 6.2vw, 6.25rem)",
                    // Always reserve four lines of space so the content below
                    // never shifts as the typewriter cycles between the short
                    // intro and the three-line tagline.
                    minHeight: "calc(4 * 1.05em)",
                  }}
                >
                  {headingPhase === "intro" ? (
                    <>
                      {INTRO_TEXT.slice(0, Math.min(typedChars, 12))}
                      <span style={{ color: "#e41e26" }}>
                        {INTRO_TEXT.slice(12, typedChars)}
                      </span>
                    </>
                  ) : (
                    TAGLINE_TEXT.slice(0, typedChars).split("\n").map((line) => {
                      const ghIdx = line.indexOf("GitHub");
                      return (
                        <Fragment key={line || " "}>
                          {TAGLINE_TEXT.indexOf(line) > 0 && <br />}
                          {ghIdx === -1 ? line : (
                            <>
                              {line.slice(0, ghIdx)}
                              <span style={{ color: "#e41e26" }}>{line.slice(ghIdx, ghIdx + 6)}</span>
                              {line.slice(ghIdx + 6)}
                            </>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                  <span style={{ opacity: cursorOn ? 1 : 0 }}>|</span>
                </h1>

                <div className="flex flex-col sm:flex-row items-start sm:items-center gap-6 lg:gap-8 font-mono text-[10px] sm:text-xs tracking-widest uppercase">
                  <button
                    onClick={openAnalyzer}
                    className="bg-[#0a0a0a] border border-[#222] hover:border-[#666] transition-all duration-300 text-white px-8 py-5 flex items-center gap-4 group"
                  >
                    <span className="w-1.5 h-1.5 bg-white transition-transform duration-300 group-hover:scale-150 inline-block" />
                    {" Analyze Repo"}
                  </button>

                  <span className="text-[#666] flex items-center gap-3">
                    [OR]
                    <span className="text-white font-mono text-[10px] tracking-widest">
                      {"PIP INSTALL "}<span style={{ color: "#e41e26" }}>OctaGit</span>
                    </span>
                  </span>
                </div>
              </div>

              {/* Right — canvas */}
              <div
                ref={containerRef}
                className="lg:w-[45%] h-[400px] lg:h-auto relative cursor-crosshair overflow-hidden"
              >
                <canvas
                  ref={canvasRef}
                  className="absolute inset-0 w-full h-full block"
                  style={{ touchAction: "none" }}
                />
              </div>
            </div>

            {/* Footer */}
            <div className="grid grid-cols-1 lg:grid-cols-12 border-t border-[#2a2a2a] relative z-10 bg-[#141414]">

              {/* Left footer */}
              <div className="lg:col-span-5 flex flex-col sm:flex-row border-b lg:border-b-0 lg:border-r border-[#2a2a2a]">

                {/* Steps */}
                <div className="flex-1 p-8 lg:p-12 border-b sm:border-b-0 sm:border-r border-[#2a2a2a] flex flex-col justify-end">
                  <p className="font-mono text-[9px] text-[#666] tracking-widest uppercase mb-6">
                    [SIMPLE PROCESS]
                  </p>
                  <WordHighlightList
                    className="space-y-2 font-mono text-[10px] tracking-wider uppercase"
                    itemClassName="cursor-default"
                    holdSeconds={0.55}
                    lines={[
                      "UNDERSTAND & ANALYZE",
                      "CLONE REPOSITORY",
                      "AGENT FIXES ISSUE",
                      "GENERATE PULL REQUEST",
                    ]}
                  />
                </div>

                {/* Description — 3D cylinder rotator */}
                <div className="flex-1 p-8 lg:p-12 flex flex-col justify-end">
                  <CylinderText
                    height={120}
                    holdSeconds={3.6}
                    sentences={[
                      "IT STARTS WITH CLONING THE REPOSITORY AND PARSING THE ISSUE DESCRIPTION.",
                      "THE AGENT READS CODE, RUNS TESTS, AND WRITES THE SMALLEST SAFE FIX.",
                      "FINALLY, IT DRAFTS A PULL REQUEST WITH A CLEAR COMMIT MESSAGE AND DESCRIPTION READY TO SHIP.",
                    ]}
                  />
                </div>
              </div>

              {/* Right footer */}
              <div className="lg:col-span-7 p-8 lg:p-12 flex flex-col justify-between">

                <div>
                  <p className="font-mono text-[9px] text-[#666] tracking-widest uppercase mb-6">
                    STAY CONNECTED
                  </p>
                  <div className="flex flex-wrap gap-x-12 gap-y-4 font-mono text-[10px] tracking-wider uppercase text-white">
                    {[["G", "GitHub", "https://github.com"], ["X", "X / Twitter", "#"], ["D", "Docs", "#"], ["P", "PyPI", "#"]].map(
                      ([ltr, label, href]) => (
                        <a
                          key={ltr}
                          href={href}
                          title={label}
                          target={href.startsWith("http") ? "_blank" : undefined}
                          rel="noreferrer"
                          className="flex items-center gap-3 hover:text-gray-400 transition-colors group"
                        >
                          <span className="w-1.5 h-1.5 bg-white opacity-50 group-hover:opacity-100 transition-opacity inline-block" />
                          {" "}[{ltr}]
                        </a>
                      )
                    )}
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-4 mt-16 font-mono text-[9px] text-[#555] tracking-widest uppercase">
                  <p>COPYRIGHT © ALL RIGHTS RESERVED</p>
                  <p><span style={{ color: "#e41e26" }}>OctaGit</span> — K28</p>
                </div>
              </div>

            </div>
          </div>
        </motion.div>
      )}

    <InfoPanel variant={activePanel} onClose={() => setActivePanel(null)} />
    </Fragment>
  );
}
