import fs from "node:fs";
import path from "node:path";
import {
  buildAvifArgs,
  buildComboShareArgs,
  buildComboShareSectionArgs,
  buildConcatArgs,
  buildComboCutArgs,
  buildGifPaletteArgs,
  buildGifStage1Args,
  buildGifStage3Args,
  gifSafeFps,
  buildMp4Args,
  buildShareMp4Args,
  type Mp4Encoder,
} from "./args";
import { resolveOutKbit } from "./bitrate";
import {
  comboDuration,
  comboFade,
  comboShareRungs,
  comboShareSections,
  comboTarget,
  COMBO_SHARE_CRF,
  COMBO_SHARE_FPS,
  COMBO_SHARE_MAX_MB,
} from "./combine";
import {
  avifEncoder,
  CancelledError,
  findBin,
  nvencAvailable,
  once,
  runProgress,
  streamDurations,
  type FfmpegHandle,
} from "./ffmpeg";
import {
  buildLadder,
  emergencyRung,
  evenFloor,
  longAxis,
  sharableCap,
  type LongAxis,
  type Rung,
} from "./ladder";
import { appendWarning } from "./jobs";
import { clipFileName, combinedFileName, previewFileName } from "./names";
import { exportDir, saveTimestampsMirror } from "./jobFiles";
import { OUT_DIR, store, TMP_DIR } from "./store";
import type { JobStage } from "./stages";
import { frameAt } from "./times";
import { CANCELLED_ERROR, type Job, type VideoInfo } from "./types";

// Bounded pool: up to CONCURRENCY exports run at once. NVENC handles
// several concurrent GPU encodes, and on a CPU-only box parallel jobs
// only saturate the cores a serial run would have used anyway.
const CONCURRENCY = Math.max(1, Number(process.env.CLIPMAKER_CONCURRENCY) || 2);
const queue: Job[] = [];
const running = new Set<Job>();
// Jobs the user asked to stop. A running job is flagged here (so a cancel
// that lands between ffmpeg stages is caught at the next boundary) and its
// in-flight child is killed via `handles`.
const cancelled = new Set<string>();
const handles = new Map<string, FfmpegHandle>();

/**
 * Encode timeout: at least 60s, and 120x the clip duration - a generous
 * ceiling that only trips on a genuinely hung ffmpeg, freeing the pool.
 */
const encodeTimeout = (sec: number) => Math.max(60_000, Math.ceil(sec * 120_000));

/**
 * How far an encoded duration may miss the request before it counts as a
 * miss (in frames of the OUTPUT fps): up to this many frames is codec/
 * container rounding, not a wrong cut. The one tolerance shared by the
 * full-tier check (which retries) and the sharable check (which warns).
 */
const DURATION_TOLERANCE_FRAMES = 1.5;

/** Bytes in a megabyte - the size-cap conversions in one place. */
const MB = 1024 * 1024;

/**
 * Run a tracked encode: registers the job's kill handle (so cancelJob can
 * stop it), reports progress, and times out a hung ffmpeg. Awaits to
 * completion like the old `await runProgress(...)`.
 */
function runTracked(job: Job, bin: string, args: string[], dur: number): Promise<void> {
  const h = runProgress(bin, args, dur, makePctSink(job), encodeTimeout(dur));
  handles.set(job.id, h);
  return h.promise;
}

/** Abort a cancelled job at a stage boundary (no child to kill yet). */
function throwIfCancelled(job: Job) {
  if (cancelled.has(job.id)) throw new CancelledError();
}

/**
 * Cancel a job. Queued jobs are dropped and marked cancelled; running jobs
 * are flagged and their in-flight ffmpeg child is killed. Returns false for
 * an unknown id or a job that has already settled.
 */
export function cancelJob(id: string): boolean {
  const qi = queue.findIndex((j) => j.id === id);
  if (qi >= 0) {
    const job = queue.splice(qi, 1)[0];
    job.status = "error";
    job.stage = null;
    job.error = CANCELLED_ERROR;
    store.updateJob(job);
    return true;
  }
  const inFlight = [...running].find((j) => j.id === id);
  if (inFlight && inFlight.status === "running") {
    cancelled.add(id);
    handles.get(id)?.kill();
    return true;
  }
  return false;
}

/**
 * Resolve once the job's in-flight ffmpeg child (if any) is reaped, so a
 * caller can delete the job's files without racing the (async) kill.
 * Queued, unknown, or already-settled jobs resolve at once; a killed
 * child's CancelledError is swallowed here (the job's own settle path
 * already turned it into the "cancelled by user" status).
 */
export function settleJob(id: string): Promise<void> {
  const h = handles.get(id);
  return h ? h.promise.catch(() => undefined) : Promise.resolve();
}

/** MP4 encoder choice, probed once per process (nvenc when available). */
export const pickEncoder = once(async (): Promise<Mp4Encoder> =>
  (await nvencAvailable()) ? "h264_nvenc" : "libx264",
);

export function enqueue(job: Job) {
  store.addJob(job);
  queue.push(job);
  void pump();
}

function pump() {
  while (queue.length > 0 && running.size < CONCURRENCY) {
    const job = queue.shift()!;
    running.add(job);
    void startJob(job).finally(() => {
      running.delete(job);
      pump();
    });
  }
}

async function startJob(job: Job) {
  try {
    job.status = "running";
    job.pct = 0;
    job.stage = { id: "starting" };
    store.updateJob(job);
    await runJob(job);
    // A cancel that landed after the last stage but before this settle
    // still counts: the job settles as cancelled, not done (any stage
    // that completed keeps its outputs on the row).
    if (cancelled.has(job.id)) throw new CancelledError();
    // A finished export re-establishes the video's timestamps.txt mirror:
    // the user may have deleted the export folder (or just the file), and
    // re-exporting is the cue that the mirror belongs there again.
    try {
      saveTimestampsMirror(job.videoId, store.getClips(job.videoId), OUT_DIR);
    } catch {
      // best-effort: the job's own outputs are what matter
    }
    job.status = "done";
    job.pct = 1;
  } catch (e) {
    job.status = "error";
    job.error =
      cancelled.has(job.id) || e instanceof CancelledError
        ? CANCELLED_ERROR
        : e instanceof Error
          ? e.message
          : String(e);
  } finally {
    cancelled.delete(job.id);
    handles.delete(job.id);
    // A failed job keeps no stage: the error row only shows the message.
    job.stage = null;
    store.updateJob(job);
    fs.rmSync(path.join(TMP_DIR, job.id), { recursive: true, force: true });
  }
}

/** Per-job progress sink that persists at most twice per second. */
function makePctSink(job: Job) {
  let last = 0;
  return (pct: number) => {
    job.pct = pct;
    const now = Date.now();
    if (now - last > 500) {
      last = now;
      store.updateJob(job);
    }
  };
}

async function runJob(job: Job) {
  const video = store.videos.get(job.videoId);
  if (!video) throw new Error("source video is no longer available");
  throwIfCancelled(job);
  const tmp = path.join(TMP_DIR, job.id);
  fs.mkdirSync(tmp, { recursive: true });
  // Dated ids (a broadcast date in the source name) put every export
  // file in a subfolder of just that date under the video folder.
  const outDir = exportDir(OUT_DIR, job.videoId);
  fs.mkdirSync(outDir, { recursive: true });
  if (job.clips && job.clips.length > 1) {
    await runCombined(video, job, tmp, outDir);
    return;
  }
  if (job.clip.formats.includes("mp4")) await encodeMp4(video, job, outDir);
  const wantsGif = job.clip.formats.includes("gif");
  const wantsAvif = job.clip.formats.includes("avif");
  if (wantsGif || wantsAvif) {
    // One full-res temp cut at the anim fps feeds the sharable and the
    // full tiers (never gif/avif straight from the VOD); cut once when
    // both are requested.
    const inter = path.join(tmp, "inter.mp4");
    await cutIntermediate(video, job, inter);
    // The sharable tier is ONE mp4 per clip carrying the clip's audio
    // (Twitter does not play AVIF, and the GIFs come out too big) -
    // encoded before the slow full tiers so a cap miss fails fast.
    await encodeShareMp4(video, job, inter, tmp, outDir);
    if (wantsGif) await encodeGif(video, job, inter, tmp, outDir);
    if (wantsAvif) await encodeAvif(video, job, inter, tmp, outDir);
  }
}

/** Stage 1: the temp FULL-RES mp4 cut straight from the source, at the anim fps. */
async function cutIntermediate(video: VideoInfo, job: Job, inter: string) {
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  throwIfCancelled(job);
  job.stage = { id: "anim-cut" };
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildGifStage1Args({
      in: video.path, out: inter, start, dur, fps: clip.anim.fps, crop: clip.crop,
      fade: clip.fade ? comboFade(dur) : 0,
    }),
    dur,
  );
}

/**
 * Combined export: same-name clips concatenated into ONE mp4 compilation
 * file (mp4 only), with a short middle-sections preview alongside it.
 * Each part is cut from the source at the group's target
 * size and fps with its intro/outro fades, then the parts are
 * concatenated (concat demuxer, re-encoded with the mp4 recipe) with the
 * usual duration check + one retry.
 */
async function runCombined(video: VideoInfo, job: Job, tmp: string, outDir: string) {
  const parts = job.clips!;
  const first = parts[0];
  const target = comboTarget(parts, video);
  // One combined stream: if any part keeps audio (and the source has
  // audio) the file has audio - parts with audio off contribute a silent
  // track, so the concat never mixes streams with/without audio.
  const groupAudio = video.hasAudio && parts.some((c) => c.audio);
  const fps = first.fps;
  const total = comboDuration(parts, video.fps);
  const segs: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const start = frameAt(part.start, video.fps);
    const dur = part.end - start;
    throwIfCancelled(job);
    job.stage = { id: "combo-cut", index: i + 1, total: parts.length };
    const f = path.join(tmp, `seg-${i}.mp4`);
    await runTracked(
      job,
      findBin("ffmpeg"),
      buildComboCutArgs({
        in: video.path,
        out: f,
        start,
        dur,
        fps,
        crop: part.crop,
        targetW: target.w,
        targetH: target.h,
        fade: comboFade(dur),
        audio: groupAudio ? (part.audio ? "source" : "silent") : "none",
      }),
      dur,
    );
    segs.push(f);
  }

  const encoder = await pickEncoder();
  const kbit = resolveOutKbit(video, fps, first.quality);
  // Compilations/<note>-combined.mp4, NOT clipN-...: the parts export
  // individually alongside this file (part #N would own clipN-<note>.mp4).
  // Combined files sit in the Compilations/ folder in the export dir,
  // their previews in Compilations/Preview/.
  const outName = combinedFileName(first.note);
  const compDir = path.join(outDir, "Compilations");
  fs.mkdirSync(compDir, { recursive: true });
  const outPath = path.join(compDir, outName);
  const concat = () =>
    runTracked(
      job,
      findBin("ffmpeg"),
      buildConcatArgs({
        list: writeConcatList(tmp, "concat.txt", segs),
        out: outPath,
        audio: groupAudio,
        encoder,
        kbit,
      }),
      total,
    );
  job.stage = { id: "mp4-encode", encoder, kbit, fps };
  await concat();
  const warn = await checkDurationOrRetry(outPath, total, fps, job, concat);
  if (warn) appendWarning(job, warn);
  job.outputs.push({ kind: "mp4", name: `Compilations/${outName}`, size: fs.statSync(outPath).size, tier: "full" });

  // Preview tier: ONE file per group - every part contributes its middle
  // section (comboShareSections: ~3 min of content total, 8-15s per part,
  // a shorter part gives its whole length), each section fading in and
  // out like the full tier. The sections are concat-demuxed straight
  // through the longest-edge ladder (the full tier's own longest edge
  // first, then 1080/768/512/256) at a fixed 30fps, first rung under
  // the 48MB cap wins: Compilations/Preview/<note>-Preview.mp4. Runs
  // AFTER the full tier is on disk, so when even the smallest rung
  // exceeds the cap the full file stays and the preview is skipped with a
  // warning instead of failing the job.
  const durs = parts.map((p) => p.end - frameAt(p.start, video.fps));
  const sections = comboShareSections(durs, fps);
  const secFiles: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    throwIfCancelled(job);
    job.stage = { id: "mp4-share-cut", index: i + 1, total: sections.length };
    store.updateJob(job);
    const f = path.join(tmp, `share-sec-${i}.mp4`);
    await runTracked(
      job,
      findBin("ffmpeg"),
      buildComboShareSectionArgs({
        in: segs[i],
        out: f,
        ss: sections[i].ss,
        dur: sections[i].dur,
        fps: COMBO_SHARE_FPS,
        fade: comboFade(sections[i].dur),
        audio: groupAudio ? (parts[i].audio ? "source" : "silent") : "none",
      }),
      sections[i].dur,
    );
    secFiles.push(f);
  }
  const secDur = sections.reduce((s, x) => s + x.dur, 0);
  const rungs = comboShareRungs(target.w, target.h);
  const share = await comboShareRung(
    job, writeConcatList(tmp, "share-list.txt", secFiles), secDur, groupAudio, encoder, tmp, target, rungs,
  );
  const shareDir = path.join(compDir, "Preview");
  fs.mkdirSync(shareDir, { recursive: true });
  if (share) {
    const previewName = previewFileName(first.note);
    const sharePath = path.join(shareDir, previewName);
    fs.renameSync(share.file, sharePath);
    await checkSharableDuration(sharePath, secDur, COMBO_SHARE_FPS, job);
    job.outputs.push({
      kind: "mp4",
      name: `Compilations/Preview/${previewName}`,
      size: fs.statSync(sharePath).size,
      tier: "preview",
    });
  } else {
    const msg = `${shareCapWarning(rungs)} - no preview written; shorten the clips or raise the cap`;
    appendWarning(job, msg);
  }
  store.updateJob(job);
}

/** "the compilation preview exceeds the 48MB cap even at <smallest>px/30fps". */
function shareCapWarning(rungs: number[]): string {
  const smallest = rungs[rungs.length - 1];
  return `the compilation preview exceeds the ${COMBO_SHARE_MAX_MB}MB cap even at ${smallest}px/${COMBO_SHARE_FPS}fps`;
}

/**
 * Sharable combined tier: the sections' concat list re-encoded rung by
 * rung (highest quality first) at a fixed 30fps; the first file under
 * the 48MB cap wins. Returns null when every rung exceeds the cap (the
 * caller warns; the full file is already on disk and stays).
 */
async function comboShareRung(
  job: Job,
  list: string,
  dur: number,
  audio: boolean,
  encoder: Mp4Encoder,
  tmp: string,
  target: { w: number; h: number },
  rungs: number[],
): Promise<{ file: string; rung: number } | null> {
  const maxBytes = COMBO_SHARE_MAX_MB * MB;
  const axis = longAxis(target.w, target.h);
  const ladder: Rung[] = rungs.map((edge) => ({ edge, fps: COMBO_SHARE_FPS }));
  const hit = await walkRungs(
    job,
    ladder,
    maxBytes,
    (r) => path.join(tmp, `share-${r.edge}.mp4`),
    (r, index, total) => ({ id: "mp4-share-rung", edge: r.edge, fps: r.fps, index, total }),
    (r, f) =>
      runTracked(
        job,
        findBin("ffmpeg"),
        buildComboShareArgs({ list, out: f, fps: r.fps, edge: r.edge, axis, encoder, crf: COMBO_SHARE_CRF, audio }),
        dur,
      ),
  );
  return hit ? { file: hit.file, rung: hit.rung.edge } : null;
}

/** A concat-demuxer list file pointing at the given segments. */
function writeConcatList(tmp: string, name: string, segs: string[]): string {
  const list = path.join(tmp, name);
  fs.writeFileSync(list, segs.map((s) => `file '${s.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
  return list;
}

/**
 * Walk quality rungs top-down: encode each into its own file and return
 * the first that lands under the byte cap (an over-cap file is removed
 * as the walk goes). Returns null when every rung exceeds the cap - the
 * caller decides what that means (the sharable mp4 falls back to an
 * emergency rung or fails; the combined preview warns, its full file is
 * already on disk).
 */
async function walkRungs(
  job: Job,
  rungs: Rung[],
  maxBytes: number,
  fileFor: (rung: Rung) => string,
  stageFor: (rung: Rung, index: number, total: number) => JobStage,
  encode: (rung: Rung, file: string) => Promise<void>,
): Promise<{ file: string; rung: Rung } | null> {
  for (let i = 0; i < rungs.length; i++) {
    throwIfCancelled(job);
    const rung = rungs[i];
    const f = fileFor(rung);
    job.stage = stageFor(rung, i + 1, rungs.length);
    await encode(rung, f);
    if (fs.statSync(f).size <= maxBytes) return { file: f, rung };
    fs.rmSync(f, { force: true });
  }
  return null;
}

async function encodeMp4(video: VideoInfo, job: Job, outDir: string) {
  const clip = job.clip;
  // Floor the cut to the frame displayed at clip.start so the output's
  // first frame is the exact frame a player shows at that sub-second.
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  const kbit = resolveOutKbit(video, clip.fps, clip.quality);
  const encoder = await pickEncoder();
  throwIfCancelled(job);
  const outName = clipFileName(job.clipNo, clip.note, "mp4");
  const outPath = path.join(outDir, outName);
  const args = () =>
    buildMp4Args({
      in: video.path,
      out: outPath,
      start,
      dur,
      fps: clip.fps,
      kbit,
      audio: clip.audio && video.hasAudio,
      fade: clip.fade ? comboFade(dur) : 0,
      crop: clip.crop,
      encoder,
    });
  job.stage = { id: "mp4-encode", encoder, kbit, fps: clip.fps };
  await runTracked(job, findBin("ffmpeg"), args(), dur);
  const warn = await checkDurationOrRetry(outPath, dur, clip.fps, job, () =>
    runTracked(job, findBin("ffmpeg"), args(), dur),
  );
  if (warn) appendWarning(job, warn);
  job.outputs.push({ kind: "mp4", name: outName, size: fs.statSync(outPath).size });
  store.updateJob(job);
}

/** Warn (not fail) when a sharable mp4's duration misses the
 * request by more than 1.5 frames at the rung's fps. */
async function checkSharableDuration(
  file: string,
  dur: number,
  fps: number,
  job: Job,
): Promise<void> {
  const { container } = await streamDurations(file);
  if (Math.abs(container - dur) > DURATION_TOLERANCE_FRAMES / fps) {
    appendWarning(job, `sharable duration ${container.toFixed(2)}s vs requested ${dur.toFixed(2)}s`);
  }
}

async function checkDurationOrRetry(
  file: string,
  dur: number,
  fps: number,
  job: Job,
  rerun: () => Promise<void>,
): Promise<string | undefined> {
  const frame = DURATION_TOLERANCE_FRAMES / fps;
  let d = await streamDurations(file);
  let worst = Math.max(Math.abs(d.container - dur), Math.abs(d.video - dur));
  if (worst > frame) {
    job.stage = { id: "mp4-retry" };
    await rerun();
    d = await streamDurations(file);
    worst = Math.max(Math.abs(d.container - dur), Math.abs(d.video - dur));
  }
  return worst > frame
    ? `duration check: container ${d.container.toFixed(2)}s / video ${d.video.toFixed(2)}s vs requested ${dur.toFixed(2)}s`
    : undefined;
}

/**
 * The intermediate's dimensions and its sharable-tier scale cap/axis,
 * shared by the sharable mp4 and the gif/avif full tiers. `cap` is the
 * ladder's longest-edge limit (min of maxEdge and the full tier's
 * edge); `axis` is the axis the ladder scales along (the longer axis, so
 * a portrait crop keeps its height under maxEdge).
 */
function animFrame(
  video: VideoInfo,
  clip: Job["clip"],
): { w: number; h: number; cap: number; axis: LongAxis } {
  const w = clip.crop ? clip.crop.w : video.width;
  const h = clip.crop ? clip.crop.h : video.height;
  const { cap, axis } = sharableCap(clip.anim.maxEdge, w, h);
  return { w, h, cap, axis };
}

/**
 * GIF pipeline on the shared full-res temp cut: one palette (from the
 * cut, never the VOD), then the full tier: full-resolution at the anim
 * fps, no size cap - the original.
 */
async function encodeGif(video: VideoInfo, job: Job, inter: string, tmp: string, outDir: string) {
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  // GIF delays are whole centiseconds; at rates ffmpeg's rounding would
  // push the wrong way (30fps -> 3cs) the gif plays faster than asked,
  // so the GIF tier snaps to the nearest rate the format can hold.
  const fps = gifSafeFps(clip.anim.fps);
  const { w } = animFrame(video, clip);
  const pal = path.join(tmp, "pal.png");

  throwIfCancelled(job);
  job.stage = { id: "gif-palette" };
  await runTracked(job, findBin("ffmpeg"), buildGifPaletteArgs({ in: inter, out: pal }), dur);

  // Full tier: full resolution at the gif-safe fps, no size cap.
  const fullEdge = evenFloor(w);
  const full = path.join(tmp, "gif-full.gif");
  job.stage = { id: "gif-full", edge: fullEdge, fps };
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildGifStage3Args({ in: inter, pal, out: full, fps, edge: fullEdge }),
    dur,
  );

  const fullName = clipFileName(job.clipNo, clip.note, "gif");
  fs.renameSync(full, path.join(outDir, fullName));
  job.outputs.push({ kind: "gif", name: fullName, size: fs.statSync(path.join(outDir, fullName)).size, tier: "full" });
  store.updateJob(job);
}

/** CRF of the sharable mp4 (quality-based, so a smaller rung is a smaller file).
 * One home for the value: combine.ts's COMBO_SHARE_CRF - the same quality
 * knob for the combined preview tier. */
const SHARE_MP4_CRF = COMBO_SHARE_CRF;

/**
 * Sharable tier: ONE mp4 per clip with the clip's audio - Twitter does
 * not play AVIF, and the GIFs come out too big, so the copy meant for
 * sharing is the full-res intermediate at the anim maxEdge and fps,
 * walked down the same ping-pong ladder (edge x fps) as the GIF used to
 * be until it fits the anim maxMB cap. Written into sharable/. The Mute
 * toggle and a silent source leave it audio-less, like the main MP4.
 */
async function encodeShareMp4(video: VideoInfo, job: Job, inter: string, tmp: string, outDir: string) {
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  const { fps, maxMB } = clip.anim;
  // The ladder never upscales: capped at the frame's LONGEST edge, and
  // scaled on that axis, so a portrait crop's height stays under
  // maxEdge too; a crop (or source) smaller than maxEdge keeps what it has.
  const { cap, axis } = animFrame(video, clip);
  const encoder = await pickEncoder();

  const winner = await shareMp4Rung(job, inter, cap, maxMB, fps, encoder, clip.audio && video.hasAudio, dur, tmp, axis);
  const shareDir = path.join(outDir, "sharable");
  fs.mkdirSync(shareDir, { recursive: true });
  const name = clipFileName(job.clipNo, clip.note, "mp4");
  fs.renameSync(winner.file, path.join(shareDir, name));

  job.stage = { id: "share-verify" };
  await checkSharableDuration(path.join(shareDir, name), dur, winner.rung.fps, job);
  job.outputs.push({ kind: "mp4", name: `sharable/${name}`, size: fs.statSync(path.join(shareDir, name)).size, tier: "sharable" });
  store.updateJob(job);
}

/** Sharable mp4: the quality ladder top-down, first rung under the cap. */
async function shareMp4Rung(
  job: Job, inter: string, maxEdge: number, maxMB: number, fps: number,
  encoder: Mp4Encoder, audio: boolean, dur: number, tmp: string, axis: LongAxis,
): Promise<{ file: string; rung: Rung }> {
  const maxBytes = maxMB * MB;
  const ladder = buildLadder(maxEdge, fps);
  const hit = await walkRungs(
    job,
    ladder,
    maxBytes,
    (r) => path.join(tmp, `share-${r.edge}-${r.fps}.mp4`),
    (r, index, total) => ({ id: "share-rung", edge: r.edge, fps: r.fps, index, total }),
    (r, f) =>
      runTracked(
        job,
        findBin("ffmpeg"),
        buildShareMp4Args({ in: inter, out: f, fps: r.fps, edge: r.edge, axis, encoder, crf: SHARE_MP4_CRF, audio }),
        dur,
      ),
  );
  if (hit) return hit;
  const e = emergencyRung(maxEdge, fps);
  const f = path.join(tmp, "share-emergency.mp4");
  job.stage = { id: "share-emergency", edge: e.edge, fps: e.fps };
  throwIfCancelled(job);
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildShareMp4Args({ in: inter, out: f, fps: e.fps, edge: e.edge, axis, encoder, crf: SHARE_MP4_CRF, audio }),
    dur,
  );
  if (fs.statSync(f).size > maxBytes) {
    fs.rmSync(f, { force: true });
    throw new Error(`share mp4 exceeds the ${maxMB}MB cap even at ${e.edge}px/${e.fps}fps - shorten the clip or raise the cap`);
  }
  return { file: f, rung: e };
}

/**
 * AVIF pipeline on the shared full-res temp cut: the full tier: full
 * resolution at crf30, no size cap. Slower than the GIF path but far
 * better quality per byte.
 */
async function encodeAvif(video: VideoInfo, job: Job, inter: string, tmp: string, outDir: string) {
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  const encoder = await avifEncoder();
  if (!encoder) {
    throw new Error("this ffmpeg build has no AV1 encoder (needs libsvtav1 or libaom-av1) - re-export as mp4/gif");
  }
  throwIfCancelled(job);

  // Full tier: full resolution at crf30, no size cap.
  const fullCrf = 30;
  const full = path.join(tmp, "avif-full.avif");
  job.stage = { id: "avif-full", encoder, crf: fullCrf };
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildAvifArgs({ in: inter, out: full, crf: fullCrf, encoder }),
    dur,
  );

  const fullName = clipFileName(job.clipNo, clip.note, "avif");
  fs.renameSync(full, path.join(outDir, fullName));
  job.outputs.push({ kind: "avif", name: fullName, size: fs.statSync(path.join(outDir, fullName)).size, tier: "full" });
  store.updateJob(job);
}
