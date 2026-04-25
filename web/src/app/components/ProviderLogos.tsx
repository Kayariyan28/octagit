"use client";
import { motion } from "framer-motion";

const providers = [
  { label: "Anthropic",   bg: "#c9a96e", text: "#000", icon: "✦" },
  { label: "OpenAI",      bg: "#10a37f", text: "#fff", icon: "⬡" },
  { label: "Ollama",      bg: "#1a1a1a", text: "#fff", icon: "◉" },
  { label: "HuggingFace", bg: "#ff9d00", text: "#000", icon: "🤗" },
];

export default function ProviderLogos() {
  return (
    <div className="flex flex-wrap gap-3 mt-6">
      {providers.map((p, i) => (
        <motion.div
          key={p.label}
          initial={{ opacity: 0, scale: 0.8 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ delay: 0.5 + i * 0.1, type: "spring", stiffness: 200, damping: 15 }}
          whileHover={{ scale: 1.08, rotate: -2 }}
          className="flex items-center gap-2 px-3 py-1.5 border border-black/15 rounded cursor-default"
          style={{ background: p.bg, color: p.text }}
        >
          <span className="text-base leading-none">{p.icon}</span>
          <span className="text-[11px] font-mono font-medium">{p.label}</span>
        </motion.div>
      ))}
    </div>
  );
}
