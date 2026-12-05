import { cropFilter, type CropBox } from "./crop";

/** Compact seconds for ffmpeg options: 12.5, 7.25, 30 (no trailing zeros). */
function fmt(n: number): string {
  return String(Number(n.toFixed(3)));
}

export type Mp4Encoder = "h264_nvenc" | "libx264";

/**
 * The common preamble every encode builder starts with. `-progress pipe:1`
 * is parsed by runProgress ONLY (`run` ignores progress output); every
 * builder in this module feeds runProgress, so all of them carry the flag.
 */
const PREAMBLE = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-progress", "pipe:1"];

/** The AAC encode block at a given bitrate (48kHz throughout). */
function aacArgs(kbit: string): string[] {
  return ["-c:a", "aac", "-b:a", kbit, "-ar", "48000"];
}

/**
 * The fast intermediate encode for segment/section cuts: frame-accurate
 * pieces the concat demuxer can stitch without drift.
 */
const INTERMEDIATE_ENCODE = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "14", "-pix_fmt", "yuv420p"];

/** Mux an mp4 for progressive download. */
const FASTSTART = ["-movflags", "+faststart"];

export interface Mp4Args {
  in: string;
  out: string;
  start: number;
  dur: number;
  fps: number;
  kbit: number;
  audio: boolean;
  /** Per-edge fade seconds (0 = off), pre-clamped by comboFade. */
  fade: number;
  crop: CropBox | null;
  encoder: Mp4Encoder;
}

/**
 * The per-edge ease-in/out fade filter pairs for a `dur`-second cut
 * (0 = none): the out fade starts at dur - fade, floored so a pre-clamped
 * short clip never yields a negative start.
 */
function fadeFilters(dur: number, fade: number): { v: string[]; a: string[] } {
  if (fade <= 0) return { v: [], a: [] };
  const st = fmt(Math.max(0, dur - fade));
  const d = fmt(fade);
  return {
    v: [`fade=t=in:st=0:d=${d}`, `fade=t=out:st=${st}:d=${d}`],
    a: [`afade=t=in:st=0:d=${d}`, `afade=t=out:st=${st}:d=${d}`],
  };
}

/**
 * The mp4 video-encode options block, shared by the single-clip MP4
 * stage and the combined-export concat (same encoder, same bitrate
 * control, so the recipe stays one source of truth).
 */
function mp4VideoEncoderArgs(encoder: Mp4Encoder, kbit: number): string[] {
  if (encoder === "h264_nvenc") {
    return [
      "-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr",
      "-multipass", "fullres",
      "-b:v", `${kbit}k`,
      "-maxrate", `${Math.round(kbit * 1.5)}k`,
      "-bufsize", `${kbit * 2}k`,
      "-rc-lookahead", "32", "-spatial-aq", "1", "-profile:v", "high",
    ];
  }
  return [
    "-c:v", "libx264", "-preset", "slow",
    "-b:v", `${kbit}k`,
    "-maxrate", `${Math.round(kbit * 1.5)}k`,
    "-bufsize", `${kbit * 2}k`,
    "-profile:v", "high",
  ];
}

/**
 * Quality-based rung encode, shared by the sharable mp4 and the combined
 * preview tier (one home, so the two cannot drift): x264 crf, or nvenc
 * constqp - this nvenc build has no crf rc value, and the -cq there is
 * the constant QP, the same quality knob as x264's crf.
 */
function crfEncodeArgs(encoder: Mp4Encoder, crf: number): string[] {
  if (encoder === "h264_nvenc") {
    return [
      "-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "constqp",
      "-cq", String(crf), "-profile:v", "high",
    ];
  }
  return ["-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-profile:v", "high"];
}

/**
 * Scale a ladder rung's edge on the frame's long axis (`axis`). Callers
 * cap the edge first (sharableCap), so a rung never upscales.
 */
function rungScaleArgs(axis: "w" | "h", edge: number): string {
  return axis === "h" ? `scale=-2:${edge}:flags=lanczos` : `scale=${edge}:-2:flags=lanczos`;
}

/**
 * Frame-accurate mp4 cut: everything re-encoded, audio padded with apad,
 * output -t does the final cut. Never stream-copied (the "empty tail" bug).
 */
export function buildMp4Args(s: Mp4Args): string[] {
  const fades = fadeFilters(s.dur, s.fade);
  const vf = [cropFilter(s.crop), `fps=${s.fps}`, ...fades.v, "setpts=PTS-STARTPTS"]
    .filter(Boolean)
    .join(",");
  const a = [
    ...PREAMBLE,
    "-ss", fmt(s.start), "-i", s.in,
    "-vf", vf,
  ];
  a.push(...mp4VideoEncoderArgs(s.encoder, s.kbit));
  if (s.audio) {
    a.push(
      "-af",
      `asetpts=PTS-STARTPTS,apad${fades.a.length ? "," + fades.a.join(",") : ""}`,
      ...aacArgs("192k"),
    );
  } else {
    a.push("-an");
  }
  a.push("-t", fmt(s.dur), ...FASTSTART, s.out);
  return a;
}

/**
 * Animated stage 1: temp FULL-RES mp4 cut straight from the source,
 * re-timed to the anim fps, with the clip's audio (the sharable mp4
 * copies it; a silent source just has no audio stream). The clip's fade
 * is baked in here so EVERY tier derived from the cut (gif, avif,
 * sharable mp4 - video, plus the sharable's audio) carries it. Both
 * tiers are derived from it: the full-quality output directly, the
 * sharable one downscaled per rung.
 *
 * `setpts=PTS-STARTPTS` re-bases the fps grid to 0 (the pattern every
 * builder that re-times from a seeked source uses): a `-ss` fast seek can
 * leave the first decoded frame off the grid (e.g. at 1/30s), and the
 * AVIF muxer anchors BOTH the sequence and its loop edit list to the
 * first frame's pts - an offset start makes it write one frame too many
 * and a too-long elst, which glitches looping in edit-list-respecting
 * viewers.
 */
export function buildGifStage1Args(s: {
  in: string;
  out: string;
  start: number;
  dur: number;
  fps: number;
  crop: CropBox | null;
  /** Per-edge fade seconds (0 = off), pre-clamped by comboFade. */
  fade: number;
}): string[] {
  const fades = fadeFilters(s.dur, s.fade);
  const vf = [cropFilter(s.crop), `fps=${s.fps}`, ...fades.v, "setpts=PTS-STARTPTS"]
    .filter(Boolean)
    .join(",");
  const a = [
    ...PREAMBLE,
    "-ss", fmt(s.start), "-i", s.in, "-t", fmt(s.dur),
    "-vf", vf,
    ...INTERMEDIATE_ENCODE,
  ];
  if (fades.a.length) a.push("-af", fades.a.join(","));
  a.push(...aacArgs("192k"), s.out);
  return a;
}

/** GIF stage 2: per-clip palette from the temp mp4 (never the VOD). */
export function buildGifPaletteArgs(s: { in: string; out: string }): string[] {
  return [
    ...PREAMBLE,
    "-i", s.in,
    "-vf", "scale=256:-2:flags=lanczos,palettegen=stats_mode=full",
    s.out,
  ];
}

/**
 * GIF stage 3: final pass from temp mp4 + palette for the full tier:
 * the frame width is the scale target (a no-op scale at the full size).
 */
export function buildGifStage3Args(s: {
  in: string;
  pal: string;
  out: string;
  fps: number;
  edge: number;
}): string[] {
  return [
    ...PREAMBLE,
    "-i", s.in, "-i", s.pal,
    "-lavfi",
    `fps=${s.fps},scale=${s.edge}:-2:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=5`,
    s.out,
  ];
}

/**
 * The frame rate a GIF can actually hold. GIF delays are whole
 * centiseconds and ffmpeg writes round(100/fps) of them: when
 * 100/fps has a fraction below .5 that rounds the delay DOWN, so the
 * gif plays FASTER than requested (30fps -> 3cs -> 33.3fps, 11% fast,
 * 0.9s instead of 1.0s). Step the delay up to the next whole
 * centisecond in that case - the gif then plays at 100/ceil(100/fps),
 * never faster than asked (30 -> 25fps). Rates ffmpeg already rounds
 * UP (15 -> 7cs) or that divide evenly (20, 25) are safe and pass
 * through unchanged. The intermediate and AVIF tiers keep the exact
 * anim.fps (the sharable ladder steps fps down on lower rungs); only
 * the GIF tier snaps.
 */
export function gifSafeFps(fps: number): number {
  const cs = 100 / fps;
  const whole = Math.round(cs);
  if (Math.abs(cs - whole) < 1e-6) return fps; // divides evenly - exact
  const frac = cs - Math.floor(cs);
  if (frac >= 0.5) return fps; // ffmpeg rounds the delay UP - safe
  return 100 / Math.ceil(cs); // would round DOWN - step up a centisecond
}

export type AvifEncoder = "libsvtav1" | "libaom-av1";

/**
 * AVIF: animated AV1 into the avif (ISOBMFF) muxer, from the full-res
 * temp intermediate - full tier only (no scaling: the intermediate is
 * already cropped and at the anim fps). The crf is the quality control.
 */
export function buildAvifArgs(s: {
  in: string;
  out: string;
  crf: number;
  encoder: AvifEncoder;
}): string[] {
  return [
    ...PREAMBLE,
    "-i", s.in,
    "-c:v", s.encoder, "-crf", String(s.crf), "-pix_fmt", "yuv420p",
    "-an", s.out,
  ];
}

/**
 * Sharable-tier rung: the full-res intermediate (already cropped and at
 * the anim fps) scaled to the rung edge (the frame's longest edge per
 * `axis`) at the rung fps, quality-based encode (the same quality block
 * as the combined preview tier, so a smaller rung is a smaller file),
 * muxed as mp4 with the moov atom up front. When `audio`, the clip's
 * audio is copied straight from the intermediate (already aac 192k/48k);
 * otherwise the output is silent.
 */
export function buildShareMp4Args(s: {
  in: string;
  out: string;
  fps: number;
  edge: number;
  axis: "w" | "h";
  encoder: Mp4Encoder;
  crf: number;
  audio: boolean;
}): string[] {
  const a = [
    ...PREAMBLE,
    "-i", s.in,
    "-vf", `${rungScaleArgs(s.axis, s.edge)},fps=${s.fps},setpts=PTS-STARTPTS`,
    ...crfEncodeArgs(s.encoder, s.crf),
  ];
  if (s.audio) a.push("-c:a", "copy");
  else a.push("-an");
  a.push(...FASTSTART, s.out);
  return a;
}

/**
 * Combined-export part: one clip cut from the source, normalized to the
 * group's target size (scale-to-fit + center pad, so different crops in
 * one group never mix resolutions), re-timed to the group fps, with the
 * part's intro/outro fades on both edges (fade length pre-clamped by
 * comboFade; fade 0 emits no fade filters - the shared fadeFilters
 * guard). Video is always the fast intermediate encode; audio is the
 * source aac, a silent aac track (parts with audio off in a group that
 * has audio), or nothing.
 */
export function buildComboCutArgs(s: {
  in: string;
  out: string;
  start: number;
  dur: number;
  fps: number;
  crop: CropBox | null;
  targetW: number;
  targetH: number;
  fade: number;
  audio: "source" | "silent" | "none";
}): string[] {
  const fades = fadeFilters(s.dur, s.fade);
  const vf = [
    cropFilter(s.crop),
    `scale=${s.targetW}:${s.targetH}:force_original_aspect_ratio=decrease,pad=${s.targetW}:${s.targetH}:(ow-iw)/2:(oh-ih)/2`,
    `fps=${s.fps}`,
    ...fades.v,
    "setpts=PTS-STARTPTS",
  ]
    .filter(Boolean)
    .join(",");
  const a = [...PREAMBLE, "-ss", fmt(s.start), "-i", s.in];
  if (s.audio === "silent") {
    a.push("-f", "lavfi", "-t", fmt(s.dur), "-i", "anullsrc=r=48000:cl=stereo");
  }
  a.push("-vf", vf);
  a.push(...INTERMEDIATE_ENCODE);
  if (s.audio === "source") {
    if (fades.a.length) a.push("-af", fades.a.join(","));
    a.push(...aacArgs("192k"));
  } else if (s.audio === "silent") {
    a.push(...aacArgs("192k"));
  } else {
    a.push("-an");
  }
  a.push("-t", fmt(s.dur), s.out);
  return a;
}

/**
 * Preview combined tier: one part's middle section cut from its
 * pre-cut segment (already at the group's target size, so no crop or
 * scale here), re-timed to the fixed preview fps with its own
 * intro/outro fades on both edges (fade length pre-clamped by
 * comboFade; fade 0 emits no fade filters). Same fast intermediate
 * encode as the full-tier cuts so the section concat stays
 * frame-accurate; the audio mirrors the part's (source aac, a silent
 * aac track for parts muted in a group that has audio, or none).
 */
export function buildComboShareSectionArgs(s: {
  in: string;
  out: string;
  ss: number;
  dur: number;
  fps: number;
  fade: number;
  audio: "source" | "silent" | "none";
}): string[] {
  const fades = fadeFilters(s.dur, s.fade);
  const vf = [`fps=${s.fps}`, ...fades.v, "setpts=PTS-STARTPTS"].join(",");
  const a = [...PREAMBLE, "-ss", fmt(s.ss), "-i", s.in];
  if (s.audio === "silent") {
    a.push("-f", "lavfi", "-t", fmt(s.dur), "-i", "anullsrc=r=48000:cl=stereo");
  }
  a.push("-vf", vf);
  a.push(...INTERMEDIATE_ENCODE);
  if (s.audio === "source") {
    if (fades.a.length) a.push("-af", fades.a.join(","));
    a.push(...aacArgs("192k"));
  } else if (s.audio === "silent") {
    a.push(...aacArgs("192k"));
  } else {
    a.push("-an");
  }
  a.push("-t", fmt(s.dur), s.out);
  return a;
}

/**
 * Preview combined tier: the parts' middle sections concat-demuxed into
 * one stream and re-encoded at a fixed 30fps, the longest edge scaled to
 * one ladder rung (never upscaled by the caller), CRF so a smaller rung
 * is a smaller file, and a lighter 96k aac track (192k alone would blow
 * the cap on long files). The sections already share one size, one fps
 * and one uniform audio track, so the concat demuxer yields one
 * continuous stream; the audio is re-encoded (never copied) so the cap
 * covers the whole file.
 */
export function buildComboShareArgs(s: {
  list: string;
  out: string;
  fps: number;
  edge: number;
  axis: "w" | "h";
  encoder: Mp4Encoder;
  crf: number;
  audio: boolean;
}): string[] {
  const a = [
    ...PREAMBLE,
    "-f", "concat", "-safe", "0", "-i", s.list,
    "-vf", `${rungScaleArgs(s.axis, s.edge)},fps=${s.fps},setpts=PTS-STARTPTS`,
    ...crfEncodeArgs(s.encoder, s.crf),
  ];
  if (s.audio) a.push(...aacArgs("96k"));
  else a.push("-an");
  a.push(...FASTSTART, s.out);
  return a;
}

/**
 * Concatenate pre-cut combined-export parts (concat demuxer list) into
 * the final mp4, re-encoded with the mp4 recipe (same encoder + bitrate
 * control as a single-clip export). Re-encoding (never stream-copy)
 * keeps the output uniform and gives the fade-filtered parts one clean
 * container.
 */
export function buildConcatArgs(s: {
  list: string;
  out: string;
  audio: boolean;
  encoder: Mp4Encoder;
  kbit: number;
}): string[] {
  const a = [
    ...PREAMBLE,
    "-f", "concat", "-safe", "0", "-i", s.list,
    ...mp4VideoEncoderArgs(s.encoder, Math.round(s.kbit)),
  ];
  if (s.audio) a.push(...aacArgs("192k"));
  else a.push("-an");
  a.push(...FASTSTART, s.out);
  return a;
}
