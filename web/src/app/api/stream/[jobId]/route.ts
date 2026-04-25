import { NextRequest } from "next/server";
import { subscribe, getJob } from "@/lib/jobs";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: { jobId: string } }
) {
  const { jobId } = params;

  if (!getJob(jobId)) {
    return new Response("Job not found", { status: 404 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch {}
      };
      const send = (ev: { type: string; data: string; ts: number }) => {
        if (closed) return;  // late event after close — drop silently
        try {
          const payload = JSON.stringify({ type: ev.type, data: ev.data, ts: ev.ts });
          controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
        } catch {
          // Controller may have been closed between the `closed` check and
          // enqueue (race when client disconnects mid-emit). Swallow.
          closed = true;
          return;
        }
        if (ev.type === "done" || ev.type === "error") {
          safeClose();
        }
      };

      const unsub = subscribe(jobId, send);

      // cleanup if client disconnects
      _req.signal.addEventListener("abort", () => {
        unsub();
        safeClose();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type":  "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection":    "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
