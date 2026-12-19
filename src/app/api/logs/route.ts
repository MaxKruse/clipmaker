import { NextResponse } from "next/server";
import { readLogs } from "@/lib/logstore";

/**
 * The server's terminal log, newest last: `?src=` filters to one source
 * (and everything below it - "job" matches every job line, "job:<id>"
 * only that job), `?limit=` caps the returned lines (default 500, max
 * 2000). The terminal modal polls this while it is open.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const src = q.get("src") ?? undefined;
  const requested = Number(q.get("limit"));
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 2000) : 500;
  return NextResponse.json({ lines: readLogs({ src, limit }) });
}