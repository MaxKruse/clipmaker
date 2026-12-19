import { describe, expect, test } from "bun:test";
import { autoCrop, cropInsets, detectArgs, parseCropDetect, stableInsets } from "../src/lib/blackbar";
import type { CropBox } from "../src/lib/crop";

const V = { width: 1920, height: 1080 };

/** n identical cropdetect detections (the shape the filter prints per frame). */
const reps = (n: number, box: { x: number; y: number; w: number; h: number }) =>
  Array.from({ length: n }, () => box);

describe("parseCropDetect", () => {
  test("parses the crop= field out of real cropdetect stderr lines", () => {
    const stderr = [
      "[Parsed_cropdetect_0 @ 000001e6698e0740] x1:0 x2:1919 y1:6 y2:1073 w:1920 h:1068 x:0 y:6 pts:79248 t:4.953000 limit:24.000000 crop=1920:1068:0:6",
      "[Parsed_cropdetect_0 @ 000001e6698e0740] x1:0 x2:1919 y1:6 y2:1073 w:1920 h:1068 x:0 y:6 pts:79520 t:4.970000 limit:24.000000 crop=1920:1068:0:6",
    ].join("\n");
    expect(parseCropDetect(stderr)).toEqual([
      { x: 0, y: 6, w: 1920, h: 1068 },
      { x: 0, y: 6, w: 1920, h: 1068 },
    ]);
  });

  test("the x1:/y1:/w:/h: fields never match (only crop= does)", () => {
    expect(parseCropDetect("x1:0 x2:1919 y1:6 y2:1073 w:1920 h:1068 limit:24.000000")).toEqual([]);
  });

  test("no detections -> empty", () => {
    expect(parseCropDetect("frame= 300 fps=0.0 q=-0.0 Lsize=N/A")).toEqual([]);
  });
});

describe("stableInsets", () => {
  test("a bar present in every frame: the median frame's insets", () => {
    // sleepylulu's 6px top+bottom band
    const boxes = reps(10, { x: 0, y: 6, w: 1920, h: 1068 });
    expect(stableInsets(boxes, 1920, 1080)).toEqual({ left: 0, top: 6, right: 0, bottom: 6 });
  });

  test("transient dark frames do not over-crop (the median ignores them)", () => {
    const boxes = [
      ...reps(9, { x: 0, y: 6, w: 1920, h: 1068 }),
      { x: 400, y: 300, w: 800, h: 400 }, // one frame that is almost fully dark
    ];
    expect(stableInsets(boxes, 1920, 1080)).toEqual({ left: 0, top: 6, right: 0, bottom: 6 });
  });

  test("no bar anywhere -> null", () => {
    expect(stableInsets(reps(5, { x: 0, y: 0, w: 1920, h: 1080 }), 1920, 1080)).toBeNull();
  });

  test("no detections -> null", () => {
    expect(stableInsets([], 1920, 1080)).toBeNull();
  });

  test("a bar in a minority of frames is not stable -> null", () => {
    // 4 of 10 frames have the bar: the median frame (index 4) does not
    const boxes = [...reps(6, { x: 0, y: 0, w: 1920, h: 1080 }), ...reps(4, { x: 0, y: 6, w: 1920, h: 1068 })];
    expect(stableInsets(boxes, 1920, 1080)).toBeNull();
  });

  test("a bar in the majority of frames is stable", () => {
    const boxes = [...reps(4, { x: 0, y: 0, w: 1920, h: 1080 }), ...reps(6, { x: 0, y: 6, w: 1920, h: 1068 })];
    expect(stableInsets(boxes, 1920, 1080)).toEqual({ left: 0, top: 6, right: 0, bottom: 6 });
    // (same samples, one more bar frame: still the median)
    expect(
      stableInsets([...reps(3, { x: 0, y: 0, w: 1920, h: 1080 }), ...reps(7, { x: 0, y: 6, w: 1920, h: 1068 })], 1920, 1080),
    ).toEqual({ left: 0, top: 6, right: 0, bottom: 6 });
  });

  test("one-sided bars", () => {
    expect(stableInsets(reps(5, { x: 100, y: 0, w: 1820, h: 1080 }), 1920, 1080)).toEqual({
      left: 100,
      top: 0,
      right: 0,
      bottom: 0,
    });
    expect(stableInsets(reps(5, { x: 0, y: 0, w: 1920, h: 1000 }), 1920, 1080)).toEqual({
      left: 0,
      top: 0,
      right: 0,
      bottom: 80,
    });
  });

  test("out-of-frame garbage is clamped into the frame, never negative", () => {
    // an oversized box clamps to the full frame -> no insets at all
    expect(stableInsets(reps(3, { x: 0, y: 0, w: 5000, h: 5000 }), 1920, 1080)).toBeNull();
    expect(stableInsets(reps(3, { x: -10, y: -10, w: 2000, h: 2000 }), 1920, 1080)).toBeNull();
    // a negative origin clamps to 0: no negative left/top inset
    const insets = stableInsets(reps(3, { x: -10, y: -10, w: 1000, h: 1000 }), 1920, 1080);
    expect(insets!.left).toBe(0);
    expect(insets!.top).toBe(0);
  });
});

describe("autoCrop", () => {
  test("no crop + a persistent band -> the band becomes the crop", () => {
    const boxes = reps(10, { x: 0, y: 6, w: 1920, h: 1068 });
    expect(autoCrop(V, null, boxes)).toEqual({ x: 0, y: 6, w: 1920, h: 1068, angle: 0 });
  });

  test("no crop + no band -> null (the frame stays uncropped)", () => {
    expect(autoCrop(V, null, reps(5, { x: 0, y: 0, w: 1920, h: 1080 }))).toBeNull();
    expect(autoCrop(V, null, [])).toBeNull();
  });

  test("an axis-aligned crop shrinks in source space (the detection is in crop space)", () => {
    const crop: CropBox = { x: 100, y: 50, w: 800, h: 600, angle: 0 };
    const boxes = reps(10, { x: 0, y: 6, w: 800, h: 594 });
    expect(autoCrop(V, crop, boxes)).toEqual({ x: 100, y: 56, w: 800, h: 594, angle: 0 });
  });

  test("a tilted crop is left alone (bands do not map to a source-space box)", () => {
    const crop: CropBox = { x: 100, y: 50, w: 800, h: 600, angle: 5 };
    const boxes = reps(10, { x: 0, y: 6, w: 800, h: 594 });
    expect(autoCrop(V, crop, boxes)).toBeNull();
  });

  test("a detection that would leave less than half the frame is a misdetection, not a bar", () => {
    const boxes = reps(10, { x: 960, y: 540, w: 10, h: 10 });
    expect(autoCrop(V, null, boxes)).toBeNull();
  });

  test("the adjusted crop still honors the 16px minimum", () => {
    const crop: CropBox = { x: 0, y: 0, w: 20, h: 20, angle: 0 };
    const boxes = reps(5, { x: 4, y: 4, w: 12, h: 12 });
    const out = autoCrop(V, crop, boxes);
    expect(out).not.toBeNull();
    expect(out!.w).toBeGreaterThanOrEqual(16);
    expect(out!.h).toBeGreaterThanOrEqual(16);
  });
});

describe("detectArgs", () => {
  test("the crop chain + cropdetect, decoded to null at info loglevel", () => {
    expect(
      detectArgs({ in: "vod.mp4", start: 12.5, dur: 7.25, crop: { x: 0, y: 0, w: 1280, h: 720, angle: 0 } }),
    ).toEqual([
      "-hide_banner", "-nostdin", "-loglevel", "info",
      "-ss", "12.5", "-i", "vod.mp4", "-t", "7.25",
      "-vf", "crop=1280:720:0:0,cropdetect=limit=24:round=2",
      "-an", "-f", "null", "-",
    ]);
  });

  test("no crop -> cropdetect alone", () => {
    const args = detectArgs({ in: "a.mp4", start: 0, dur: 5, crop: null });
    expect(args[args.indexOf("-vf") + 1]).toBe("cropdetect=limit=24:round=2");
  });

  test("a tilted crop keeps its straighten chain before cropdetect", () => {
    const args = detectArgs({ in: "a.mp4", start: 0, dur: 5, crop: { x: 460, y: 180, w: 1000, h: 540, angle: 5 } });
    const vf = args[args.indexOf("-vf") + 1];
    expect(vf.startsWith("crop=1044:626:438:136,rotate=")).toBe(true);
    expect(vf.endsWith(",crop=1000:540:22:42,cropdetect=limit=24:round=2")).toBe(true);
  });
});

describe("cropInsets", () => {
  const box = (x: number, y: number, w: number, h: number, angle = 0): CropBox => ({ x, y, w, h, angle });

  test("reports the bars between the frame and a fresh crop", () => {
    expect(cropInsets(null, box(0, 96, 1920, 888), V)).toEqual({ left: 0, top: 96, right: 0, bottom: 96 });
  });

  test("reports the bars inside an existing crop", () => {
    expect(cropInsets(box(10, 20, 1000, 500), box(10, 44, 1000, 452), V)).toEqual({
      left: 0,
      top: 24,
      right: 0,
      bottom: 24,
    });
  });

  test("null when nothing changed, when the result is null, or when a box is tilted", () => {
    const b = box(0, 0, 100, 100);
    expect(cropInsets(b, box(0, 0, 100, 100), { width: 200, height: 200 })).toBeNull();
    expect(cropInsets(null, null, V)).toBeNull();
    expect(cropInsets(b, box(0, 0, 100, 100, 12), { width: 200, height: 200 })).toBeNull();
    expect(cropInsets(box(0, 0, 100, 100, 12), b, { width: 200, height: 200 })).toBeNull();
  });
});