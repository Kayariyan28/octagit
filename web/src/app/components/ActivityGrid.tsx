"use client";
import { useEffect, useRef } from "react";
import { motion } from "framer-motion";

const COLS = 66;
const ROWS = 16;
const CELL = 7;
const GAP  = 3;
const W    = COLS * (CELL + GAP);
const H    = ROWS * (CELL + GAP);

// colour stops: off (near-black grey) → idle (mid grey) → active (octopus red)
const OFF    = [16,  16,  18];
const IDLE   = [60,  60,  66];
const ACTIVE = [228, 30,  38];

interface Cell { brightness: number; target: number; speed: number }

function lerp(a: number[], b: number[], t: number) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

function cellColor(b: number): string {
  const [r, g, bv] =
    b < 0.45 ? lerp(OFF, IDLE, b / 0.45)
              : lerp(IDLE, ACTIVE, (b - 0.45) / 0.55);
  return `rgb(${r},${g},${bv})`;
}

interface Props {
  isRunning: boolean;
  toolCalls: number;
  filesRead: number;
  label?: string;
}

export default function ActivityGrid({ isRunning, toolCalls, filesRead, label }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cells     = useRef<Cell[]>([]);
  const rafRef    = useRef<number>(0);
  const running   = useRef(isRunning);

  // keep ref in sync without restarting the loop
  useEffect(() => { running.current = isRunning; }, [isRunning]);

  // init cells
  useEffect(() => {
    cells.current = Array.from({ length: COLS * ROWS }, () => ({
      brightness: Math.random() * 0.15,
      target:     Math.random() * 0.15,
      speed:      0.008 + Math.random() * 0.018,
    }));
  }, []);

  // animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);

    const loop = () => {
      cells.current.forEach((cell, i) => {
        if (Math.random() < (running.current ? 0.0035 : 0.0008)) {
          cell.target = running.current
            ? Math.random() < 0.38
                ? 0.75 + Math.random() * 0.25   // burst active
                : Math.random() * 0.18           // mostly idle
            : Math.random() * 0.08;
          cell.speed = 0.006 + Math.random() * 0.022;
        }
        cell.brightness += (cell.target - cell.brightness) * cell.speed;

        const col = i % COLS;
        const row = Math.floor(i / COLS);
        ctx.fillStyle = cellColor(cell.brightness);
        ctx.fillRect(col * (CELL + GAP), row * (CELL + GAP), CELL, CELL);
      });
      rafRef.current = requestAnimationFrame(loop);
    };

    rafRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(rafRef.current);
  }, []);

  const timeLabels = ["09:00","10:00","11:00","12:00","13:00","14:00","15:00","16:00"];

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5 }}
      className="border border-white/10 rounded overflow-hidden bg-black"
    >
      {/* header */}
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/10">
        <span className="font-mono text-[12px] text-white/70">
          {label ?? "Agent activity"}
        </span>
        <div className="flex items-center gap-4">
          <span className="font-mono text-[11px] text-[#e41e26]">
            Active: {toolCalls.toLocaleString()}
          </span>
          <span className="font-mono text-[11px] text-white/40">
            Idle: {filesRead.toLocaleString()}
          </span>
        </div>
      </div>

      {/* day row */}
      <div className="px-4 pt-3 pb-1 font-mono text-[11px] text-white/50 flex items-center gap-3">
        <span className={isRunning ? "text-white/80" : "text-white/30"}>
          {isRunning ? "● running" : "○ idle"}
        </span>
        <span className="text-white/20">|</span>
        <span className="text-[#e41e26]">Tool calls: {toolCalls}</span>
        <span className="ml-auto text-white/25">Files read: {filesRead}</span>
      </div>

      {/* canvas */}
      <div className="px-4 pb-2 overflow-x-auto">
        <canvas
          ref={canvasRef}
          width={W}
          height={H}
          className="block"
          style={{ imageRendering: "pixelated" }}
        />
      </div>

      {/* time axis */}
      <div
        className="px-4 pb-3 font-mono text-[10px] text-white/25 flex justify-between"
        style={{ width: W + 32 }}
      >
        {timeLabels.map((t) => <span key={t}>{t}</span>)}
      </div>
    </motion.div>
  );
}
