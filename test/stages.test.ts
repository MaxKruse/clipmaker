import { expect, test } from "bun:test";
import { stageText, type JobStage } from "../src/lib/stages";

// The stage text is user-facing (export modal) - these strings are the
// contract. The structured JobStage exists so the runner can build it
// exhaustively; stageText renders it back for the export modal.

test("renders the pipeline stages", () => {
  const cases: [JobStage, string][] = [
    [{ id: "starting" }, "starting"],
    [{ id: "autocrop" }, "auto-crop: black bars"],
    [{ id: "combo-cut", index: 2, total: 4 }, "combine: part 2/4"],
    [{ id: "mp4-encode", encoder: "h264_nvenc", kbit: 4500, fps: 60 }, "mp4 h264_nvenc 4500k 60fps"],
    [{ id: "mp4-encode", encoder: "libx264", kbit: 2500, fps: 30 }, "mp4 libx264 2500k 30fps"],
    [{ id: "mp4-retry" }, "mp4 retry"],
    [{ id: "mp4-shrink", kbit: 3000 }, "mp4 shrink 3000k"],
    [{ id: "mp4-share-cut", index: 2, total: 4 }, "preview: part 2/4"],
    [{ id: "mp4-share-rung", edge: 1080, fps: 30, index: 1, total: 4 }, "preview: 1080p30 (1/4)"],
    [{ id: "anim-cut" }, "anim: cut (full-res)"],
    [{ id: "gif-palette" }, "gif: palette"],
    [{ id: "gif-encode", edge: 1000, fps: 25 }, "gif: 1000p25"],
    [{ id: "avif-encode", encoder: "libsvtav1", crf: 30 }, "avif: libsvtav1 crf30"],
  ];
  for (const [stage, text] of cases) {
    expect(stageText(stage)).toBe(text);
  }
});