import type { CropBox } from "./crop";
import type { JobStage } from "./stages";

/** A clip's export option: "mp4" (one size-capped H.264 file) or
 * "animated" (ONE gif + ONE animated avif, always together). The gif and
 * avif file kinds below are what the animated option produces. */
export type Format = "mp4" | "animated";

/** Selectable values, shared by the clip validator and the options panel. */
export const FORMAT_OPTIONS: Format[] = ["mp4", "animated"];

/** Toggle a format in a format list, keeping at least one format.
 * Returns null when the list cannot change (removing the last format). */
export function toggleFormatIn(formats: Format[], f: Format): Format[] | null {
  if (formats.includes(f)) {
    const rest = formats.filter((x) => x !== f);
    return rest.length ? rest : null;
  }
  return [...formats, f];
}

/** A finished output's file kind: the animated option produces gif AND
 * avif files, the mp4 option an mp4. */
export type OutputKind = "mp4" | "gif" | "avif";

/** Size cap of a clip's mp4, in MB: the encode walks its bitrate down
 * until the file lands under it (the runner's mp4 tier). */
export const MP4_MAX_MB = 512;

/** Longest-edge cap of a clip's gif, in px: the gif tier never exceeds
 * it and never upscales a smaller frame (the runner's gif tier). */
export const GIF_MAX_EDGE = 1000;

export const MP4_FPS_OPTIONS = [25, 30, 60];
export const ANIM_FPS_OPTIONS = [15, 20, 25, 30, 60];

export interface VideoInfo {
  id: string;
  name: string;
  path: string;
  uploaded: boolean;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoKbit: number | null;
  audioKbit: number | null;
  formatKbit: number | null;
  sizeBytes: number;
}

/** Animated export options: the frame rate of the shared intermediate cut
 * that feeds the gif and the avif (both tiers run at it). */
export interface AnimOpts {
  fps: number;
}

export interface QualityOpts {
  mode: "source" | "manual";
  kbit: number;
}

/** Export options for NEW and imported clips: the ClipSpec fields a
 * user can preset. Existing clips always keep their own settings. */
/** Minimum clip length in seconds: toClip rejects shorter clips and the
 * UI (in/out inputs, timeline, import) cannot draw a shorter range. */
export const MIN_CLIP_SECONDS = 0.2;

export interface ClipDefaults {
  formats: Format[];
  audio: boolean;
  fps: number;
  quality: QualityOpts;
  anim: AnimOpts;
}

export function defaultClipDefaults(): ClipDefaults {
  return {
    formats: ["mp4", "animated"],
    audio: true,
    fps: 60,
    quality: { mode: "source", kbit: 0 },
    anim: { fps: 30 },
  };
}

/** A compact, human-readable summary of the new-clip defaults: the
 * settings modal shows it as a live line so what a new clip picks up
 * reads at a glance. Format list first, then the settings that apply
 * to the selected formats (no MP4 part without mp4, no GIF/AVIF part
 * without animated). */
export function defaultsSummary(d: ClipDefaults): string {
  const parts = [
    d.formats.map((f) => f.toUpperCase()).join("+"),
    d.audio ? "audio" : "no audio",
  ];
  if (d.formats.includes("mp4")) {
    parts.push(`MP4 ${d.fps} fps (${d.quality.mode === "source" ? "source" : `${d.quality.kbit} kbit`})`);
  }
  if (d.formats.includes("animated")) {
    parts.push(`GIF/AVIF ${d.anim.fps} fps`);
  }
  return parts.join(" · ");
}

/** One clip: a range of a video plus its export options. */
export interface ClipSpec {
  id: string;
  note: string;
  start: number;
  end: number;
  crop: CropBox | null;
  formats: Format[];
  audio: boolean;
  /**
   * 0.5s ease-in/out fade on both edges of every tier of this clip
   * (video, plus the mp4's audio) - off by default. On clips shorter
   * than 1s each edge is clamped to half the clip (comboFade), so the
   * in and out fades never overlap past the midpoint.
   */
  fade: boolean;
  fps: number;
  quality: QualityOpts;
  anim: AnimOpts;
}

export interface JobOutput {
  kind: OutputKind;
  /**
   * Path relative to out/<videoId>/; animated files sit in gif/ and
   * avif/, compilation files in Compilations/, their previews in
   * Compilations/Preview/. Legacy rows may carry sharable/... names.
   */
  name: string;
  size: number;
  /**
   * Tier label. Combined jobs keep it (their TWO mp4 outputs - the
   * compilation "full" and the middle-sections "preview" - are told
   * apart by it on download); legacy rows carry it too ("sharable" =
   * the old size-capped clip mp4). Single-clip jobs carry none: every
   * format is exactly one file.
   */
  tier?: "full" | "sharable" | "preview";
}

export type JobStatus = "queued" | "running" | "done" | "error";

/** The error message a user-cancelled job settles with. One home for the
 * string: the runner writes it (cancel + settle paths), the export modal
 * reads it (retry gating) - a rewording in one place can no longer
 * silently change behavior in the other. */
export const CANCELLED_ERROR = "cancelled by user";

export interface Job {
  id: string;
  videoId: string;
  clip: ClipSpec;
  /** 1-based clip number used for output naming. */
  clipNo: number;
  /**
   * Present when this job concatenates a group of same-name clips
   * (the "combine" export): the parts in file order. The job produces
   * ONE mp4 compilation file in Compilations/ (mp4 only - no gif/avif)
   * plus a short preview in Compilations/Preview/ when the cap fits.
   * `clip`/`clipNo` are the group's first member (naming + display); the
   * runner uses `clips` for the whole job. Absent on ordinary single-clip
   * jobs.
   */
  clips?: ClipSpec[];
  status: JobStatus;
  stage: JobStage | null;
  pct: number;
  outputs: JobOutput[];
  warning?: string;
  error?: string;
  createdAt: number;
}

export function newId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** A brand-new clip: zeroed range, export options from `d`
 * (the shipped defaults when omitted). */
export function defaultClip(note = "", d: ClipDefaults = defaultClipDefaults()): ClipSpec {
  return {
    id: newId(),
    note,
    start: 0,
    end: 5,
    crop: null,
    formats: [...d.formats],
    audio: d.audio,
    fade: false,
    fps: d.fps,
    quality: { ...d.quality },
    anim: { ...d.anim },
  };
}
