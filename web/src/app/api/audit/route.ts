import { NextRequest, NextResponse } from "next/server";
import { spawn } from "node:child_process";
import fs        from "node:fs";
import path      from "node:path";

export const dynamic = "force-dynamic";

function findAuditBin(): string {
  if (process.env.ISSUE2PR_AUDIT_BIN) return process.env.ISSUE2PR_AUDIT_BIN;
  const candidate = path.resolve(process.cwd(), "..", ".venv", "bin", "issue2pr-audit");
  if (fs.existsSync(candidate)) return candidate;
  return "issue2pr-audit";
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body) return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });

  const { repoUrl, provider, model, tier, apiKey, issueText,
          anthropicKey, openaiKey, openrouterKey } = body;
  if (!repoUrl) return NextResponse.json({ error: "repoUrl required" }, { status: 400 });

  const bin = findAuditBin();
  const sourceRoot = path.resolve(process.cwd(), "..");
  const env = { ...process.env, PYTHONPATH: sourceRoot };

  // In Auto mode, the form sends keys per provider. Pick a "primary" probe
  // key for the audit's tier-detection step (precedence: anthropic > openrouter > openai)
  // and pass the rest so the auditor can build a multi-provider fallback chain.
  const primaryKey =
    apiKey || anthropicKey || openrouterKey || openaiKey || undefined;

  const args = [
    "--repo-url", repoUrl,
    "--cleanup",
    ...(provider      ? ["--provider", provider] : []),
    ...(model         ? ["--model",    model]    : []),
    ...(tier          ? ["--tier",     tier]     : []),
    ...(primaryKey    ? ["--api-key",  primaryKey] : []),
    // Multi-key Auto mode — auditor probes each independently.
    ...(anthropicKey  ? ["--anthropic-key",  anthropicKey]  : []),
    ...(openaiKey     ? ["--openai-key",     openaiKey]     : []),
    ...(openrouterKey ? ["--openrouter-key", openrouterKey] : []),
    // Truncate to keep CLI args reasonable; Claude Haiku still gets the full
    // issue context inside the prompt, but the OS argv has limits.
    ...(issueText     ? ["--issue-text", String(issueText).slice(0, 8000)] : []),
  ];

  return new Promise<NextResponse>((resolve) => {
    let stdout = "";
    let stderr = "";
    const proc = spawn(bin, args, { env });
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    proc.on("close", (code) => {
      // Audit emits structured JSON on both success AND expected failures
      // (bad repo URL, private repo, etc.). Try to parse stdout first — it
      // usually has a more actionable error message than `audit exited 1`.
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && parsed.error) {
            resolve(NextResponse.json({ error: String(parsed.error) }, { status: 400 }));
            return;
          }
          if (code === 0) {
            resolve(NextResponse.json(parsed));
            return;
          }
        } catch {
          // Fall through to the generic error branch below.
        }
      }
      resolve(
        NextResponse.json(
          { error: stderr.trim() || `audit exited ${code}` },
          { status: 500 },
        ),
      );
    });
  });
}
