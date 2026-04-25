"use client";
import { useState, useCallback, useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { ArrowLeft, RotateCcw } from "lucide-react";
import ActivityGrid from "./ActivityGrid";
import WebTerminal, { TerminalLine } from "./WebTerminal";
import RepoTerrainModal from "./RepoTerrainModal";
import AuditModal from "./AuditModal";
import OctopusIcon from "./OctopusIcon";
import SolarSystemBackground from "./SolarSystemBackground";
import OctopusMascot from "./OctopusMascot";
import OctopusRecommendationOverlay from "./OctopusRecommendationOverlay";

// ── hallucination patterns ────────────────────────────────────────────────
// JSON tool call printed as text  {"name": "read_file", ...}
const RAW_JSON_TOOL_RE  = /\{"name":\s*"(list_files|read_file|write_file|git_status|git_diff|run_tests|search_code)"/;
// Bash-style fake invocation  $ read_file ...
const FAKE_BASH_TOOL_RE = /^\$\s*(search_code|read_file|write_file|list_files|git_status|git_diff|run_tests)\b/m;
// Leaked subprocess clone path in model output
const LEAKED_TMPDIR_RE  = /\/tmp\/issue2pr-repo-[0-9a-f-]{36}/;
// Llama 3 / Meta special-token tool calls  <|python_tag|>func(  or  <|tool_call|>
const LLAMA_TAG_RE      = /<\|(python_tag|tool_call|tool_calls)\|>/;
// Any angle-bracket special token followed by a known tool name
const SPECIAL_TOKEN_TOOL_RE = /<\|\w+\|>\s*(read_file|write_file|list_files|git_status|git_diff|run_tests|search_code)/;

function detectHallucination(lines: TerminalLine[]): boolean {
  // Only inspect the model's own stdout — system/done lines contain our own
  // infrastructure output (e.g. git clone paths) that would cause false positives.
  const agentOut = lines.filter((l) => l.type === "stdout").map((l) => l.text).join("\n");
  return (
    RAW_JSON_TOOL_RE.test(agentOut)       ||
    FAKE_BASH_TOOL_RE.test(agentOut)      ||
    LEAKED_TMPDIR_RE.test(agentOut)       ||
    LLAMA_TAG_RE.test(agentOut)           ||
    SPECIAL_TOKEN_TOOL_RE.test(agentOut)
  );
}

// ── data ──────────────────────────────────────────────────────────────────
// "auto" is special — backend picks the best model from the user's available
// keys via the LLM auditor's recommendation. needsKey=true because at least
// one cloud key is required for the auditor to make sense.
const PROVIDERS = [
  { value: "auto",         label: "Auto",         sub: "auditor picks", defaultModel: "",                                         needsKey: true,  isLocal: false },
  { value: "ollama",       label: "Ollama",       sub: "local",  defaultModel: "ollama_chat/qwen2.5-coder:7b",                  needsKey: false, isLocal: true  },
  { value: "anthropic",    label: "Anthropic",    sub: "cloud",  defaultModel: "anthropic/claude-sonnet-4-6",                   needsKey: true,  isLocal: false },
  { value: "openai",       label: "OpenAI",       sub: "cloud",  defaultModel: "gpt-4.1-mini",                                  needsKey: true,  isLocal: false },
  { value: "openrouter",   label: "OpenRouter",   sub: "200k TPM free", defaultModel: "openrouter/meta-llama/llama-3.3-70b-instruct:free", needsKey: true,  isLocal: false },
  { value: "huggingface",  label: "HuggingFace",  sub: "cloud",  defaultModel: "huggingface/meta-llama/Llama-3.3-70B-Instruct", needsKey: true,  isLocal: true  },
];

const CLOUD_PROVIDERS = [
  { value: "anthropic", label: "Anthropic", defaultModel: "anthropic/claude-sonnet-4-6" },
  { value: "openai",    label: "OpenAI",    defaultModel: "gpt-4.1-mini" },
];

interface FormData {
  repoUrl: string; issueText: string; provider: string;
  model: string; apiKey: string; testCommand: string;
  fallbackProvider: string; fallbackModel: string; fallbackApiKey: string;
  openPr: boolean; githubToken: string; baseBranch: string; draft: boolean;
  // Optional subpath inside the cloned repo to restrict analysis to. Set by
  // AuditModal when the repo is too large for the chosen model's budget.
  repoSubpath?: string;
  // Optional pasted code section — written to a temp file inside the analysis
  // target and used as the sole input. Overrides subpath when both are set.
  pastedCode?: string;
  // Adaptive turn budget (computed from repo size by the auditor). Lifts
  // the previous hard-coded 12-turn cap for non-trivial repos.
  maxTurns?: number;
  // Set when audit detected the user's tier can't sustain the burst.
  knownTpmOverload?: boolean;
  // Multi-key Auto mode: optional keys for each cloud provider. Auditor
  // probes each, picks the best. Backend fallback chain walks through them
  // on rate-limit / context errors.
  anthropicKey?: string;
  openaiKey?: string;
  openrouterKey?: string;
  // Pre-validated fallback chain returned by the auditor (real TPM viability).
  auditorFallbackChain?: Array<{ provider: string; model: string }>;
}

type Phase    = "form" | "running" | "done" | "hallucinated" | "error";
type FormStep = 1 | 2;

// ── sub-components ────────────────────────────────────────────────────────
function StepDot({ n, active, onClick }: { readonly n: number; readonly active: boolean; readonly onClick?: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`w-6 h-6 flex items-center justify-center rounded-full text-[11px] transition-all
        ${active ? "border border-gray-400 text-gray-200" : "text-gray-600 hover:text-gray-400"}`}
    >
      {n}
    </button>
  );
}

function ProviderPill({
  label, sub, active, onClick,
}: { readonly label: string; readonly sub: string; readonly active: boolean; readonly onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`flex items-center gap-3 px-5 py-2.5 rounded-full border transition-colors text-[13px]
        ${active ? "border-gray-500 bg-[#333] text-white" : "border-gray-700 text-gray-400 hover:border-gray-500"}`}
    >
      <div className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center ${active ? "border-gray-400" : "border-gray-600"}`}>
        {active && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
      </div>
      {label}
      <span className="text-[10px] text-gray-600">{sub}</span>
    </button>
  );
}

// ── main component ────────────────────────────────────────────────────────
export default function AnalyzerView() {
  const [phase,     setPhase]     = useState<Phase>("form");
  const [formStep,  setFormStep]  = useState<FormStep>(1);
  const [lines,     setLines]     = useState<TerminalLine[]>([]);
  const [toolCalls, setToolCalls] = useState(0);
  const [filesRead, setFilesRead] = useState(0);
  const [loading,   setLoading]   = useState(false);
  const [jobId,     setJobId]     = useState<string | null>(null);
  const [showGraph,   setShowGraph]   = useState(false);
  const [runFailed,   setRunFailed]   = useState(false);
  const [prUrl,       setPrUrl]       = useState<string | null>(null);
  const [showAudit,   setShowAudit]   = useState(false);
  // Set when the backend emits OCTAGIT_CONTEXT_EXCEEDED — the analyst halted
  // because the chosen model's context window was too small. Surfaces a
  // dedicated upgrade panel instead of the generic hallucination fallback.
  const [needsUpgrade, setNeedsUpgrade] = useState(false);
  // Set when the backend emits OCTAGIT_RECOMMENDATION — every fallback hop
  // failed and the recovery recommender produced a structured next-step
  // recommendation for the user.
  const [recommendation, setRecommendation] = useState<{
    summary: string;
    rootCause: string;
    recommended: Array<{ label: string; tier: string; command_or_url: string; why: string }>;
    llmRationale: string | null;
    failures: Array<{ provider: string; model: string; reason: string; detail?: string }>;
  } | null>(null);
  // Set when the backend emits OCTAGIT_FINAL_REPORT — the analysis (possibly
  // via an auto-switched model) produced a final output. Same overlay, but
  // success-mode: "This is what I got through checking" + report body.
  const [finalReport, setFinalReport] = useState<{ kind: "success"; text: string } | null>(null);
  // Stash the LAST advisor payload separately from the active-overlay state.
  // Graph modal reads from this so the synthesized-fallback graph still has
  // data even after the overlay is dismissed (when user clicks "View map").
  const lastAdvisorRef = useRef<{
    recommendation: typeof recommendation;
    finalReport:    typeof finalReport;
  }>({ recommendation: null, finalReport: null });
  if (recommendation) lastAdvisorRef.current.recommendation = recommendation;
  if (finalReport)    lastAdvisorRef.current.finalReport    = finalReport;

  // post-run manual fallback panel (shown when backend signals OCTAGIT_RUN_FAILED
  // and no auto-fallback was configured)
  const [fbProvider, setFbProvider] = useState("anthropic");
  const [fbModel,    setFbModel]    = useState(CLOUD_PROVIDERS[0].defaultModel);
  const [fbKey,      setFbKey]      = useState("");
  const [fbLoading,  setFbLoading]  = useState(false);

  // form
  const [form, setForm] = useState<FormData>({
    repoUrl:          "",
    issueText:        "",
    provider:         "auto",
    model:            "",   // Auto-populated by the auditor on approval
    apiKey:           "",
    testCommand:      'python -m pytest -q || echo "no tests"',
    fallbackProvider: "openrouter",
    fallbackModel:    "openrouter/meta-llama/llama-3.3-70b-instruct:free",
    fallbackApiKey:   "",
    openPr:           false,
    githubToken:      "",
    baseBranch:       "",
    draft:            true,
  });
  const lastForm = useRef<FormData | null>(null);

  // Dev-only demo trigger: ?demo=success or ?demo=failure pre-populates the
  // overlay state so we can verify animations without a real agent run.
  // Harmless in production — just a convenience for visual QA.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mode = new URLSearchParams(window.location.search).get("demo");
    if (mode === "success" || mode === "failure") {
      // Set a fake jobId so the in-overlay "view context map" button renders
      // in demo mode. Clicking it will still open the graph modal which will
      // show a "repo cleaned up" error — that's fine for visual QA.
      setJobId("demo-job");
    }
    if (mode === "success") {
      setFinalReport({
        kind: "success",
        text: [
          "SUMMARY",
          "Fixed the off-by-one error in evaluate.py — the loop in simulated_verifier",
          "was iterating one too few times, causing the last lemma to be skipped.",
          "",
          "CHANGED_FILES",
          "  src/evaluate.py",
          "",
          "TEST_RESULTS",
          "  $ pytest -q",
          "  ..........  (12 passed in 0.83s)",
          "",
          "RISKS",
          "  Low — single-line change to the loop bound. All existing tests pass.",
          "",
          "SUGGESTED_COMMIT_MESSAGE",
          "  fix: off-by-one in simulated_verifier loop bound",
          "",
          "SUGGESTED_PR_TITLE",
          "  Fix off-by-one error in simulated_verifier",
          "",
          "SUGGESTED_PR_BODY",
          "  The loop in `simulated_verifier` was using `range(len(parts) - 1)` when",
          "  it should have been `range(len(parts))`. This caused the last lemma in",
          "  each proof to be silently dropped during validation. Fixed with a",
          "  one-line change and verified all 12 existing tests still pass.",
        ].join("\n"),
      });
    } else if (mode === "failure") {
      setRecommendation({
        summary: "Add a paid cloud key or pull a 14B+ local model.",
        rootCause:
          "The chain hit a mix of rate-limit and capability failures — no single remedy fixes all of them.",
        llmRationale:
          "Your free-tier cloud keys are capped below the 91k burst this repo needs, and the 7B local models are too small for reliable multi-turn tool use. A paid Anthropic tier or a 14B+ local model breaks both limits at once.",
        recommended: [
          {
            label:          "Claude Haiku 4.5 (cheap cloud)",
            tier:           "$0.80/$4 per Mtok",
            command_or_url: "https://console.anthropic.com/settings/keys",
            why:            "Reliable + low cost for typical issue-fixing workloads.",
          },
          {
            label:          "qwen2.5-coder:14b via Ollama",
            tier:           "free, local",
            command_or_url: "ollama pull qwen2.5-coder:14b",
            why:            "Eliminates rate limits AND has enough size for tool use.",
          },
        ],
        failures: [
          { provider: "openrouter", model: "meta-llama/llama-3.3-70b:free", reason: "rate-limited" },
          { provider: "anthropic",  model: "claude-haiku-4-5",              reason: "rate-limited" },
          { provider: "ollama",     model: "qwen2.5-coder:7b",              reason: "hallucinated" },
          { provider: "lmstudio",   model: "qwen2.5-coder-7b-instruct",     reason: "error" },
        ],
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setField = <K extends keyof FormData>(key: K, val: FormData[K]) =>
    setForm((f) => ({ ...f, [key]: val }));

  const selectedProvider = PROVIDERS.find((p) => p.value === form.provider)!;
  const isAutoMode = form.provider === "auto";
  const step1Valid = form.repoUrl.includes("github.com") && form.issueText.trim().length > 10;
  // Auto mode: requires AT LEAST one key across the four optional inputs.
  // Other providers: require a model + key (if cloud).
  const autoHasAnyKey =
    form.apiKey.length > 8 ||
    (form.anthropicKey?.length ?? 0) > 8 ||
    (form.openaiKey?.length ?? 0) > 8 ||
    (form.openrouterKey?.length ?? 0) > 8;
  const step2Valid =
    (isAutoMode
      ? autoHasAnyKey
      : !!form.model && (!selectedProvider.needsKey || form.apiKey.length > 8)) &&
    (!form.openPr || form.githubToken.length > 8);

  const addLine = useCallback((type: TerminalLine["type"], text: string) => {
    setLines((prev) => [...prev, { type, text }]);
    if (type === "stdout") {
      if (/✔.*(_file|git_|run_tests|search)/.test(text)) setToolCalls((n) => n + 1);
      if (/read_file|list_files/.test(text)) setFilesRead((n) => n + 1);
    }
  }, []);

  const runAnalysis = useCallback(async (data: FormData) => {
    lastForm.current = data;
    setLoading(true);
    setLines([]);
    setToolCalls(0);
    setFilesRead(0);
    setJobId(null);
    setShowGraph(false);
    setPrUrl(null);

    try {
      const payload = {
        ...data,
        // Only send fallback fields if a key was actually supplied
        ...(data.fallbackApiKey
          ? { fallbackProvider: data.fallbackProvider, fallbackModel: data.fallbackModel, fallbackApiKey: data.fallbackApiKey }
          : {}),
        // Only forward PR fields if the user opted in + supplied a token
        ...(data.openPr && data.githubToken
          ? { openPr: true, githubToken: data.githubToken, baseBranch: data.baseBranch || undefined, draft: data.draft }
          : {}),
        // Only forward subpath when set — backend treats undefined as "whole repo"
        ...(data.repoSubpath ? { repoSubpath: data.repoSubpath } : {}),
        // Pasted-section snippet, if any (overrides subpath in jobs.ts)
        ...(data.pastedCode ? { pastedCode: data.pastedCode } : {}),
        // Adaptive turn cap from auditor — overrides backend's 25-turn default
        ...(data.maxTurns ? { maxTurns: data.maxTurns } : {}),
        // Skip the 60s rate-limit retry when audit already flagged the tier
        ...(data.knownTpmOverload ? { knownTpmOverload: true } : {}),
        // Multi-key Auto: forward all provided cloud keys so the backend can
        // build a fallback chain for mid-run auto-switching.
        ...(data.anthropicKey  ? { anthropicKey:  data.anthropicKey  } : {}),
        ...(data.openaiKey     ? { openaiKey:     data.openaiKey     } : {}),
        ...(data.openrouterKey ? { openrouterKey: data.openrouterKey } : {}),
        // Auditor's TPM-validated fallback chain (overrides heuristic chain in jobs.ts)
        ...(data.auditorFallbackChain?.length
          ? { auditorFallbackChain: data.auditorFallbackChain } : {}),
      };
      const res = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const { jobId: newJobId, error } = await res.json();
      if (error) { addLine("error", error); setPhase("error"); setLoading(false); return; }

      setJobId(newJobId);
      setPhase("running");
      setLoading(false);

      const collected: TerminalLine[] = [];
      const es = new EventSource(`/api/stream/${newJobId}`);

      let seenRunFailed = false;
      let seenContextExceeded = false;

      es.onmessage = (e) => {
        const ev = JSON.parse(e.data) as { type: string; data: string };
        // Out-of-band PR event surfaced by jobs.ts when it detects PR_URL: in stdout.
        if (ev.type === "pr") {
          setPrUrl(ev.data);
          return;
        }
        const type = ev.type as TerminalLine["type"];
        ev.data.split("\n").forEach((line) => {
          if (line || ev.data.endsWith("\n")) {
            // Backend reliability signal — model produced no useful output
            if (type === "stdout" && line.trim() === "OCTAGIT_RUN_FAILED") {
              seenRunFailed = true;
              setRunFailed(true);
              return; // don't show this internal marker in the terminal
            }
            // Auditor-to-analyst halt signal — analyst stopped because the
            // chosen model's context window is too small for the repo.
            if (type === "stdout" && line.trim() === "OCTAGIT_CONTEXT_EXCEEDED") {
              seenContextExceeded = true;
              setNeedsUpgrade(true);
              return;
            }
            // Tier overload — fallback model hit a 429 on the first request.
            // Same UX as context-exceeded: surface the upgrade-key panel.
            if (type === "stdout" && line.trim() === "OCTAGIT_TIER_OVERLOAD") {
              seenContextExceeded = true;
              setNeedsUpgrade(true);
              return;
            }
            // Recovery recommendation: backend exhausted every fallback and
            // emitted a structured next-step recommendation as JSON.
            if (type === "stdout" && line.startsWith("OCTAGIT_RECOMMENDATION ")) {
              try {
                const json = JSON.parse(line.slice("OCTAGIT_RECOMMENDATION ".length));
                setRecommendation(json);
              } catch {
                // Malformed JSON — drop the marker, the regular fail UX still fires.
              }
              return;
            }
            // Final report: successful (or auto-switched) analysis produced
            // a final output. Surface it in the octopus-advisor overlay in
            // "success" mode alongside the normal terminal scroll.
            if (type === "stdout" && line.startsWith("OCTAGIT_FINAL_REPORT ")) {
              try {
                const json = JSON.parse(line.slice("OCTAGIT_FINAL_REPORT ".length));
                if (json?.text) {
                  setFinalReport({ kind: "success", text: String(json.text) });
                }
              } catch {
                // Malformed — no overlay; report still appears in terminal.
              }
              return;
            }
            collected.push({ type, text: line });
            addLine(type, line);
          }
        });
        if (ev.type === "done" || ev.type === "error") {
          es.close();
          const hallucinated = detectHallucination(collected) || seenRunFailed;
          if (seenContextExceeded) setPhase("hallucinated");
          else if (hallucinated) setPhase("hallucinated");
          else if (ev.type === "done") setPhase("done");
          else setPhase("error");
        }
      };
      es.onerror = () => { addLine("error", "Connection lost."); setPhase("error"); es.close(); };
    } catch (err) {
      addLine("error", String(err));
      setPhase("error");
      setLoading(false);
    }
  }, [addLine]);

  const handleFallback = useCallback(async () => {
    if (!lastForm.current) return;
    setFbLoading(true);
    addLine("system", `\nRetrying with ${fbProvider} / ${fbModel}…\n`);
    await runAnalysis({ ...lastForm.current, provider: fbProvider, model: fbModel, apiKey: fbKey });
    setFbLoading(false);
  }, [fbProvider, fbModel, fbKey, runAnalysis, addLine]);

  const reset = () => {
    setPhase("form");
    setFormStep(1);
    setLines([]);
    setToolCalls(0);
    setFilesRead(0);
    setFbKey("");
    setJobId(null);
    setShowGraph(false);
    setRunFailed(false);
    setNeedsUpgrade(false);
    setRecommendation(null);
    setFinalReport(null);
    setPrUrl(null);
  };

  const phaseLabel: Record<Phase, string> = {
    form:         "configure analysis",
    running:      "agent is working…",
    done:         "analysis complete",
    hallucinated: "reliability check failed",
    error:        "analysis failed",
  };

  let gridLabel = "Agent activity";
  if (phase === "running") gridLabel = "Live agent activity";
  else if (phase === "done") gridLabel = "Analysis complete";

  return (
    <div className="relative min-h-screen bg-[#111111] flex items-start justify-center p-4 pt-6 font-mono font-light">
      {/* Bitmap solar system behind all three analyzer phases */}
      <SolarSystemBackground />
      {/* Wandering octopus mascot — roams the viewport across all three phases */}
      <OctopusMascot size={40} />
      <div
        className="w-full max-w-[1200px] bg-[#222222]/85 backdrop-blur-sm rounded-md shadow-2xl border border-gray-800 flex flex-col relative z-10"
        style={{ minHeight: "760px" }}
      >
        {/* Yellow accent bar */}
        <div className="h-1.5 bg-[#e41e26] w-full rounded-t-md" />

        {/* Navbar */}
        <nav className="flex items-center justify-between px-8 py-5 border-b border-gray-800/60">
          <div className="flex items-center gap-3">
            <OctopusIcon size={22} color="#e41e26" />
            <span className="font-medium tracking-widest text-lg" style={{ color: "#e41e26" }}>
              OctaGit
            </span>
          </div>
          <div className="hidden md:flex items-center gap-8">
            {["how it works", "providers", "github"].map((l) => (
              <button key={l} className="text-[11px] text-gray-400 hover:text-gray-200 transition-colors">
                {l}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-4">
            {phase !== "form" && (
              <button
                onClick={reset}
                className="flex items-center gap-1.5 text-[11px] text-gray-400 hover:text-gray-200 transition-colors"
              >
                <RotateCcw size={12} /> new analysis
              </button>
            )}
          </div>
        </nav>

        {/* Sub-header */}
        <div className="px-8 py-5 flex items-center justify-between border-b border-gray-800/40">
          <div className="flex items-baseline gap-4">
            <h1 className="text-2xl font-semibold tracking-tight">
              <span style={{ color: "#e41e26" }}>OctaGit</span>{" "}
              <span className="text-gray-600">/</span> <span className="text-white">Analyzer</span>
            </h1>
            <span className="text-[12px] text-gray-600 tracking-wide hidden md:block">
              {phaseLabel[phase]}
            </span>
          </div>
          {phase !== "form" && (() => {
            let dotColor = "bg-red-400";
            if (phase === "running") dotColor = "bg-[#e41e26]";
            else if (phase === "done") dotColor = "bg-[#e41e26]";
            return (
              <motion.div
                className={`w-2 h-2 rounded-full ${dotColor}`}
                animate={phase === "running" ? { scale: [1, 1.4, 1] } : {}}
                transition={{ repeat: Infinity, duration: 1 }}
              />
            );
          })()}
        </div>

        {/* ── form: step 1 ─────────────────────────────────────────────── */}
        {phase === "form" && formStep === 1 && (
          <div className="flex-1 flex px-8 py-10">
            <div className="w-1/4 flex flex-col">
              <div className="flex items-center gap-3 mb-8">
                <div className="flex gap-2">
                  <StepDot n={1} active={true} />
                  <StepDot n={2} active={false} />
                  <StepDot n={3} active={false} />
                </div>
              </div>
              <h2 className="text-[28px] leading-[1.1] font-light text-white mb-auto">
                target<br />repository
              </h2>
              <div className="mt-auto pb-4">
                <button
                  disabled={!step1Valid}
                  onClick={() => setFormStep(2)}
                  className="px-10 py-2.5 rounded-full border border-gray-500 text-[13px] text-gray-300 hover:bg-gray-800 transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
                >
                  next
                </button>
              </div>
            </div>

            <div className="flex-1 pl-12 pr-8 flex flex-col gap-6 justify-center">
              <div className="flex flex-col gap-2">
                <label htmlFor="repo-url" className="text-[12px] text-gray-400 ml-4">github repository url</label>
                <input
                  id="repo-url"
                  autoFocus
                  value={form.repoUrl}
                  onChange={(e) => setField("repoUrl", e.target.value)}
                  placeholder="https://github.com/owner/repo.git"
                  className="bg-transparent border border-gray-700 rounded-full px-5 py-2.5 text-white text-[13px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors"
                />
              </div>
              <div className="flex flex-col gap-2">
                <label htmlFor="issue-text" className="text-[12px] text-gray-400 ml-4">issue description</label>
                <textarea
                  id="issue-text"
                  rows={7}
                  value={form.issueText}
                  onChange={(e) => setField("issueText", e.target.value)}
                  placeholder={"## Bug: describe the issue or paste the GitHub issue body…"}
                  className="bg-transparent border border-gray-700 rounded-2xl px-5 py-3 text-white text-[13px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors resize-none"
                />
              </div>
            </div>
          </div>
        )}

        {/* ── form: step 2 ─────────────────────────────────────────────── */}
        {phase === "form" && formStep === 2 && (
          <div className="flex-1 flex px-8 py-10">
            <div className="w-1/4 flex flex-col">
              <div className="flex items-center gap-3 mb-8">
                <button onClick={() => setFormStep(1)} className="text-gray-500 hover:text-gray-300">
                  <ArrowLeft size={16} />
                </button>
                <div className="flex gap-2">
                  <StepDot n={1} active={false} onClick={() => setFormStep(1)} />
                  <StepDot n={2} active={true} />
                  <StepDot n={3} active={false} />
                </div>
              </div>
              <h2 className="text-[28px] leading-[1.1] font-light text-white mb-auto">
                configure<br />agent
              </h2>
              <div className="mt-auto pb-4">
                <button
                  disabled={!step2Valid || loading}
                  onClick={() => setShowAudit(true)}
                  className="px-10 py-2.5 rounded-full border border-[#e41e26]/60 text-[13px] text-[#e41e26] hover:bg-[#e41e26]/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-2"
                >
                  {loading && (
                    <motion.span animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 1, ease: "linear" }}>
                      ◌
                    </motion.span>
                  )}
                  run analysis
                </button>
              </div>
            </div>

            <div className="flex-1 pl-12 pr-8 flex flex-col gap-6 justify-center">
              <div className="flex flex-col gap-3">
                <span className="text-[12px] text-gray-400 ml-4">provider</span>
                <div className="flex flex-wrap gap-3">
                  {PROVIDERS.map((p) => (
                    <ProviderPill
                      key={p.value}
                      label={p.label}
                      sub={p.sub}
                      active={form.provider === p.value}
                      onClick={() => { setField("provider", p.value); setField("model", p.defaultModel); }}
                    />
                  ))}
                </div>
              </div>

              {!isAutoMode && (
                <div className="flex flex-col gap-2">
                  <label htmlFor="model-input" className="text-[12px] text-gray-400 ml-4">model</label>
                  <input
                    id="model-input"
                    value={form.model}
                    onChange={(e) => setField("model", e.target.value)}
                    className="bg-transparent border border-gray-700 rounded-full px-5 py-2.5 text-white text-[13px] focus:outline-none focus:border-gray-500 transition-colors font-mono text-[12px]"
                  />
                </div>
              )}
              {isAutoMode && (
                <div className="border border-gray-700/50 rounded-xl p-3 text-[11px] text-gray-400">
                  <span className="text-[#e41e26]">◆</span>{" "}
                  Auto mode: the LLM auditor reads your repo + issue and picks the best
                  model from your supplied key. Provider is detected from the key prefix
                  (<span className="font-mono">sk-ant-</span> = Anthropic,{" "}
                  <span className="font-mono">sk-or-</span> = OpenRouter,{" "}
                  <span className="font-mono">sk-</span> = OpenAI).
                </div>
              )}

              {selectedProvider.needsKey && !isAutoMode && (
                <div className="flex flex-col gap-2">
                  <label htmlFor="api-key" className="text-[12px] text-gray-400 ml-4">api key</label>
                  <input
                    id="api-key"
                    type="password"
                    value={form.apiKey}
                    onChange={(e) => setField("apiKey", e.target.value)}
                    placeholder="sk-…"
                    className="bg-transparent border border-gray-700 rounded-full px-5 py-2.5 text-white text-[13px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors"
                  />
                </div>
              )}
              {isAutoMode && (
                <div className="border border-gray-700/50 rounded-xl p-4 flex flex-col gap-3">
                  <p className="text-[11px] text-gray-300 font-medium">
                    api keys <span className="text-gray-600 font-normal">(at least one — more = better fallback chain)</span>
                  </p>
                  {[
                    { field: "anthropicKey",  label: "Anthropic",  placeholder: "sk-ant-…" },
                    { field: "openaiKey",     label: "OpenAI",     placeholder: "sk-…" },
                    { field: "openrouterKey", label: "OpenRouter", placeholder: "sk-or-…" },
                  ].map((k) => (
                    <div key={k.field} className="flex items-center gap-3">
                      <span className="text-[11px] text-gray-500 w-20 shrink-0">{k.label}</span>
                      <input
                        type="password"
                        value={(form[k.field as keyof FormData] as string) || ""}
                        onChange={(e) => setField(k.field as keyof FormData, e.target.value)}
                        placeholder={k.placeholder}
                        className="flex-1 bg-transparent border border-gray-700 rounded-full px-4 py-2 text-white text-[12px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors"
                      />
                    </div>
                  ))}
                  <p className="text-[10px] text-gray-600 pt-1">
                    The auditor probes each key, picks the best model. Mid-run failures
                    auto-switch to the next viable model in the chain — no panel popup.
                  </p>
                </div>
              )}

              <div className="flex flex-col gap-2">
                <label htmlFor="test-cmd" className="text-[12px] text-gray-400 ml-4">test command</label>
                <input
                  id="test-cmd"
                  value={form.testCommand}
                  onChange={(e) => setField("testCommand", e.target.value)}
                  className="bg-transparent border border-gray-700 rounded-full px-5 py-2.5 text-white font-mono text-[12px] focus:outline-none focus:border-gray-500 transition-colors"
                />
                <p className="text-[10px] text-gray-600 ml-5">runs inside the cloned repo after the fix is applied</p>
              </div>

              {/* GitHub PR — optional: branch, push, open draft PR on success */}
              <div className="border border-gray-700/50 rounded-xl p-4 flex flex-col gap-3 mt-1">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.openPr}
                    onChange={(e) => setField("openPr", e.target.checked)}
                    className="accent-[#e41e26]"
                  />
                  <span className="text-[12px] text-gray-300 font-medium">open draft pr on success</span>
                  <span className="text-[10px] text-gray-600 ml-1">pushes a branch + calls GitHub API</span>
                </label>

                {form.openPr && (
                  <div className="flex flex-col gap-3 pl-6">
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="gh-token" className="text-[11px] text-gray-500 ml-4">
                        github token <span className="text-gray-700">(needs repo scope)</span>
                      </label>
                      <input
                        id="gh-token"
                        type="password"
                        value={form.githubToken}
                        onChange={(e) => setField("githubToken", e.target.value)}
                        placeholder="ghp_…"
                        className="bg-transparent border border-gray-700 rounded-full px-4 py-2 text-white text-[12px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="flex flex-col gap-1.5">
                        <label htmlFor="base-branch" className="text-[11px] text-gray-500 ml-4">
                          base branch <span className="text-gray-700">(auto-detect if blank)</span>
                        </label>
                        <input
                          id="base-branch"
                          value={form.baseBranch}
                          onChange={(e) => setField("baseBranch", e.target.value)}
                          placeholder="main"
                          className="bg-transparent border border-gray-700 rounded-full px-4 py-2 text-white font-mono text-[11px] focus:outline-none focus:border-gray-500 transition-colors"
                        />
                      </div>
                      <label className="flex items-center gap-2 mt-6">
                        <input
                          type="checkbox"
                          checked={form.draft}
                          onChange={(e) => setField("draft", e.target.checked)}
                          className="accent-[#e41e26]"
                        />
                        <span className="text-[11px] text-gray-400">open as draft</span>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              {/* Cloud fallback — only shown for local / weak providers */}
              {selectedProvider.isLocal && (
                <div className="border border-gray-700/50 rounded-xl p-4 flex flex-col gap-3 mt-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-[#e41e26]">⚡</span>
                    <span className="text-[12px] text-gray-300 font-medium">cloud fallback</span>
                    <span className="text-[10px] text-gray-600 ml-1">auto-escalates if local model fails</span>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {CLOUD_PROVIDERS.map((p) => (
                      <button
                        key={p.value}
                        onClick={() => {
                          setField("fallbackProvider", p.value);
                          setField("fallbackModel", p.defaultModel);
                        }}
                        className={`flex items-center gap-2 px-4 py-1.5 rounded-full border transition-colors text-[12px]
                          ${form.fallbackProvider === p.value
                            ? "border-gray-500 bg-[#333] text-white"
                            : "border-gray-700 text-gray-500 hover:border-gray-600"}`}
                      >
                        <div className={`w-2.5 h-2.5 rounded-full border flex items-center justify-center ${form.fallbackProvider === p.value ? "border-gray-400" : "border-gray-600"}`}>
                          {form.fallbackProvider === p.value && <div className="w-1 h-1 rounded-full bg-white" />}
                        </div>
                        {p.label}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="fb-model-cfg" className="text-[11px] text-gray-500 ml-4">fallback model</label>
                      <input
                        id="fb-model-cfg"
                        value={form.fallbackModel}
                        onChange={(e) => setField("fallbackModel", e.target.value)}
                        className="bg-transparent border border-gray-700 rounded-full px-4 py-2 text-white font-mono text-[11px] focus:outline-none focus:border-gray-500 transition-colors"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="fb-key-cfg" className="text-[11px] text-gray-500 ml-4">api key <span className="text-gray-700">(optional — enables auto-retry)</span></label>
                      <input
                        id="fb-key-cfg"
                        type="password"
                        value={form.fallbackApiKey}
                        onChange={(e) => setField("fallbackApiKey", e.target.value)}
                        placeholder="sk-…"
                        className="bg-transparent border border-gray-700 rounded-full px-4 py-2 text-white text-[12px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── analysis phase (step 3) ───────────────────────────────────── */}
        {phase !== "form" && (
          <div className="flex-1 flex flex-col px-8 py-8 space-y-5">
            <div className="flex items-center gap-3">
              <div className="flex gap-2">
                <StepDot n={1} active={false} />
                <StepDot n={2} active={false} />
                <StepDot n={3} active={true} />
              </div>
              <span className="text-[12px] text-gray-500">analysis</span>
            </div>

            <ActivityGrid
              isRunning={phase === "running"}
              toolCalls={toolCalls}
              filesRead={filesRead}
              label={gridLabel}
            />

            <WebTerminal lines={lines} isRunning={phase === "running"} />

            {prUrl && (
              <motion.a
                href={prUrl}
                target="_blank"
                rel="noreferrer"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                className="flex items-center justify-between border border-[#e41e26]/40 rounded-lg bg-[#e41e26]/5 px-5 py-3 hover:bg-[#e41e26]/10 transition-colors"
              >
                <div className="flex items-center gap-3">
                  <span className="text-[#e41e26] text-lg leading-none">✔</span>
                  <div>
                    <p className="text-sm text-[#e41e26] font-medium">Draft PR opened</p>
                    <p className="text-[11px] text-gray-400 font-mono">{prUrl}</p>
                  </div>
                </div>
                <span className="text-[11px] text-[#e41e26]">open on github →</span>
              </motion.a>
            )}

            {(phase === "done" || phase === "hallucinated" || phase === "error") && jobId && (
              <div className="flex items-center justify-between border border-[#e41e26]/25 bg-[#e41e26]/[0.04] rounded-lg px-5 py-3">
                <div className="flex items-center gap-3">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#e41e26]" />
                  <div>
                    <p className="text-[12px] text-white">
                      {phase === "done"
                        ? "Interactive context map ready"
                        : "Partial context map available"}
                    </p>
                    <p className="text-[10px] text-white/40">
                      {phase === "done"
                        ? "Topographic view of the analyzed repository"
                        : "Maps whatever the agent inspected before halting"}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setShowGraph(true)}
                  className="px-4 py-1.5 rounded-full border border-[#e41e26]/50 text-[11px] text-[#e41e26] hover:bg-[#e41e26]/10 transition-colors"
                >
                  open map →
                </button>
              </div>
            )}

            {/* RepoTerrainModal has moved to the view root so it's
                mountable from the advisor overlay too. */}

            {/* Recovery recommendation is now rendered as a full-screen
                octopus speech overlay (see OctopusRecommendationOverlay
                mounted at the root of this view, below). */}

            {/* Hallucination fallback */}
            <AnimatePresence>
              {phase === "hallucinated" && (
                <motion.div
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -8 }}
                  className="border border-[#e41e26]/30 rounded-lg bg-[#e41e26]/5 p-5 space-y-4"
                >
                  <div className="flex items-start gap-3">
                    <span className="text-[#e41e26] text-lg leading-none mt-0.5">⚠</span>
                    <div>
                      <p className="text-sm text-[#e41e26] font-medium">
                        {needsUpgrade
                          ? "Token budget exceeded — analyst halted"
                          : "Local model did not execute tools reliably"}
                      </p>
                      <p className="text-[11px] text-gray-500 mt-1">
                        {needsUpgrade
                          ? "Your selected model's context window is too small for this repository. Provide a key for a larger-context model below to continue, narrow the scope from the audit step, or end here — the partial context map is still available above."
                          : runFailed
                          ? "The model produced output but made no file changes. It may lack the capability for this task."
                          : "The model described tool calls as text instead of running them (hallucination)."}
                        {!needsUpgrade && " Retry with a cloud provider below."}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-3">
                    {CLOUD_PROVIDERS.map((p) => (
                      <button
                        key={p.value}
                        onClick={() => { setFbProvider(p.value); setFbModel(p.defaultModel); }}
                        className={`flex items-center gap-3 px-5 py-2.5 rounded-full border transition-colors text-[13px]
                          ${fbProvider === p.value
                            ? "border-gray-500 bg-[#333] text-white"
                            : "border-gray-700 text-gray-400 hover:border-gray-500"}`}
                      >
                        <div className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center ${fbProvider === p.value ? "border-gray-400" : "border-gray-600"}`}>
                          {fbProvider === p.value && <div className="w-1.5 h-1.5 rounded-full bg-white" />}
                        </div>
                        {p.label}
                      </button>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="flex flex-col gap-2">
                      <label htmlFor="fb-model" className="text-[12px] text-gray-400 ml-4">model</label>
                      <input
                        id="fb-model"
                        value={fbModel}
                        onChange={(e) => setFbModel(e.target.value)}
                        className="bg-transparent border border-gray-700 rounded-full px-5 py-2.5 text-white font-mono text-[12px] focus:outline-none focus:border-gray-500 transition-colors"
                      />
                    </div>
                    <div className="flex flex-col gap-2">
                      <label htmlFor="fb-key" className="text-[12px] text-gray-400 ml-4">api key</label>
                      <input
                        id="fb-key"
                        type="password"
                        value={fbKey}
                        onChange={(e) => setFbKey(e.target.value)}
                        placeholder="sk-…"
                        className="bg-transparent border border-gray-700 rounded-full px-5 py-2.5 text-white text-[13px] placeholder:text-gray-600 focus:outline-none focus:border-gray-500 transition-colors"
                      />
                    </div>
                  </div>

                  <button
                    disabled={fbKey.length < 8 || fbLoading}
                    onClick={handleFallback}
                    className="px-10 py-2.5 rounded-full border border-[#e41e26]/60 text-[13px] text-[#e41e26] hover:bg-[#e41e26]/10 transition-colors disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-2"
                  >
                    {fbLoading && (
                      <motion.span animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 1, ease: "linear" }}>◌</motion.span>
                    )}
                    Retry with {fbProvider} →
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

      </div>

      {/* Octopus advisor overlay — one component, two modes:
          • FAILURE: every fallback exhausted → "Don't lose hope" + recovery steps
          • SUCCESS: run completed → "This is what I got through checking" + report body
          Failure takes priority when both markers fired. */}
      <OctopusRecommendationOverlay
        payload={recommendation ?? finalReport}
        onDismiss={() => {
          setRecommendation(null);
          setFinalReport(null);
        }}
        onOpenGraph={jobId ? () => {
          // Close the overlay and pop the terrain modal. The terrain modal
          // renders over everything — no need to keep the advisor visible.
          setRecommendation(null);
          setFinalReport(null);
          setShowGraph(true);
        } : undefined}
      />

      {/* Terrain/context graph modal — mounted at the view root (not inside
          the phase-gated tree) so the advisor overlay can pop it directly.
          Fallback payload lets it synthesize a graph from the failure/report
          data when the real endpoint can't serve one. */}
      {jobId && (
        <RepoTerrainModal
          open={showGraph}
          onClose={() => setShowGraph(false)}
          jobId={jobId}
          fallback={{
            failures:    lastAdvisorRef.current.recommendation?.failures,
            recommended: lastAdvisorRef.current.recommendation?.recommended,
            summary:     lastAdvisorRef.current.recommendation?.summary,
            reportText:  lastAdvisorRef.current.finalReport?.text,
          }}
        />
      )}

      {/* Pre-flight auditor — rendered outside any phase gate because it lives
          in a portal and needs to be mountable during the form phase too. */}
      <AuditModal
        open={showAudit}
        repoUrl={form.repoUrl}
        provider={form.provider}
        model={form.model}
        apiKey={form.apiKey}
        issueText={form.issueText}
        availableKeys={{
          anthropic:  form.anthropicKey,
          openai:     form.openaiKey,
          openrouter: form.openrouterKey,
        }}
        onClose={() => setShowAudit(false)}
        onApprove={(approved) => {
          setShowAudit(false);
          // Auto-assign the audited/approved model. If the approved choice is
          // on a different provider, the modal collected a new key — use it,
          // otherwise keep the form's existing key.
          const next: FormData = {
            ...form,
            provider:             approved.provider,
            model:                approved.model,
            apiKey:               approved.apiKey ?? form.apiKey,
            repoSubpath:          approved.repoSubpath,
            pastedCode:           approved.pastedCode,
            maxTurns:             approved.maxTurns,
            knownTpmOverload:     approved.knownTpmOverload,
            auditorFallbackChain: approved.auditorFallbackChain,
          };
          setForm(next);
          runAnalysis(next);
        }}
      />
    </div>
  );
}
