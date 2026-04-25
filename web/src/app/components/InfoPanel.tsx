"use client";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { X } from "lucide-react";

export type InfoVariant = "analyze" | "how" | "providers";

interface Props {
  variant: InfoVariant | null;
  onClose: () => void;
}

interface PanelContent {
  title:    string;
  subtitle: string;
  body:     string;
  diagram?: string;
  stack?:   { label: string; items: { name: string; note?: string }[] }[];
}

const CONTENT: Record<InfoVariant, PanelContent> = {
  analyze: {
    title:    "Analyze",
    subtitle: "How the analysis engineering actually runs",
    body:
      "OctaGit takes a GitHub issue and an upstream repo URL, then runs a bounded " +
      "coding agent against a shallow clone in a sandboxed workspace.\n\n" +
      "Step 1 — ingest. The issue body + repo URL hit /api/analyze. The server " +
      "shallow-clones the repo into /tmp and kicks off a pre-flight auditor.\n\n" +
      "Step 2 — audit. The auditor fetches live model prices from the LiteLLM " +
      "registry (RAG over the daily-updated pricing JSON), estimates token count " +
      "from repo size, and checks each candidate model's TPM quota AND context " +
      "window. If your selected model can't fit the repo in a single turn, it " +
      "recommends a 1M-context alternative and surfaces an approve/cancel modal.\n\n" +
      "Step 3 — plan and edit. Once approved, the OpenAI Agents SDK runner is " +
      "built with seven tools: list_files, search_code, read_file, write_file, " +
      "git_status, git_diff, run_tests. The agent inspects first, then makes " +
      "the narrowest possible diff capped at --max-files to prevent sprawl.\n\n" +
      "Step 4 — verify. After each meaningful edit the agent calls run_tests. " +
      "Failing tests feed back into the loop until they pass or the 12-turn budget " +
      "is exhausted.\n\n" +
      "Step 5 — ship. Branch + commit + push + POST /repos/{o}/{r}/pulls with " +
      "draft=true. The PR URL streams back over SSE and the interactive " +
      "topographic context map becomes available.",
  },

  how: {
    title:    "How It Works",
    subtitle: "Agentic architecture and data flow",
    body:
      "OctaGit is split into three processes that talk over stdio and HTTP.\n\n" +
      "• The Python backend holds the CLI, the auditor, the MCP server, and the " +
      "graph extractor. All long-running work lives here.\n\n" +
      "• The Next.js web app is a thin shell: it launches the CLI as a subprocess, " +
      "proxies stdout through SSE, and renders the pre-flight audit, terminal, " +
      "activity grid, and 3D topographic context map.\n\n" +
      "• An optional MCP server exposes the run and open_pr tools so any MCP-aware " +
      "client (Claude Code, Copilot, Cursor) can drive the same OctaGit flow.\n\n" +
      "The agent loop itself is built on the openai-agents SDK with LiteLLM as the " +
      "provider shim. Tool calls are function-calling JSON — no ReAct-style text " +
      "parsing — which keeps the loop robust across Anthropic, OpenAI, Ollama, " +
      "Hugging Face, and GitHub Models.",
    diagram:
`
 ┌────────────────┐        ┌────────────────┐        ┌────────────────┐
 │  Next.js web   │──HTTP─▶│  /api/audit    │──spawn▶│  octagit-audit │
 │  (React 18)    │        │  /api/analyze  │        │  (Python CLI)  │
 └───────┬────────┘        └────────────────┘        └───────┬────────┘
         │                                                   │
         │ SSE (stdout stream)                               │ fetch
         ▼                                                   ▼
 ┌────────────────┐                               ┌──────────────────────┐
 │  AuditModal    │                               │  LiteLLM registry    │
 │  TerrainModal  │                               │  (live pricing +     │
 │  ActivityGrid  │                               │   context windows)   │
 └────────────────┘                               └──────────────────────┘

 ┌─────────────────────────── OctaGit (Python) ────────────────────────────┐
 │                                                                         │
 │   ┌──────────┐    ┌──────────────┐    ┌───────────────────┐    ┌─────┐ │
 │   │  audit   │───▶│  run_agent   │───▶│   Agent Runner    │───▶│ PR  │ │
 │   │ pricing/ │    │ (main.py)    │    │ (openai-agents)   │    │ API │ │
 │   │  budget  │    └──────┬───────┘    └─────────┬─────────┘    └─────┘ │
 │   └──────────┘           │                      │ tool calls           │
 │                          ▼                      ▼                      │
 │                    ┌────────────┐    ┌─────────────────────┐           │
 │                    │  LiteLLM   │    │ list_files  search  │           │
 │                    │ provider   │    │ read_file   write   │           │
 │                    │  shim      │    │ git_*       tests   │           │
 │                    └──────┬─────┘    └─────────┬───────────┘           │
 │                           │                    │                       │
 │          ┌────────────────┼────────────────┐   │ fs + subprocess       │
 │          ▼                ▼                ▼   ▼                       │
 │   ┌───────────┐   ┌─────────────┐   ┌────────┐ ┌──────────────┐       │
 │   │ Anthropic │   │   OpenAI    │   │ Ollama │ │  HF · GitHub │       │
 │   │ Claude 4+ │   │  GPT-4.1+   │   │ (local)│ │    Models    │       │
 │   └───────────┘   └─────────────┘   └────────┘ └──────────────┘       │
 │                                                                         │
 └─────────────────────────────────────────────────────────────────────────┘
`,
  },

  providers: {
    title:    "Providers",
    subtitle: "Tools, runtimes, and tech stack",
    body:
      "OctaGit is provider-agnostic by design. The agent loop is the same across " +
      "every model; only the transport and pricing differ. Local inference via " +
      "Ollama is supported and encouraged for experimentation — cloud providers " +
      "are used only when Ollama can't drive tools reliably.",
    stack: [
      {
        label: "Model providers (LiteLLM shim)",
        items: [
          { name: "Anthropic",     note: "Claude Opus 4.7 · Sonnet 4.6 · Haiku 4.5" },
          { name: "OpenAI",        note: "GPT-4.1 · GPT-4.1 mini" },
          { name: "Ollama",        note: "Local · any GGUF (llama3.2, qwen2.5-coder, …)" },
          { name: "Hugging Face",  note: "Inference endpoints" },
          { name: "GitHub Models", note: "Phi-4 and friends" },
        ],
      },
      {
        label: "Python backend",
        items: [
          { name: "openai-agents",  note: "agent loop + tool calling" },
          { name: "LiteLLM",        note: "provider adapter + live pricing JSON" },
          { name: "rich",           note: "console output" },
          { name: "mcp",            note: "optional — exposes the flow over MCP" },
        ],
      },
      {
        label: "Web frontend",
        items: [
          { name: "Next.js 14",     note: "app router, SSE streaming" },
          { name: "React 18",       note: "UI" },
          { name: "Tailwind CSS",   note: "styling · IBM Plex Mono" },
          { name: "Framer Motion",  note: "transitions + typed text" },
          { name: "Three.js",       note: "topographic 3D context map" },
          { name: "Lucide",         note: "icon set" },
        ],
      },
      {
        label: "GitHub integration",
        items: [
          { name: "git",                   note: "shallow clone, branch, commit, push" },
          { name: "GitHub REST API",       note: "POST /repos/{o}/{r}/pulls · draft=true" },
          { name: "x-access-token",        note: "PAT-based push auth (never stored)" },
        ],
      },
    ],
  },
};

// ── typing animation hook ────────────────────────────────────────────────────
function useTyped(text: string, charsPerTick = 2, tickMs = 14) {
  const [n, setN] = useState(0);
  useEffect(() => {
    setN(0);
    if (!text) return;
    const id = setInterval(() => {
      setN((cur) => {
        const next = cur + charsPerTick;
        if (next >= text.length) { clearInterval(id); return text.length; }
        return next;
      });
    }, tickMs);
    return () => clearInterval(id);
  }, [text, charsPerTick, tickMs]);
  return { text: text.slice(0, n), done: n >= text.length };
}

export default function InfoPanel({ variant, onClose }: Props) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  useEffect(() => {
    if (!variant) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [variant, onClose]);

  const content = variant ? CONTENT[variant] : null;
  const typed = useTyped(content?.body ?? "");
  const [cursorOn, setCursorOn] = useState(true);
  useEffect(() => {
    const id = setInterval(() => setCursorOn((v) => !v), 500);
    return () => clearInterval(id);
  }, []);

  // Reveal diagram / stack after the body finishes typing
  const showExtras = typed.done;

  const paragraphs = useMemo(() => typed.text.split(/\n{2,}/), [typed.text]);

  if (!mounted) return null;

  return createPortal(
    <AnimatePresence>
      {variant && content && (
        <motion.div
          key="info-backdrop"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-[110] bg-black/80 backdrop-blur-sm flex items-start justify-center p-4 md:p-8 overflow-y-auto font-mono"
          onClick={onClose}
        >
          <motion.div
            key={variant}
            initial={{ opacity: 0, y: -30, scale: 0.98 }}
            animate={{ opacity: 1, y: 0,    scale: 1 }}
            exit={{    opacity: 0, y: -30, scale: 0.98 }}
            transition={{ duration: 0.28, ease: "easeOut" }}
            className="w-full max-w-[1040px] bg-[#0f1013] border border-[#2a2a2a] rounded-sm shadow-2xl my-auto"
            onClick={(e) => e.stopPropagation()}
          >
            {/* title bar */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-[#2a2a2a]">
              <div className="flex items-center gap-3">
                <span className="w-1.5 h-1.5 rounded-full bg-[#e41e26]" />
                <span className="font-mono text-[10px] tracking-[0.22em] text-white/50 uppercase">
                  octagit / {variant === "how" ? "how it works" : variant}
                </span>
              </div>
              <button
                onClick={onClose}
                className="w-8 h-8 rounded-sm hover:bg-white/5 flex items-center justify-center text-white/50 hover:text-white transition-colors"
                aria-label="close"
              >
                <X size={14} />
              </button>
            </div>

            {/* content */}
            <div className="px-6 md:px-10 py-8 md:py-10 font-light">
              <h2 className="text-[28px] md:text-[40px] font-medium text-white leading-tight tracking-tight">
                {content.title}
              </h2>
              <p className="text-[11px] md:text-[12px] text-white/45 tracking-[0.2em] uppercase mt-2">
                {content.subtitle}
              </p>

              <div className="mt-8 space-y-4 max-w-[76ch]">
                {paragraphs.map((p, i) => (
                  <p key={i} className="text-[13px] md:text-[14px] leading-[1.8] text-white/80 whitespace-pre-wrap">
                    {p}
                    {i === paragraphs.length - 1 && !typed.done && (
                      <span className="inline-block w-2 h-4 align-[-2px] ml-0.5 bg-[#e41e26]" style={{ opacity: cursorOn ? 1 : 0 }} />
                    )}
                  </p>
                ))}
              </div>

              {/* diagram */}
              {content.diagram && (
                <AnimatePresence>
                  {showExtras && (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.4 }}
                      className="mt-10"
                    >
                      <p className="text-[10px] text-white/35 tracking-[0.22em] uppercase mb-3">system diagram</p>
                      <pre className="overflow-x-auto bg-black/60 border border-[#1f1f1f] rounded-sm p-4 text-[11px] leading-[1.45] text-white/75 whitespace-pre">
{content.diagram}
                      </pre>
                    </motion.div>
                  )}
                </AnimatePresence>
              )}

              {/* stack */}
              {content.stack && (
                <AnimatePresence>
                  {showExtras && (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.4 }}
                      className="mt-10 space-y-6"
                    >
                      {content.stack.map((section, si) => (
                        <motion.div
                          key={section.label}
                          initial={{ opacity: 0, x: -12 }}
                          animate={{ opacity: 1, x: 0 }}
                          transition={{ delay: 0.08 * si, duration: 0.3 }}
                        >
                          <p className="text-[10px] text-white/40 tracking-[0.22em] uppercase mb-3">{section.label}</p>
                          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                            {section.items.map((item) => (
                              <div
                                key={item.name}
                                className="border border-[#222] rounded-sm px-3 py-2.5 bg-black/40"
                              >
                                <p className="text-[12px] text-white">{item.name}</p>
                                {item.note && (
                                  <p className="text-[10px] text-white/40 mt-0.5">{item.note}</p>
                                )}
                              </div>
                            ))}
                          </div>
                        </motion.div>
                      ))}
                    </motion.div>
                  )}
                </AnimatePresence>
              )}
            </div>

            {/* footer */}
            <div className="flex items-center justify-between px-6 py-3.5 border-t border-[#2a2a2a]">
              <span className="text-[9px] text-white/30 tracking-[0.22em] uppercase">
                esc · click outside · ✕ to close
              </span>
              <span className="text-[9px] text-white/30 tracking-[0.22em] uppercase">
                octagit — k28
              </span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
