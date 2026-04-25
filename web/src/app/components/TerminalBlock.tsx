"use client";
import { motion } from "framer-motion";

const output = [
  { prompt: true,  text: "octagit --provider ollama --model ollama_chat/llama3.2:3b \\" },
  { prompt: false, text: "  --repo /tmp/my-repo --issue-file /tmp/bug.md" },
  { prompt: false, text: "" },
  { prompt: false, text: "Provider: Local Ollama via OpenAI-compatible endpoint", dim: true },
  { prompt: false, text: "Model:    ollama_chat/llama3.2:3b", dim: true },
  { prompt: false, text: "" },
  { prompt: false, text: "✔  read_file math_utils.py", color: "text-green-400" },
  { prompt: false, text: "✔  write_file math_utils.py", color: "text-green-400" },
  { prompt: false, text: "✔  run_tests → 3 passed", color: "text-green-400" },
  { prompt: false, text: "" },
  { prompt: false, text: "SUGGESTED_COMMIT_MESSAGE", color: "text-orange" },
  { prompt: false, text: "Fix add() to perform addition, not subtraction", dim: true },
];

export default function TerminalBlock() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, delay: 0.55, ease: [0.22, 1, 0.36, 1] }}
      className="border border-black/15 overflow-hidden"
      style={{ background: "#0d0d0d" }}
    >
      <div className="flex items-center gap-2 px-4 py-2 border-b border-white/10">
        <div className="w-1.5 h-1.5 rounded-full bg-white/20" />
        <span className="font-mono text-[11px] text-white/30">terminal</span>
      </div>
      <div className="px-4 py-3 font-mono text-[11.5px] leading-[1.75]">
        {output.map((line, i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.7 + i * 0.06 }}
            className={`flex gap-2 ${line.color ?? (line.dim ? "text-white/35" : "text-white/80")}`}
          >
            {line.prompt && <span className="text-orange shrink-0">$</span>}
            {!line.prompt && <span className="w-3 shrink-0" />}
            <span>{line.text}</span>
          </motion.div>
        ))}
        <motion.span
          animate={{ opacity: [1, 0, 1] }}
          transition={{ repeat: Infinity, duration: 1 }}
          className="inline-block w-2 h-3.5 bg-white/60 ml-1 align-middle"
        />
      </div>
    </motion.div>
  );
}
