import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import path from "node:path";
import { removeThumbsForVideo } from "@/lib/filmstrip";
import { log } from "@/lib/logstore";
import { cancelJob, settleJob } from "@/lib/runner";
import { isActiveJob } from "@/lib/jobs";
import { OUT_DIR, store } from "@/lib/store";

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v = store.videos.get(id);
  if (!v) return NextResponse.json({ error: "unknown video" }, { status: 404 });
  // Stop the video's queued/running exports before the video goes, and
  // wait for the killed children to actually release their files: the
  // kill is async, and removing the dirs while a child still holds a
  // handle would EBUSY/EPERM on Windows. A late store update of a running
  // job is a no-op once the video is gone (store.updateJob).
  const settling: Promise<void>[] = [];
  for (const j of store.jobs.values()) {
    if (j.videoId === id && isActiveJob(j)) {
      cancelJob(j.id);
      settling.push(settleJob(j.id));
    }
  }
  await Promise.all(settling);
  // The video's per-id runtime dirs go with it: its export files (which
  // can be several GB) and its filmstrip cache. The uploads dir is handled
  // by removeVideo for uploaded sources. A duration-check ffprobe can still
  // hold an export file open for a moment after the encodes are killed
  // (Windows: EBUSY/EPERM on remove) - when a dir does not go, KEEP the
  // session (the user retries once the probe releases the file) instead of
  // half-deleting: the store rows go only after the dirs are gone.
  try {
    fs.rmSync(path.join(OUT_DIR, id), { recursive: true, force: true });
    removeThumbsForVideo(id);
    store.removeVideo(id);
    store.removeJobsForVideo(id);
    log("server", "ok", `removed video ${v.name}`);
  } catch (e) {
    log("server", "error", `could not remove ${v.name}: ${e instanceof Error ? e.message : String(e)}`);
    return NextResponse.json(
      { error: `the video's files are still in use, retry in a moment: ${e instanceof Error ? e.message : String(e)}` },
      { status: 500 },
    );
  }
  return NextResponse.json({ ok: true });
}
