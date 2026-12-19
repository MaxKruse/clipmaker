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
  type Mp4Encoder,
} from "./args";
import { autoCrop, cropInsets, detectArgs, parseCropDetect } from "./blackbar";
import { capKbit, resolveOutKbit } from "./bitrate";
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
  run,
  runProgress,
  streamDurations,
  type FfmpegHandle,
} from "./ffmpeg";
import { edgeCap, longAxis, type Rung } from "./ladder";
import { humanSize } from "./human";
import { appendWarning } from "./jobs";
import { log } from "./logstore";
import { clipFileName, combinedFileName, previewFileName } from "./names";
import { exportDir, saveTimestampsMirror } from "./jobFiles";
import { OUT_DIR, store, TMP_DIR } from "./store";
import { stageText, type JobStage } from "./stages";
import { formatClipTime, frameAt } from "./times";
import { CANCELLED_ERROR, GIF_MAX_EDGE, MP4_MAX_MB, type Job, type VideoInfo } from "./types";
import type { CropBox } from "./crop";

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
 * mp4/combined checks (which retry) and the preview check (which warns).
 */
const DURATION_TOLERANCE_FRAMES = 1.5;

/** Bytes in a megabyte - the size-cap conversions in one place. */
const MB = 1024 * 1024;

/** The terminal-log source of a job: every job line is filterable by it. */
const jobSrc = (job: Job) => `job:${job.id}`;

/**
 * Set a job's pipeline stage AND log it: the terminal shows the same walk
 * the export modal renders (stageText is the one wording home).
 */
function setStage(job: Job, s: JobStage): void {
  job.stage = s;
  log(jobSrc(job), "info", stageText(s));
}

/** Append a job warning AND log it (warnings are the job's yellow line). */
function warnJob(job: Job, msg: string): void {
  appendWarning(job, msg);
  log(jobSrc(job), "warn", msg);
}

/**
 * Run a tracked encode: registers the job's kill handle (so cancelJob can
 * stop it), reports progress, and times out a hung ffmpeg. Awaits to
 * completion like the old `await runProgress(...)`.
 */
function runTracked(job: Job, bin: string, args: string[], dur: number): Promise<void> {
  const h = runProgress(bin, args, dur, makePctSink(job), encodeTimeout(dur), jobSrc(job));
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
    log(jobSrc(job), "warn", "cancel requested (queued)");
    return true;
  }
  const inFlight = [...running].find((j) => j.id === id);
  if (inFlight && inFlight.status === "running") {
    cancelled.add(id);
    handles.get(id)?.kill();
    log(jobSrc(inFlight), "warn", "cancel requested (running)");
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
  log(
    jobSrc(job),
    "info",
    job.clips
      ? `queued · combined export (${job.clips.length} parts)`
      : `queued · clip #${job.clipNo} "${job.clip.note || "unnamed"}"`,
  );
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
    setStage(job, { id: "starting" });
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
    log(
      jobSrc(job),
      "ok",
      job.outputs.length
        ? `done · ${job.outputs.map((o) => `${o.name} (${humanSize(o.size)})`).join(", ")}`
        : "done",
    );
  } catch (e) {
    job.status = "error";
    job.error =
      cancelled.has(job.id) || e instanceof CancelledError
        ? CANCELLED_ERROR
        : e instanceof Error
          ? e.message
          : String(e);
    log(jobSrc(job), cancelled.has(job.id) || e instanceof CancelledError ? "warn" : "error", job.error);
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
    log(jobSrc(job), "info", `combined: ${job.clips.length} parts -> Compilations/`);
    await runCombined(video, job, tmp, outDir);
    return;
  }
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  log(
    jobSrc(job),
    "info",
    `clip #${job.clipNo} "${clip.note || "unnamed"}" ${formatClipTime(start)} - ${formatClipTime(clip.end)} · ${clip.formats.join("+")}`,
  );
  // Black-bar auto-crop: one decode-only pass over the clip's own range
  // before any encode; solid black borders are cropped out of the export
  // on the fly (the stored clip crop never changes).
  const crop = await detectAutoCrop(video, job, clip.crop, start, dur, `clip #${job.clipNo}`);
  if (clip.formats.includes("mp4")) await encodeMp4(video, job, outDir, crop, start, dur);
  if (clip.formats.includes("animated")) {
    // One full-res temp cut at the anim fps feeds the gif and the avif
    // (never gif/avif straight from the VOD).
    const inter = path.join(tmp, "inter.mp4");
    await cutIntermediate(video, job, inter, crop, start, dur);
    await encodeGif(video, job, inter, tmp, outDir, crop);
    await encodeAvif(video, job, inter, tmp, outDir);
  }
}

/**
 * Black-bar auto-crop: one decode-only pass over the clip's range (its
 * crop chain + cropdetect, no encode) and the black borders the median
 * frame reports are cropped out of the EXPORT's crop on the fly - the
 * stored clip crop never changes. Tilted crops skip the pass (a border in
 * the straightened output does not map back to a source-space box).
 * Returns the crop to encode with: the adjusted box, or the clip's own.
 */
async function detectAutoCrop(
  video: VideoInfo,
  job: Job,
  crop: CropBox | null,
  start: number,
  dur: number,
  label: string,
): Promise<CropBox | null> {
  if (crop && crop.angle !== 0) {
    log(jobSrc(job), "info", `${label}: tilted crop - black-bar pass skipped`);
    return crop;
  }
  throwIfCancelled(job);
  setStage(job, { id: "autocrop" });
  store.updateJob(job);
  const { stderr } = await run(
    findBin("ffmpeg"),
    detectArgs({ in: video.path, start, dur, crop }),
    encodeTimeout(dur),
    jobSrc(job),
  );
  const result = autoCrop(video, crop, parseCropDetect(stderr)) ?? crop;
  const bars = cropInsets(crop, result, { width: video.width, height: video.height });
  if (bars && result) {
    log(
      jobSrc(job),
      "ok",
      `${label}: black bars cropped out (t${bars.top} b${bars.bottom} l${bars.left} r${bars.right} px) -> ${result.w}x${result.h}`,
    );
  }
  return result;
}

/** Stage 1: the temp FULL-RES mp4 cut straight from the source, at the anim fps. */
async function cutIntermediate(
  video: VideoInfo,
  job: Job,
  inter: string,
  crop: CropBox | null,
  start: number,
  dur: number,
) {
  const clip = job.clip;
  throwIfCancelled(job);
  setStage(job, { id: "anim-cut" });
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildGifStage1Args({
      in: video.path, out: inter, start, dur, fps: clip.anim.fps, crop,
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
  // Black-bar auto-crop per part (one decode pass each): the adjusted
  // crops feed the group target and every part cut.
  const crops: (CropBox | null)[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const start = frameAt(part.start, video.fps);
    crops.push(
      await detectAutoCrop(video, job, part.crop, start, part.end - start, `part ${i + 1}/${parts.length}`),
    );
  }
  const target = comboTarget(parts.map((p, i) => ({ ...p, crop: crops[i] })), video);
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
    setStage(job, { id: "combo-cut", index: i + 1, total: parts.length });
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
        crop: crops[i],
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
  setStage(job, { id: "mp4-encode", encoder, kbit, fps });
  await concat();
  const warn = await checkDurationOrRetry(outPath, total, fps, job, concat);
  if (warn) warnJob(job, warn);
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
    setStage(job, { id: "mp4-share-cut", index: i + 1, total: sections.length });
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
    await checkDurationWarn(sharePath, secDur, COMBO_SHARE_FPS, job);
    job.outputs.push({
      kind: "mp4",
      name: `Compilations/Preview/${previewName}`,
      size: fs.statSync(sharePath).size,
      tier: "preview",
    });
  } else {
    const msg = `${shareCapWarning(rungs)} - no preview written; shorten the clips or raise the cap`;
    warnJob(job, msg);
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
 * caller decides what that means (the combined preview warns, its full
 * file is already on disk).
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
    setStage(job, stageFor(rung, i + 1, rungs.length));
    await encode(rung, f);
    const size = fs.statSync(f).size;
    if (size <= maxBytes) {
      log(jobSrc(job), "ok", `rung ${rung.edge}px: ${humanSize(size)} under the cap`);
      return { file: f, rung };
    }
    log(jobSrc(job), "warn", `rung ${rung.edge}px: ${humanSize(size)} over the cap - next rung`);
    fs.rmSync(f, { force: true });
  }
  return null;
}

/**
 * The mp4 tier: ONE file under the MP4_MAX_MB cap. The encode runs the
 * normal recipe first (the cap is rarely hit); when the file lands over
 * the cap it is re-encoded at the bitrate the measured size implies -
 * file size scales with bitrate, and capKbit adds a safety margin for
 * VBR peaks and the audio track - up to three times.
 */
async function encodeMp4(
  video: VideoInfo,
  job: Job,
  outDir: string,
  crop: CropBox | null,
  start: number,
  dur: number,
) {
  const clip = job.clip;
  const kbit0 = resolveOutKbit(video, clip.fps, clip.quality);
  const encoder = await pickEncoder();
  throwIfCancelled(job);
  const outName = clipFileName(job.clipNo, clip.note, "mp4");
  const outPath = path.join(outDir, outName);
  const audio = clip.audio && video.hasAudio;
  const encode = (kbit: number) =>
    runTracked(
      job,
      findBin("ffmpeg"),
      buildMp4Args({
        in: video.path,
        out: outPath,
        start,
        dur,
        fps: clip.fps,
        kbit,
        audio,
        fade: clip.fade ? comboFade(dur) : 0,
        crop,
        encoder,
      }),
      dur,
    );
  setStage(job, { id: "mp4-encode", encoder, kbit: kbit0, fps: clip.fps });
  await encode(kbit0);
  let warn = await checkDurationOrRetry(outPath, dur, clip.fps, job, () => encode(kbit0));
  if (warn) warnJob(job, warn);
  const maxBytes = MP4_MAX_MB * MB;
  let size = fs.statSync(outPath).size;
  let kbit = kbit0;
  for (let attempt = 0; size > maxBytes && attempt < 3; attempt++) {
    const target = capKbit(kbit, size, maxBytes);
    if (target == null) break;
    kbit = target;
    throwIfCancelled(job);
    log(jobSrc(job), "warn", `size ${humanSize(size)} over the ${MP4_MAX_MB}MB cap - re-encoding at ${kbit} kbit`);
    setStage(job, { id: "mp4-shrink", kbit });
    store.updateJob(job);
    await encode(kbit);
    const w = await checkDurationOrRetry(outPath, dur, clip.fps, job, () => encode(kbit));
    if (w) warnJob(job, w);
    size = fs.statSync(outPath).size;
  }
  if (size > maxBytes) {
    throw new Error(`mp4 exceeds the ${MP4_MAX_MB}MB cap even at ${kbit}kbit - shorten the clip`);
  }
  job.outputs.push({ kind: "mp4", name: outName, size });
  store.updateJob(job);
}

/** Warn (not fail) when an output's duration misses the request by more
 * than 1.5 frames at the given fps. */
async function checkDurationWarn(
  file: string,
  dur: number,
  fps: number,
  job: Job,
): Promise<void> {
  const { container } = await streamDurations(file);
  if (Math.abs(container - dur) > DURATION_TOLERANCE_FRAMES / fps) {
    warnJob(job, `duration ${container.toFixed(2)}s vs requested ${dur.toFixed(2)}s`);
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
    log(
      jobSrc(job),
      "warn",
      `duration miss (container ${d.container.toFixed(2)}s, video ${d.video.toFixed(2)}s vs ${dur.toFixed(2)}s) - re-encoding once`,
    );
    setStage(job, { id: "mp4-retry" });
    await rerun();
    d = await streamDurations(file);
    worst = Math.max(Math.abs(d.container - dur), Math.abs(d.video - dur));
  }
  return worst > frame
    ? `duration check: container ${d.container.toFixed(2)}s / video ${d.video.toFixed(2)}s vs requested ${dur.toFixed(2)}s`
    : undefined;
}

/**
 * GIF pipeline on the shared full-res temp cut: one palette (from the
 * cut, never the VOD), then the ONE gif: the frame's longest edge capped
 * at GIF_MAX_EDGE (never upscaled), at the gif-safe anim fps. Lands in
 * gif/ under the video's export dir.
 */
async function encodeGif(
  video: VideoInfo,
  job: Job,
  inter: string,
  tmp: string,
  outDir: string,
  crop: CropBox | null,
) {
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  // GIF delays are whole centiseconds; at rates ffmpeg's rounding would
  // push the wrong way (30fps -> 3cs) the gif plays faster than asked,
  // so the gif snaps to the nearest rate the format can hold.
  const fps = gifSafeFps(clip.anim.fps);
  // The cap applies on the frame's LONGEST edge (a portrait frame scales
  // its height), limited to the frame's own edge so a smaller crop never
  // upscales.
  const w = crop ? crop.w : video.width;
  const h = crop ? crop.h : video.height;
  const { cap, axis } = edgeCap(GIF_MAX_EDGE, w, h);
  const pal = path.join(tmp, "pal.png");

  throwIfCancelled(job);
  setStage(job, { id: "gif-palette" });
  await runTracked(job, findBin("ffmpeg"), buildGifPaletteArgs({ in: inter, out: pal }), dur);

  const gif = path.join(tmp, "gif.gif");
  setStage(job, { id: "gif-encode", edge: cap, fps });
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildGifStage3Args({ in: inter, pal, out: gif, fps, edge: cap, axis }),
    dur,
  );

  const gifDir = path.join(outDir, "gif");
  fs.mkdirSync(gifDir, { recursive: true });
  const name = clipFileName(job.clipNo, clip.note, "gif");
  fs.renameSync(gif, path.join(gifDir, name));
  job.outputs.push({ kind: "gif", name: `gif/${name}`, size: fs.statSync(path.join(gifDir, name)).size });
  store.updateJob(job);
}

/**
 * AVIF pipeline on the shared full-res temp cut: the ONE avif at the
 * cut's full resolution, crf30, no cap. Slower than the GIF path but far
 * better quality per byte. Lands in avif/ under the video's export dir.
 */
async function encodeAvif(video: VideoInfo, job: Job, inter: string, tmp: string, outDir: string) {
  const clip = job.clip;
  const start = frameAt(clip.start, video.fps);
  const dur = clip.end - start;
  const encoder = await avifEncoder();
  if (!encoder) {
    throw new Error("this ffmpeg build has no AV1 encoder (needs libsvtav1 or libaom-av1)");
  }
  throwIfCancelled(job);

  const crf = 30;
  const avif = path.join(tmp, "avif.avif");
  setStage(job, { id: "avif-encode", encoder, crf });
  await runTracked(
    job,
    findBin("ffmpeg"),
    buildAvifArgs({ in: inter, out: avif, crf, encoder }),
    dur,
  );

  const avifDir = path.join(outDir, "avif");
  fs.mkdirSync(avifDir, { recursive: true });
  const name = clipFileName(job.clipNo, clip.note, "avif");
  fs.renameSync(avif, path.join(avifDir, name));
  job.outputs.push({ kind: "avif", name: `avif/${name}`, size: fs.statSync(path.join(avifDir, name)).size });
  store.updateJob(job);
}
