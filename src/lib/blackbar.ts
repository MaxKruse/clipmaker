import { cropFilter, normalizeCrop, type CropBox } from "./crop";

/** One cropdetect detection: the bounding box of the non-black content in
 * a frame, in the frame's pixel space. */
export interface DetectBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The black-border insets of a frame, per edge, in px. */
export interface Insets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The cropdetect configuration: luma <= 24 counts as black (a solid bar),
 * and detections round to even pixels (yuv420p-safe offsets). */
const DETECT_VF = "cropdetect=limit=24:round=2";

/** Compact seconds for ffmpeg options: 12.5, 7.25, 30 (no trailing zeros). */
function fmt(n: number): string {
  return String(Number(n.toFixed(3)));
}

/**
 * Parse every `crop=W:H:X:Y` detection out of cropdetect's stderr: the
 * filter prints one line per decoded frame (at info loglevel), each ending
 * in the detected content box.
 */
export function parseCropDetect(stderr: string): DetectBox[] {
  const out: DetectBox[] = [];
  for (const m of stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)) {
    out.push({ w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) });
  }
  return out;
}

/**
 * The stable per-edge black-border insets: for each edge, the inset the
 * MEDIAN frame reports across all detections. A bar present in the
 * majority of frames survives; transient dark frames (scene fades, dark
 * scenes, an occasional almost-black shot) are the minority and cannot
 * over-crop. Detections are clamped into the frame first, so a garbage
 * line can never produce a negative inset. Null when no edge has a bar.
 */
export function stableInsets(boxes: DetectBox[], frameW: number, frameH: number): Insets | null {
  if (boxes.length === 0) return null;
  const left: number[] = [];
  const top: number[] = [];
  const right: number[] = [];
  const bottom: number[] = [];
  for (const b of boxes) {
    const x = Math.max(0, Math.min(b.x, frameW));
    const y = Math.max(0, Math.min(b.y, frameH));
    const w = Math.max(0, Math.min(b.w, frameW - x));
    const h = Math.max(0, Math.min(b.h, frameH - y));
    left.push(x);
    top.push(y);
    right.push(frameW - (x + w));
    bottom.push(frameH - (y + h));
  }
  // The lower median: the inset the middle frame reports (robust to the
  // transient dark frames on either side).
  const med = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor((s.length - 1) / 2)];
  };
  const insets: Insets = {
    left: med(left),
    top: med(top),
    right: med(right),
    bottom: med(bottom),
  };
  if (!insets.left && !insets.top && !insets.right && !insets.bottom) return null;
  return insets;
}

/**
 * The ffmpeg args of the detection pre-pass: the clip's own crop chain
 * (so a detection is in the export's output space - for a cropped clip the
 * bars are the ones INSIDE the crop) followed by cropdetect, decoded into
 * a null muxer. cropdetect logs at info level, so this run carries
 * `-loglevel info` (the shared PREAMBLE in args.ts hides it); no progress
 * pipe - the caller reads the stderr, not progress events.
 */
export function detectArgs(s: {
  in: string;
  start: number;
  dur: number;
  crop: CropBox | null;
}): string[] {
  const crop = cropFilter(s.crop);
  return [
    "-hide_banner", "-nostdin", "-loglevel", "info",
    "-ss", fmt(s.start), "-i", s.in, "-t", fmt(s.dur),
    "-vf", crop ? `${crop},${DETECT_VF}` : DETECT_VF,
    "-an", "-f", "null", "-",
  ];
}

/**
 * The crop with the clip's solid black borders cropped out, or null when
 * the crop stays as it is: no detections, no stable bar, a TILTED crop (a
 * bar in the straightened output does not map back to a source-space box,
 * so tilted crops are skipped rather than guessed at), or a detection that
 * would leave less than half the frame on either axis (a misdetection
 * guard - real letterbox/pillarbox bars never take more than a quarter per
 * edge). The adjusted box goes through normalizeCrop, so the 16px minimum
 * and even dims hold.
 */
export function autoCrop(
  video: { width: number; height: number },
  crop: CropBox | null,
  boxes: DetectBox[],
): CropBox | null {
  if (crop && crop.angle !== 0) return null;
  const fw = crop ? crop.w : video.width;
  const fh = crop ? crop.h : video.height;
  const insets = stableInsets(boxes, fw, fh);
  if (!insets) return null;
  const w = fw - insets.left - insets.right;
  const h = fh - insets.top - insets.bottom;
  if (w * 2 < fw || h * 2 < fh) return null;
  return normalizeCrop(video.width, video.height, {
    x: (crop?.x ?? 0) + insets.left,
    y: (crop?.y ?? 0) + insets.top,
    w,
    h,
    angle: 0,
  });
}

/**
 * The per-edge insets between the crop an export would have used
 * (`before`: the clip's crop, or null for the whole frame) and the crop
 * it actually uses (`after`, the auto-crop result): the black borders the
 * pass cropped out. Null when nothing changed, when `after` is null, or
 * when either box is tilted (a tilted box has no axis-aligned edges to
 * diff). Purely for the terminal log - the crop math never reads it.
 */
export function cropInsets(
  before: CropBox | null,
  after: CropBox | null,
  frame: { width: number; height: number },
): Insets | null {
  if (!after || after.angle !== 0) return null;
  if (before && before.angle !== 0) return null;
  const bx = before?.x ?? 0;
  const by = before?.y ?? 0;
  const bw = before?.w ?? frame.width;
  const bh = before?.h ?? frame.height;
  const out: Insets = {
    left: after.x - bx,
    top: after.y - by,
    right: bx + bw - (after.x + after.w),
    bottom: by + bh - (after.y + after.h),
  };
  if (!out.left && !out.top && !out.right && !out.bottom) return null;
  return out;
}