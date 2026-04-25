import { NextRequest, NextResponse } from "next/server";
import { createJob, startAnalysis } from "@/lib/jobs";

export async function POST(req: NextRequest) {
  const body = await req.json();
  const {
    repoUrl, issueText, provider, model, apiKey, testCommand,
    fallbackProvider, fallbackModel, fallbackApiKey,
    openPr, githubToken, baseBranch, draft,
    repoSubpath, pastedCode, maxTurns, knownTpmOverload,
    anthropicKey, openaiKey, openrouterKey,
    auditorFallbackChain,
  } = body;

  if (!repoUrl || !issueText || !provider || !model) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }
  if (openPr && !githubToken) {
    return NextResponse.json(
      { error: "openPr requires a githubToken" },
      { status: 400 },
    );
  }

  const jobId = createJob();

  // fire and forget — client streams via SSE
  startAnalysis({
    jobId,
    repoUrl,
    issueText,
    provider,
    model,
    apiKey,
    testCommand: testCommand || 'python -m pytest -q || echo "no tests"',
    fallbackProvider,
    fallbackModel,
    fallbackApiKey,
    openPr: !!openPr,
    githubToken,
    baseBranch,
    draft: draft !== false,
    repoSubpath,
    pastedCode,
    maxTurns,
    knownTpmOverload,
    anthropicKey,
    openaiKey,
    openrouterKey,
    auditorFallbackChain,
  }).catch(console.error);

  return NextResponse.json({ jobId });
}
