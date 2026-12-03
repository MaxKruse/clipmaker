import { spawn } from "node:child_process";
import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { exportDir } from "@/lib/jobFiles";
import { OUT_DIR, store } from "@/lib/store";

/**
 * Reveal the video's export folder in the OS file manager (the place the
 * export modal's downloads and the re-exported files live on disk). The id
 * must name a session video, so the opened path always stays under out/.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!store.videos.has(id) || id.includes("/") || id.includes("\\") || id.includes("..")) {
    return NextResponse.json({ error: "unknown video" }, { status: 404 });
  }
  const dir = exportDir(OUT_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const [bin, args] =
    process.platform === "win32"
      ? ["explorer", [dir]]
      : process.platform === "darwin"
        ? ["open", [dir]]
        : ["xdg-open", [dir]];
  const child = spawn(bin, args, { stdio: "ignore", detached: true });
  child.unref();
  return NextResponse.json({ ok: true });
}
