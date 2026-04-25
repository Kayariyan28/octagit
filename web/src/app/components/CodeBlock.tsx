"use client";
import { motion } from "framer-motion";

const lines = [
  { tokens: [{ t: "keyword", v: "from " }, { t: "string", v: '"octagit.main"' }, { t: "keyword", v: " import " }, { t: "fn", v: "main" }] },
  { tokens: [] },
  { tokens: [{ t: "comment", v: "# point at any git repo + issue file" }] },
  { tokens: [{ t: "var", v: "result" }, { t: "punct", v: " = " }, { t: "fn", v: "run_sync" }, { t: "punct", v: "(" }] },
  { tokens: [{ t: "punct", v: "    provider=" }, { t: "string", v: '"ollama"' }, { t: "punct", v: "," }] },
  { tokens: [{ t: "punct", v: "    model=" }, { t: "string", v: '"ollama_chat/llama3.2:3b"' }, { t: "punct", v: "," }] },
  { tokens: [{ t: "punct", v: "    repo=" }, { t: "string", v: '"/path/to/repo"' }, { t: "punct", v: "," }] },
  { tokens: [{ t: "punct", v: "    issue_file=" }, { t: "string", v: '"/path/to/issue.md"' }, { t: "punct", v: "," }] },
  { tokens: [{ t: "punct", v: "    test_command=" }, { t: "string", v: '"pytest -q"' }] },
  { tokens: [{ t: "punct", v: ")" }] },
  { tokens: [] },
  { tokens: [{ t: "comment", v: "# agent fixes the bug, runs tests, returns PR draft" }] },
  { tokens: [{ t: "fn", v: "print" }, { t: "punct", v: "(" }, { t: "var", v: "result" }, { t: "punct", v: ".final_output)" }] },
];

export default function CodeBlock() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, delay: 0.4, ease: [0.22, 1, 0.36, 1] }}
      className="rounded-none border border-black/15 overflow-hidden"
      style={{ background: "#17181c" }}
    >
      <div className="flex items-center gap-1.5 px-4 py-2.5 border-b border-white/10">
        <div className="w-2.5 h-2.5 rounded-full bg-red-500/70" />
        <div className="w-2.5 h-2.5 rounded-full bg-yellow-500/70" />
        <div className="w-2.5 h-2.5 rounded-full bg-green-500/70" />
        <span className="ml-2 font-mono text-[11px] text-white/30">example.py</span>
      </div>

      <div className="px-5 py-4 font-mono text-[12.5px] leading-[1.8]">
        {lines.map((line, li) => (
          <motion.div
            key={li}
            initial={{ opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ delay: 0.5 + li * 0.04, duration: 0.3 }}
            className="flex"
          >
            <span className="w-6 text-white/20 text-right mr-5 shrink-0">{li + 1}</span>
            <span>
              {line.tokens.map((tok, ti) => (
                <span key={ti} className={`code-token-${tok.t}`}>{tok.v}</span>
              ))}
            </span>
          </motion.div>
        ))}
      </div>
    </motion.div>
  );
}
