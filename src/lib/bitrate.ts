/** Round to 50k units with a 500k floor (skill recipe). */
export function round50k(kbit: number): number {
  return Math.max(500, Math.round(kbit / 50) * 50);
}

/**
 * Target mp4 video bitrate: source bitrate scaled for the fps change,
 * rounded to 50k units, floored at 500k.
 */
export function targetVideoKbit(srcKbit: number, srcFps: number, outFps: number): number {
  return round50k((srcKbit * outFps) / srcFps);
}

/**
 * Resolve the effective source video bitrate:
 * stream bit_rate first, else format bit_rate minus audio bit_rate, else 6000k.
 */
export function resolveSourceKbit(v: {
  videoKbit: number | null;
  formatKbit: number | null;
  audioKbit: number | null;
}): number {
  if (v.videoKbit && v.videoKbit > 0) return v.videoKbit;
  if (v.formatKbit) {
    const k = v.formatKbit - (v.audioKbit ?? 0);
    if (k > 0) return k;
  }
  return 6000;
}

/**
 * The bitrate to re-encode an over-cap MP4 at: the file size scales with
 * the bitrate, so scale by the measured over-cap ratio with a 5% safety
 * margin (VBR peaks, the audio track), floored to 50k units. Null when
 * the 250k floor would be reached - the clip cannot fit the cap at any
 * usable bitrate (the caller fails the job with a clear error).
 */
export function capKbit(kbit: number, sizeBytes: number, maxBytes: number): number | null {
  if (!(sizeBytes > 0) || !(maxBytes > 0)) return null;
  const target = Math.floor((kbit * 0.95 * maxBytes) / sizeBytes / 50) * 50;
  return target >= 250 ? target : null;
}

/**
 * The kbit an MP4 encode targets: the user's manual kbit when set,
 * else the source bitrate scaled for the fps change.
 */
export function resolveOutKbit(
  v: { videoKbit: number | null; formatKbit: number | null; audioKbit: number | null; fps: number },
  outFps: number,
  quality: { mode: "source" | "manual"; kbit: number },
): number {
  if (quality.mode === "manual" && quality.kbit > 0) return Math.round(quality.kbit);
  return targetVideoKbit(resolveSourceKbit(v), v.fps, outFps);
}
