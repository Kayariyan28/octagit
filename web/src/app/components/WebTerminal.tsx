"use client";
import { useEffect, useRef } from "react";
import { motion } from "framer-motion";

export interface TerminalLine {
  type: "stdout" | "stderr" | "system" | "done" | "error";
  text: string;
}

interface Props { lines: TerminalLine[]; isRunning: boolean }

function lineColor(type: TerminalLine["type"]): string {
  switch (type) {
    case "system": return "text-white/40";
    case "stderr": return "text-[#e41e26]/70";
    case "error":  return "text-red-400";
    case "done":   return "text-[#e41e26]";
    default:       return "text-white/80";
  }
}

export default function WebTerminal({ lines, isRunning }: Props) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [lines.length]);

  return (
    <div className="border border-white/10 rounded overflow-hidden bg-[#0a0a0a] flex flex-col">
      {/* title bar */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-white/10 shrink-0">
        <div className="flex gap-1.5">
          <div className="w-2.5 h-2.5 rounded-full bg-[#e41e26]/60" />
          <div className="w-2.5 h-2.5 rounded-full bg-[#e41e26]/40" />
          <div className="w-2.5 h-2.5 rounded-full bg-[#e41e26]/20" />
        </div>
        <span className="font-mono text-[11px] text-white/30 ml-2"><span className="text-[#e41e26]">OctaGit</span> — agent output</span>
        {isRunning && (
          <motion.span
            className="ml-auto font-mono text-[10px] text-[#e41e26]"
            animate={{ opacity: [1, 0.3, 1] }}
            transition={{ repeat: Infinity, duration: 1.4 }}
          >
            ● running
          </motion.span>
        )}
      </div>

      {/* output */}
      <div className="flex-1 overflow-y-auto px-4 py-3 font-mono text-[12px] leading-[1.7] min-h-[260px] max-h-[420px]">
        {lines.length === 0 && (
          <span className="text-white/20">Waiting for agent output…</span>
        )}
        {lines.map((line, i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0, x: -4 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.15 }}
            className={`whitespace-pre-wrap break-all ${lineColor(line.type)}`}
          >
            {line.type === "system" && <span className="text-white/20 mr-2">▸</span>}
            {line.text}
          </motion.div>
        ))}
        {isRunning && (
          <motion.span
            className="inline-block w-2 h-3.5 bg-white/50 align-middle"
            animate={{ opacity: [1, 0] }}
            transition={{ repeat: Infinity, duration: 0.8 }}
          />
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
