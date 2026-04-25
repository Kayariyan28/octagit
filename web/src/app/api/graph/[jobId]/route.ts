import { NextResponse } from "next/server";
import { spawn }        from "node:child_process";
import fs               from "node:fs";
import path             from "node:path";
import { getJob }       from "@/lib/jobs";

export const dynamic = "force-dynamic";

export async function GET(
  _req: Request,
  { params }: { params: { jobId: string } },
) {
  const job = getJob(params.jobId);
  if (!job) {
    return NextResponse.json({ error: "Job not found" }, { status: 404 });
  }
  if (job.status === "running") {
    return NextResponse.json({ error: "Analysis still running" }, { status: 202 });
  }
  if (!fs.existsSync(job.repoPath)) {
    return NextResponse.json(
      { error: "Repo directory has already been cleaned up" },
      { status: 410 },
    );
  }

  const sourceRoot  = path.resolve(process.cwd(), "..");
  const graphScript = path.join(sourceRoot, "issue2pr", "graph.py");
  const venvPython  = path.join(sourceRoot, ".venv", "bin", "python3");
  const python      = fs.existsSync(venvPython) ? venvPython : "python3";

  return new Promise<NextResponse>((resolve) => {
    let stdout = "";
    let stderr = "";

    const proc = spawn(python, [graphScript, "--repo", job.repoPath], {
      env: { ...process.env, PYTHONPATH: sourceRoot },
    });

    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));

    proc.on("close", (code: number | null) => {
      if (code !== 0 || !stdout.trim()) {
        resolve(
          NextResponse.json(
            { error: stderr.trim() || "Graph generation failed" },
            { status: 500 },
          ),
        );
        return;
      }
      try {
        const graph = JSON.parse(stdout);
        resolve(NextResponse.json(graph));
      } catch {
        resolve(
          NextResponse.json({ error: "Graph script produced invalid JSON" }, { status: 500 }),
        );
      }
    });
  });
}
