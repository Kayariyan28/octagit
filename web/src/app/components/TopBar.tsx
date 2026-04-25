"use client";
import { motion } from "framer-motion";
import { Copy } from "lucide-react";
import { useState } from "react";

export default function TopBar() {
  const [copied, setCopied] = useState(false);
  const cmd = "pip install OctaGit";

  const copy = () => {
    navigator.clipboard.writeText(cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <motion.header
      initial={{ opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="relative z-20 flex items-center justify-between px-6 py-3 border-b border-black/10 bg-white/80 backdrop-blur-sm"
    >
      <div className="flex items-center gap-2">
        <div className="w-2 h-2 rounded-full bg-orange" />
        <span className="text-xs font-mono font-medium tracking-wide">OctaGit</span>
      </div>

      <button
        onClick={copy}
        className="flex items-center gap-2 font-mono text-xs px-3 py-1.5 border border-black/20 rounded hover:border-black/50 transition-colors group"
      >
        <span className="text-black/50 select-none">$</span>
        <span>{cmd}</span>
        <Copy
          size={12}
          className={`ml-1 transition-colors ${copied ? "text-orange" : "text-black/30 group-hover:text-black/60"}`}
        />
        {copied && (
          <motion.span
            initial={{ opacity: 0, x: 4 }}
            animate={{ opacity: 1, x: 0 }}
            className="text-orange text-[10px]"
          >
            copied!
          </motion.span>
        )}
      </button>
    </motion.header>
  );
}
