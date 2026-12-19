import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { probeVideo } from "@/lib/ffmpeg";
import { removeOrphanedThumbs } from "@/lib/filmstrip";
import { ingestNotice, sweepIngest } from "@/lib/ingest";
import { log } from "@/lib/logstore";
import { UPLOADS_DIR, store } from "@/lib/store";
import { type VideoInfo } from "@/lib/types";
import { newVideoId } from "@/lib/vodDate";

// Safety valve only; real VODs are loaded by path.
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024 * 1024;

async function registerPath(abs: string): Promise<VideoInfo> {
  if (!fs.existsSync(abs)) throw new Error("file not found");
  const info = await probeVideo(abs);
  if (!info.width) throw new Error("no video stream found");
  const v: VideoInfo = {
    id: newVideoId(path.basename(abs)),
    name: path.basename(abs),
    path: abs,
    uploaded: false,
    ...info,
  };
  store.addVideo(v);
  log("server", "ok", `registered ${v.name} (${v.duration.toFixed(1)}s, ${v.width}x${v.height}, ${v.fps}fps)`);
  return v;
}

export async function POST(req: NextRequest) {
  const ctype = req.headers.get("content-type") ?? "";
  try {
    if (ctype.startsWith("application/json")) {
      const body = (await req.json()) as { path?: string };
      const p = body.path?.trim();
      if (!p) return NextResponse.json({ error: "missing path" }, { status: 400 });
      const v = await registerPath(path.resolve(p));
      return NextResponse.json({ id: v.id, video: v });
    }

    // Raw upload: stream the body straight to disk (no multipart, no memory buffer).
  const rawName = req.headers.get("x-filename") ?? "video.mp4";
  let name: string;
  try {
    // A malformed percent-encoding must not take the whole upload down.
    name = decodeURIComponent(rawName);
  } catch {
    name = rawName;
  }
  name = name.replace(/[\\/:*?"<>|]/g, " ").trim() || "video.mp4";
  // Windows reserves these device names with or without an extension: a
  // file named "nul.mp4" is uncreatable and undeletable.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) name = name.replace(/^[^.]*/, "_");
    const id = newVideoId(name);
    const dir = path.join(UPLOADS_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    const ws = fs.createWriteStream(dest);
    const reader = (req.body as ReadableStream<Uint8Array>).getReader();
    let written = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += value.length;
        if (written > MAX_UPLOAD_BYTES) throw new Error("upload too large");
        if (!ws.write(Buffer.from(value))) await once(ws, "drain");
      }
      ws.end();
      await once(ws, "finish");
    } catch (e) {
      ws.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      log("server", "error", `upload of ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
      return NextResponse.json(
        { error: `upload failed: ${e instanceof Error ? e.message : e}` },
        { status: 400 },
      );
    }
    let v: VideoInfo;
    try {
      const info = await probeVideo(dest);
      if (!info.width) throw new Error("no video stream found");
      v = { id, name, path: dest, uploaded: true, ...info };
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      log("server", "error", `uploaded ${name} could not be probed: ${e instanceof Error ? e.message : String(e)}`);
      return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
    store.addVideo(v);
    log("server", "ok", `uploaded ${name} (${v.duration.toFixed(1)}s, ${v.width}x${v.height}, ${v.fps}fps)`);
    return NextResponse.json({ id: v.id, video: v });
  } catch (e) {
    log("server", "error", `video request failed: ${e instanceof Error ? e.message : String(e)}`);
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}

/**
 * Page load = ingest trigger: sweep the drop folder before answering, so a
 * file placed in ingest/ shows up (and is auto-selected) on the next
 * navigation/refresh.
 */
export async function GET() {
  const report = await sweepIngest();
  // The store may have just self-healed sessions whose source file was
  // deleted outside the app: their filmstrip caches go with the rows.
  removeOrphanedThumbs(store.videos.keys());
  return NextResponse.json({
    videos: [...store.videos.values()],
    ...report,
    notice: ingestNotice(report),
  });
}
