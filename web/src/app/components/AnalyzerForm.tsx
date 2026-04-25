"use client";
import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";

const PROVIDERS = [
  { value: "ollama",    label: "Ollama (local)",   defaultModel: "ollama_chat/llama3.2:3b",                  needsKey: false },
  { value: "anthropic", label: "Anthropic",         defaultModel: "anthropic/claude-sonnet-4-20250514",       needsKey: true  },
  { value: "openai",    label: "OpenAI",            defaultModel: "gpt-4.1",                                  needsKey: true  },
  { value: "huggingface", label: "HuggingFace",     defaultModel: "huggingface/meta-llama/Llama-3.3-70B-Instruct", needsKey: true },
];

interface FormData {
  repoUrl: string;
  issueText: string;
  provider: string;
  model: string;
  apiKey: string;
  testCommand: string;
}

interface Props { onSubmit: (data: FormData) => void; isLoading: boolean }

const SLIDE = {
  initial: { opacity: 0, x: 20 },
  animate: { opacity: 1, x: 0 },
  exit:    { opacity: 0, x: -20 },
};

export default function AnalyzerForm({ onSubmit, isLoading }: Props) {
  const [step, setStep]       = useState(0);
  const [form, setForm]       = useState<FormData>({
    repoUrl:     "",
    issueText:   "",
    provider:    "ollama",
    model:       "ollama_chat/llama3.2:3b",
    apiKey:      "",
    testCommand: 'python -m pytest -q || echo "no tests"',
  });

  const selectedProvider = PROVIDERS.find((p) => p.value === form.provider)!;

  const set = (key: keyof FormData, value: string) =>
    setForm((f) => ({ ...f, [key]: value }));

  const steps = [
    {
      title: "GitHub Repository",
      content: (
        <div className="space-y-3">
          <label className="block font-mono text-xs text-white/50 uppercase tracking-widest">
            Repo URL
          </label>
          <input
            autoFocus
            value={form.repoUrl}
            onChange={(e) => set("repoUrl", e.target.value)}
            placeholder="https://github.com/owner/repo.git"
            className="w-full bg-transparent border border-white/20 rounded px-3 py-2 font-mono text-sm text-white placeholder:text-white/20 focus:outline-none focus:border-[#00ff88]/60"
          />
        </div>
      ),
      valid: form.repoUrl.includes("github.com"),
    },
    {
      title: "Issue Description",
      content: (
        <div className="space-y-3">
          <label className="block font-mono text-xs text-white/50 uppercase tracking-widest">
            Paste the issue or describe the bug
          </label>
          <textarea
            autoFocus
            rows={6}
            value={form.issueText}
            onChange={(e) => set("issueText", e.target.value)}
            placeholder="## Bug: add() returns wrong result&#10;&#10;The add function subtracts instead of adds…"
            className="w-full bg-transparent border border-white/20 rounded px-3 py-2 font-mono text-sm text-white placeholder:text-white/20 focus:outline-none focus:border-[#00ff88]/60 resize-none"
          />
        </div>
      ),
      valid: form.issueText.trim().length > 10,
    },
    {
      title: "Provider & Model",
      content: (
        <div className="space-y-4">
          <div className="space-y-2">
            <label className="block font-mono text-xs text-white/50 uppercase tracking-widest">Provider</label>
            <div className="grid grid-cols-2 gap-2">
              {PROVIDERS.map((p) => (
                <button
                  key={p.value}
                  onClick={() => { set("provider", p.value); set("model", p.defaultModel); }}
                  className={`px-3 py-2 border rounded font-mono text-xs text-left transition-colors ${
                    form.provider === p.value
                      ? "border-[#00ff88]/60 text-[#00ff88] bg-[#00ff88]/5"
                      : "border-white/15 text-white/50 hover:border-white/30"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <label className="block font-mono text-xs text-white/50 uppercase tracking-widest">Model</label>
            <input
              value={form.model}
              onChange={(e) => set("model", e.target.value)}
              className="w-full bg-transparent border border-white/20 rounded px-3 py-2 font-mono text-xs text-white focus:outline-none focus:border-[#00ff88]/60"
            />
          </div>
          {selectedProvider.needsKey && (
            <div className="space-y-2">
              <label className="block font-mono text-xs text-white/50 uppercase tracking-widest">API Key</label>
              <input
                type="password"
                value={form.apiKey}
                onChange={(e) => set("apiKey", e.target.value)}
                placeholder="sk-…"
                className="w-full bg-transparent border border-white/20 rounded px-3 py-2 font-mono text-xs text-white placeholder:text-white/20 focus:outline-none focus:border-[#00ff88]/60"
              />
            </div>
          )}
        </div>
      ),
      valid: !!form.model && (!selectedProvider.needsKey || form.apiKey.length > 8),
    },
    {
      title: "Test Command",
      content: (
        <div className="space-y-3">
          <label className="block font-mono text-xs text-white/50 uppercase tracking-widest">
            Command to verify the fix
          </label>
          <input
            value={form.testCommand}
            onChange={(e) => set("testCommand", e.target.value)}
            className="w-full bg-transparent border border-white/20 rounded px-3 py-2 font-mono text-xs text-white focus:outline-none focus:border-[#00ff88]/60"
          />
          <p className="font-mono text-[10px] text-white/25">
            Runs inside the cloned repo. Defaults to pytest with a no-tests fallback.
          </p>
        </div>
      ),
      valid: form.testCommand.length > 0,
    },
  ];

  const current = steps[step];
  const isLast  = step === steps.length - 1;

  return (
    <div className="border border-white/10 rounded bg-[#0a0a0a] overflow-hidden">
      {/* progress bar */}
      <div className="h-0.5 bg-white/5">
        <motion.div
          className="h-full bg-[#00ff88]"
          animate={{ width: `${((step + 1) / steps.length) * 100}%` }}
          transition={{ duration: 0.3 }}
        />
      </div>

      {/* step indicator */}
      <div className="flex px-5 pt-4 gap-3">
        {steps.map((s, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <div className={`w-1.5 h-1.5 rounded-full transition-colors ${
              i < step ? "bg-[#00ff88]" : i === step ? "bg-white/70" : "bg-white/15"
            }`} />
            <span className={`font-mono text-[10px] ${i === step ? "text-white/60" : "text-white/20"}`}>
              {s.title}
            </span>
          </div>
        ))}
      </div>

      {/* step content */}
      <div className="px-5 pt-5 pb-4" style={{ minHeight: 200 }}>
        <AnimatePresence mode="wait">
          <motion.div key={step} {...SLIDE} transition={{ duration: 0.2 }}>
            <h3 className="font-mono text-sm text-white/80 mb-4">{current.title}</h3>
            {current.content}
          </motion.div>
        </AnimatePresence>
      </div>

      {/* navigation */}
      <div className="flex items-center justify-between px-5 py-3 border-t border-white/8">
        <button
          onClick={() => setStep((s) => Math.max(0, s - 1))}
          disabled={step === 0}
          className="font-mono text-xs text-white/30 hover:text-white/60 disabled:opacity-20 transition-colors"
        >
          ← back
        </button>

        <button
          disabled={!current.valid || isLoading}
          onClick={() => {
            if (isLast) onSubmit(form);
            else setStep((s) => s + 1);
          }}
          className="flex items-center gap-2 px-4 py-1.5 border border-[#00ff88]/40 rounded font-mono text-xs text-[#00ff88] hover:bg-[#00ff88]/10 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {isLoading ? (
            <motion.span animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 1, ease: "linear" }}>
              ◌
            </motion.span>
          ) : null}
          {isLast ? "Run analysis →" : "next →"}
        </button>
      </div>
    </div>
  );
}
