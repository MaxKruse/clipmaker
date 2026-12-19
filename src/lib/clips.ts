import { normalizeCrop } from "./crop";
import { ANIM_FPS_OPTIONS, FORMAT_OPTIONS, MIN_CLIP_SECONDS, MP4_FPS_OPTIONS, defaultClipDefaults, newId, type ClipDefaults, type ClipSpec, type Format } from "./types";

/** Normalize an untrusted format list into Format[]: the legacy gif and
 * avif entries migrate to "animated" (the two file kinds are one option
 * now), unknown entries drop, duplicates collapse, first-seen order is
 * kept. */
function toFormatList(raw: unknown): Format[] {
  const out: Format[] = [];
  for (const f of Array.isArray(raw) ? raw : []) {
    const mapped: Format = f === "gif" || f === "avif" ? "animated" : (f as Format);
    if (!FORMAT_OPTIONS.includes(mapped) || out.includes(mapped)) continue;
    out.push(mapped);
  }
  return out;
}

/** Sanitize an untrusted clip (JSON from the client) into a ClipSpec.
 * Throws with a human-readable message when the clip is unusable. */
export function toClip(raw: unknown, v: { duration: number; width: number; height: number }): ClipSpec {
  const r = raw as Record<string, any>;
  let start = Number(r?.start);
  let end = Number(r?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("clip needs numeric start and end");
  if (start < 0) throw new Error("clip start must be >= 0");
  // A start past the end of the video cuts from past EOF: clamp it, so a
  // hostile payload degrades to a tail clip (or a too-short error) instead
  // of two wasted encodes of a garbage file.
  start = Math.min(start, v.duration);
  // Allow a small overshoot: the element duration can differ from the probe's.
  end = Math.min(end, v.duration + 0.5);
  if (end - start < MIN_CLIP_SECONDS)
    throw new Error(`clip must be at least ${MIN_CLIP_SECONDS}s long`);
  const formats = toFormatList(r.formats);
  if (formats.length === 0) throw new Error("pick at least one format");
  const fps = MP4_FPS_OPTIONS.includes(Number(r.fps)) ? Number(r.fps) : 60;
  const quality = {
    mode: r?.quality?.mode === "manual" ? ("manual" as const) : ("source" as const),
    kbit: Math.max(250, Math.round(Number(r?.quality?.kbit) || 0)),
  };
  // r.gif is the pre-anim key for the same options (old project files).
  // The legacy maxMB/maxEdge knobs are gone: the gif tier is capped by
  // GIF_MAX_EDGE and the mp4 tier by MP4_MAX_MB, both fixed.
  const animRaw = r?.anim ?? r?.gif;
  const anim = {
    fps: ANIM_FPS_OPTIONS.includes(Number(animRaw?.fps)) ? Number(animRaw.fps) : 30,
  };
  const crop = r?.crop && typeof r.crop === "object" ? normalizeCrop(v.width, v.height, r.crop) : null;
  return {
    id: typeof r?.id === "string" ? r.id : newId(),
    note: typeof r?.note === "string" ? r.note : "",
    start,
    end,
    crop,
    formats,
    audio: Boolean(r?.audio),
    fade: r?.fade === true,
    fps,
    quality,
    anim,
  };
}

/** Sanitize untrusted new-clip defaults (JSON from the client) into
 * ClipDefaults: invalid fields fall back to the shipped defaults, so a
 * hand-edited defaults.json self-heals on save. */
export function toDefaults(raw: unknown): ClipDefaults {
  const r = (raw ?? {}) as Record<string, any>;
  const d = defaultClipDefaults();
  const formats = toFormatList(r.formats);
  const mode: "source" | "manual" = r?.quality?.mode === "manual" ? "manual" : "source";
  const kbit = Math.round(Number(r?.quality?.kbit) || 0);
  return {
    formats: formats.length > 0 ? formats : [...d.formats],
    audio: typeof r.audio === "boolean" ? r.audio : d.audio,
    fps: MP4_FPS_OPTIONS.includes(Number(r.fps)) ? Number(r.fps) : d.fps,
    // Source mode ignores kbit (it stays 0); manual mode needs the 250 floor.
    quality: { mode, kbit: mode === "manual" ? Math.max(250, kbit) : kbit },
    anim: {
      fps: ANIM_FPS_OPTIONS.includes(Number(r?.anim?.fps)) ? Number(r.anim.fps) : d.anim.fps,
    },
  };
}

/**
 * Where to land the playhead when a video becomes active: the first clip's
 * start (the top of the queue), so a VOD with clips does not open on the
 * boring 0:00 frame. 0:00 when the video has no clips yet. Clamped to the
 * video duration.
 */
export function initialPlayhead(clips: Pick<ClipSpec, "start">[], duration: number): number {
  if (clips.length === 0) return 0;
  return Math.min(Math.max(0, clips[0].start), duration);
}
