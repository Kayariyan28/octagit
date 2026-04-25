import { spawn, ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/** Probe a local OpenAI-compatible server and return the list of loaded model
 *  names. Empty array means either the server is down OR it has no models
 *  loaded — either way, we shouldn't add it to the fallback chain.
 *
 *  Ollama responds on /api/tags with `{ models: [{ name: "qwen:7b" }] }`.
 *  OpenAI-compatible servers respond on /v1/models with `{ data: [{ id: "..." }] }`. */
async function probeLocalServer(url: string): Promise<string[]> {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 1000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve([]); return; }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const names: string[] = [];
          // Ollama: { models: [{ name: "qwen2.5-coder:7b" }, …] }
          if (Array.isArray(parsed?.models)) {
            for (const m of parsed.models) {
              if (typeof m?.name === "string") names.push(m.name);
            }
          }
          // OpenAI-compatible: { data: [{ id: "…" }, …] }
          if (Array.isArray(parsed?.data)) {
            for (const m of parsed.data) {
              if (typeof m?.id === "string") names.push(m.id);
            }
          }
          resolve(names);
        } catch {
          resolve([]);
        }
      });
      res.on("error", () => resolve([]));
    });
    req.on("error", () => resolve([]));
    req.on("timeout", () => { req.destroy(); resolve([]); });
  });
}

/** Pick the model slug to use for a local hop. Prefer the server's own
 *  model list (so we never send Ollama a request for a model it doesn't
 *  have). Falls back to the registry default only if the list is empty. */
function pickLocalModel(
  provider: string,
  preferred: string,
  loaded: string[],
): string | null {
  if (loaded.length === 0) return null;
  const bareName = (s: string) => s.replace(/^ollama_chat\//, "");
  // 1. Exact match on preferred (allowing for the ollama_chat/ prefix).
  const preferredBare = bareName(preferred);
  if (loaded.includes(preferredBare)) {
    return provider === "ollama" ? `ollama_chat/${preferredBare}` : preferredBare;
  }
  // 2. First loaded model. For Ollama, filter out the `:cloud` variants that
  //    require a cloud key — they defeat the point of a local hop.
  const usable = provider === "ollama"
    ? loaded.filter((n) => !n.endsWith(":cloud"))
    : loaded;
  if (usable.length === 0) return null;
  const pick = usable[0];
  return provider === "ollama" ? `ollama_chat/${pick}` : pick;
}

export type EventType = "stdout" | "stderr" | "system" | "done" | "error" | "pr";

export interface JobEvent {
  type: EventType;
  data: string;
  ts: number;
}

export interface Job {
  id: string;
  status: "running" | "done" | "error";
  events: JobEvent[];
  subscribers: Set<(e: JobEvent) => void>;
  process?: ChildProcess;
  repoPath: string;
  toolCalls: number;
  filesRead: number;
  prUrl?: string;
}

// Singleton via global so the same Map is shared across all Next.js
// API-route module instances (they each re-execute the module otherwise).
declare global {
  // eslint-disable-next-line no-var
  var __issue2pr_jobs: Map<string, Job> | undefined;
}
globalThis.__issue2pr_jobs ??= new Map<string, Job>();
const jobs = globalThis.__issue2pr_jobs;

export function createJob(): string {
  const id = randomUUID();
  jobs.set(id, {
    id,
    status: "running",
    events: [],
    subscribers: new Set(),
    repoPath: `/tmp/issue2pr-repo-${id}`,
    toolCalls: 0,
    filesRead: 0,
  });
  return id;
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function subscribe(
  id: string,
  cb: (e: JobEvent) => void
): () => void {
  const job = jobs.get(id);
  if (!job) return () => {};
  // replay buffered events, then subscribe
  job.events.forEach(cb);
  job.subscribers.add(cb);
  return () => job.subscribers.delete(cb);
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

function stripAnsi(s: string): string {
  return s.replaceAll(ANSI_RE, "");
}

const PR_URL_RE = /PR_URL:\s*(https:\/\/github\.com\/[^\s]+)/;

function emit(job: Job, type: EventType, data: string) {
  const ev: JobEvent = { type, data: stripAnsi(data), ts: Date.now() };
  job.events.push(ev);
  job.subscribers.forEach((cb) => cb(ev));

  // track tool call activity for grid
  if (type === "stdout") {
    if (/✔.*_file|✔.*git_|✔.*run_tests|✔.*search/.test(data)) job.toolCalls++;
    if (/read_file|list_files/.test(data)) job.filesRead++;
    const prMatch = PR_URL_RE.exec(data);
    if (prMatch && !job.prUrl) {
      job.prUrl = prMatch[1];
      const prEv: JobEvent = { type: "pr", data: prMatch[1], ts: Date.now() };
      job.events.push(prEv);
      job.subscribers.forEach((cb) => cb(prEv));
    }
  }
}

function findIssue2prBin(): string {
  if (process.env.ISSUE2PR_BIN) return process.env.ISSUE2PR_BIN;
  // resolve relative to this file: web/src/lib/ → web/ → issue2pr/ → .venv/
  const candidate = path.resolve(process.cwd(), "..", ".venv", "bin", "issue2pr");
  if (fs.existsSync(candidate)) return candidate;
  return "issue2pr"; // hope it's on PATH
}

export async function startAnalysis(opts: {
  jobId: string;
  repoUrl: string;
  issueText: string;
  provider: string;
  model: string;
  apiKey?: string;
  testCommand: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  fallbackApiKey?: string;
  openPr?: boolean;
  githubToken?: string;
  baseBranch?: string;
  draft?: boolean;
  /** Subdirectory or file path inside the cloned repo to restrict the analysis to. */
  repoSubpath?: string;
  /** Pasted code section. When set, written to `__pasted__.txt` inside the
   *  analysis target and used as the sole input (overrides repoSubpath scope). */
  pastedCode?: string;
  /** Adaptive turn cap from auditor (overrides backend default of 25). */
  maxTurns?: number;
  /** Set when audit detected the user's tier can't sustain the burst —
   *  disables the 60s rate-limit retry that would just hit the same 429. */
  knownTpmOverload?: boolean;
  /** Multi-key Auto: keys for each cloud provider. All env vars get set so
   *  the backend's mid-run auto-switch can walk between providers without
   *  re-prompting. */
  anthropicKey?:  string;
  openaiKey?:     string;
  openrouterKey?: string;
  /** Auditor-built fallback chain (only entries actually viable for the
   *  burst). Preferred over the heuristic chain we build from keys. */
  auditorFallbackChain?: Array<{ provider: string; model: string }>;
}) {
  const job = jobs.get(opts.jobId);
  if (!job) throw new Error("Job not found");

  // Add source root to PYTHONPATH so the editable pip install is found
  const sourceRoot = path.resolve(process.cwd(), "..");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONPATH: sourceRoot,
  };
  if (opts.apiKey) {
    if (opts.provider === "openai")     env.OPENAI_API_KEY     = opts.apiKey;
    if (opts.provider === "anthropic")  env.ANTHROPIC_API_KEY  = opts.apiKey;
    if (opts.provider === "openrouter") env.OPENROUTER_API_KEY = opts.apiKey;
  }
  // Multi-key Auto: every key the user supplied goes into the env so the
  // mid-run auto-switch in main.py can hop between providers without
  // re-prompting for credentials.
  if (opts.anthropicKey)  env.ANTHROPIC_API_KEY  = env.ANTHROPIC_API_KEY  || opts.anthropicKey;
  if (opts.openaiKey)     env.OPENAI_API_KEY     = env.OPENAI_API_KEY     || opts.openaiKey;
  if (opts.openrouterKey) env.OPENROUTER_API_KEY = env.OPENROUTER_API_KEY || opts.openrouterKey;
  // Fallback key pre-seeded so the subprocess can use it without re-reading from args
  if (opts.fallbackApiKey) {
    if (opts.fallbackProvider === "openai")     env.OPENAI_API_KEY     = env.OPENAI_API_KEY     || opts.fallbackApiKey;
    if (opts.fallbackProvider === "anthropic")  env.ANTHROPIC_API_KEY  = env.ANTHROPIC_API_KEY  || opts.fallbackApiKey;
    if (opts.fallbackProvider === "openrouter") env.OPENROUTER_API_KEY = env.OPENROUTER_API_KEY || opts.fallbackApiKey;
  }

  const issueFile = `/tmp/issue2pr-issue-${opts.jobId}.md`;
  fs.writeFileSync(issueFile, opts.issueText);

  // Guarantee a clean slate — wipe any leftover directory from a prior run
  fs.rmSync(job.repoPath, { recursive: true, force: true });

  const repoPath = job.repoPath;
  function cleanup() {
    fs.rmSync(repoPath, { recursive: true, force: true });
    fs.rmSync(issueFile, { force: true });
    jobs.delete(opts.jobId);
  }

  // Probe every known local LLM server in parallel. Each entry is the
  // backend's provider name + default URL + model slug used in the chain.
  // Any server that responds gets appended to the fallback chain, so the
  // run can complete without internet/quota as long as ANY local server is up.
  const LOCAL_SERVERS: Array<{
    provider: string; url: string; model: string; label: string;
  }> = [
    { provider: "ollama",    url: "http://localhost:11434/api/tags", model: "ollama_chat/qwen2.5-coder:7b", label: "Ollama" },
    { provider: "lmstudio",  url: "http://localhost:1234/v1/models", model: "qwen2.5-coder-7b-instruct",   label: "LM Studio" },
    { provider: "llamacpp",  url: "http://localhost:8080/v1/models", model: "default",                     label: "llama.cpp" },
    { provider: "jan",       url: "http://localhost:1337/v1/models", model: "default",                     label: "Jan.ai" },
    { provider: "gpt4all",   url: "http://localhost:4891/v1/models", model: "default",                     label: "GPT4All" },
    { provider: "vllm",      url: "http://localhost:8000/v1/models", model: "default",                     label: "vLLM" },
    { provider: "textgen",   url: "http://localhost:5000/v1/models", model: "default",                     label: "text-gen-webui" },
  ];
  const probeResults = await Promise.all(
    LOCAL_SERVERS.map((s) => probeLocalServer(s.url)),
  );
  // Only keep servers that actually have a usable model loaded — otherwise
  // the hop hangs sending requests for models the server doesn't have.
  const reachableLocals = LOCAL_SERVERS
    .map((s, i) => {
      const model = pickLocalModel(s.provider, s.model, probeResults[i]);
      return model ? { ...s, model } : null;
    })
    .filter((s): s is typeof LOCAL_SERVERS[number] => s !== null);

  if (reachableLocals.length > 0) {
    emit(job, "system",
      `Local LLM servers detected (${reachableLocals.map((s) => s.label).join(", ")}) — ` +
      `appended to fallback chain as last-resort hops.\n`);
  }

  emit(job, "system", `Cloning ${opts.repoUrl} …\n`);

  const clone = spawn("git", ["clone", "--depth", "1", opts.repoUrl, job.repoPath], { env });
  clone.stderr.on("data", (d) => emit(job, "system", d.toString()));
  clone.stdout.on("data", (d) => emit(job, "system", d.toString()));

  clone.on("close", (code) => {
    if (code !== 0) {
      emit(job, "error", "Failed to clone repository.\n");
      job.status = "error";
      cleanup();   // remove partial clone immediately
      return;
    }

    emit(job, "system", "Repository cloned. Starting analysis…\n\n");

    const bin = findIssue2prBin();
    // Resolve the analysis target. When the user narrowed scope via the
    // audit modal, point the agent at that subpath instead of the whole
    // clone so it stays inside the chosen model's context budget.
    let analysisRoot = opts.repoSubpath
      ? path.join(job.repoPath, opts.repoSubpath)
      : job.repoPath;
    if (opts.repoSubpath && !fs.existsSync(analysisRoot)) {
      emit(job, "error", `Subpath not found in repo: ${opts.repoSubpath}\n`);
      job.status = "error";
      cleanup();
      return;
    }
    // Pasted-section override: write the snippet into a freshly carved-out
    // directory containing only that file, then point the agent there. This
    // guarantees the analyst sees only the pasted code regardless of how
    // big the rest of the repo is.
    if (opts.pastedCode) {
      const pastedDir = path.join(job.repoPath, "__pasted_section__");
      fs.mkdirSync(pastedDir, { recursive: true });
      fs.writeFileSync(path.join(pastedDir, "__pasted__.txt"), opts.pastedCode);
      analysisRoot = pastedDir;
      emit(job, "system",
        `Pasted-section mode: analyst will only inspect ` +
        `${opts.pastedCode.length} chars of pasted code.\n`);
    }
    const args = [
      "--provider",      opts.provider,
      "--model",         opts.model,
      "--repo",          analysisRoot,
      "--issue-file",    issueFile,
      "--test-command",  opts.testCommand,
      "--max-files",     "3",
      "--no-fallback",
      "--max-retries",   "0",
      "--retry-delay",   "60",
      // Don't pass --cleanup here — the agent would delete the clone before
      // the graph endpoint can read it. Cleanup is handled by the timer in
      // the close handler below (5-10 min depending on success).
      ...(opts.maxTurns ? ["--max-turns", String(opts.maxTurns)] : []),
      ...(opts.knownTpmOverload ? ["--known-tpm-overload"] : []),
      // Mid-run auto-switch: build a chain that's actually viable.
      // Priority:
      //   1. Auditor's `fallbackChain` — only models that pass real TPM viability
      //   2. Heuristic chain from any other keys the user supplied
      //   3. Local Ollama / LM Studio if reachable (zero rate limit, last resort)
      // Each hop is tried in order; first success wins.
      ...(() => {
        type ChainEntry = { provider: string; model: string };
        const chain: ChainEntry[] = [];
        const seen = new Set<string>();
        const add = (p: string, m: string) => {
          const key = `${p}::${m}`;
          if (seen.has(key)) return;
          if (p === opts.provider && m === opts.model) return;  // skip primary
          seen.add(key);
          chain.push({ provider: p, model: m });
        };
        // 1. Auditor's pre-validated chain (highest confidence)
        if (opts.auditorFallbackChain) {
          for (const e of opts.auditorFallbackChain) add(e.provider, e.model);
        }
        // 2. Heuristic from keys — each provider gets MULTIPLE models in the
        //    chain so a paid Sonnet/GPT-4.1 key actually gets tried after
        //    the cheap default fails. Order per provider: biggest-tier first
        //    (where paid keys shine), then cheaper fallbacks.
        const providerModels: Record<string, string[]> = {
          anthropic: [
            // Sonnet 4.6 first — paid-tier users have much higher TPM here
            // than on Haiku, and 1M context handles big repos.
            "anthropic/claude-sonnet-4-6",
            "anthropic/claude-haiku-4-5-20251001",
          ],
          openai: [
            // GPT-4.1 has 1M context and tier1 has 800k TPM — paid users
            // should try this before the cheaper mini.
            "gpt-4.1",
            "gpt-4.1-mini",
          ],
          openrouter: [
            "openrouter/meta-llama/llama-3.3-70b-instruct:free",
          ],
        };
        const priorities: Array<[string, string|undefined]> = [
          ["anthropic",  opts.anthropicKey],
          ["openai",     opts.openaiKey],
          ["openrouter", opts.openrouterKey],
        ];
        for (const [prov, key] of priorities) {
          if (!key) continue;
          for (const m of providerModels[prov] ?? []) add(prov, m);
        }
        // 3. Every reachable local server — zero rate limits, guaranteed
        //    completion if any of them is running. Order: Ollama first
        //    (most common), then the rest in registry order.
        for (const local of reachableLocals) {
          add(local.provider, local.model);
        }
        return chain.length ? ["--fallback-chain", JSON.stringify(chain)] : [];
      })(),
      ...(opts.fallbackProvider ? ["--fallback-provider", opts.fallbackProvider] : []),
      ...(opts.fallbackModel    ? ["--fallback-model",    opts.fallbackModel]    : []),
      ...(opts.fallbackApiKey   ? ["--fallback-key",      opts.fallbackApiKey]   : []),
      ...(opts.openPr && opts.githubToken
        ? [
            "--open-pr",
            "--repo-url",     opts.repoUrl,
            "--github-token", opts.githubToken,
            ...(opts.baseBranch ? ["--base-branch", opts.baseBranch] : []),
            ...(opts.draft === false ? ["--no-draft"] : []),
          ]
        : []),
    ];

    const proc = spawn(bin, args, { env });
    job.process = proc;

    // Line-buffer subprocess output so each emit() carries a complete line.
    // Without this, long lines (e.g. the OCTAGIT_RECOMMENDATION JSON) get
    // split across multiple data events, the frontend's startsWith() check
    // sees a truncated line, JSON.parse fails, and the recovery overlay
    // never appears. Hold partial trailing text until the next "\n" arrives.
    let stdoutTail = "";
    let stderrTail = "";
    proc.stdout.on("data", (d: Buffer) => {
      stdoutTail += d.toString();
      const lines = stdoutTail.split("\n");
      stdoutTail = lines.pop() ?? "";  // partial tail (no \n yet)
      for (const line of lines) emit(job, "stdout", line + "\n");
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderrTail += d.toString();
      const lines = stderrTail.split("\n");
      stderrTail = lines.pop() ?? "";
      for (const line of lines) emit(job, "stderr", line + "\n");
    });

    proc.on("close", (exitCode) => {
      // Flush any trailing partial lines (output that didn't end in \n).
      if (stdoutTail) emit(job, "stdout", stdoutTail);
      if (stderrTail) emit(job, "stderr", stderrTail);
      stdoutTail = "";
      stderrTail = "";

      job.status = exitCode === 0 ? "done" : "error";
      emit(job, "done", `\nProcess finished (exit ${exitCode})\n`);

      // Cleanup agent: keep the clone briefly so the context-graph endpoint
      // can render it (the graph runs on-demand when the user clicks "open
      // map"), then delete. 10 min on success (longer interaction window),
      // 5 min on failure (still enough to inspect the partial graph).
      const keepFor = exitCode === 0 ? 10 * 60 * 1000 : 5 * 60 * 1000;
      const minutes = Math.round(keepFor / 60000);
      emit(job, "system",
        `Cleanup agent: clone will be deleted in ${minutes} min ` +
        `(open the context map first if you want to inspect it).\n`);
      setTimeout(() => {
        cleanup();
        // Note: subscribers may already be gone by now; that's fine.
      }, keepFor);
    });
  });
}
