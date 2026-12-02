import { expect, test } from "bun:test";
import { stageText, type JobStage } from "../src/lib/stages";

// The stage text is user-facing (export modal) - these strings are the
// contract. The structured JobStage exists so the runner can build it
// exhaustively; stageText renders it back to the legacy wording.

test("renders the pipeline stages in the legacy wording", () => {
  const cases: [JobStage, string][] = [
    [{ id: "starting" }, "starting"],
    [{ id: "combo-cut", index: 2, total: 4 }, "combine: part 2/4"],
    [{ id: "mp4-encode", encoder: "h264_nvenc", kbit: 4500, fps: 60 }, "mp4 h264_nvenc 4500k 60fps"],
    [{ id: "mp4-encode", encoder: "libx264", kbit: 2500, fps: 30 }, "mp4 libx264 2500k 30fps"],
    [{ id: "mp4-retry" }, "mp4 retry"],
    [{ id: "mp4-share-cut", index: 2, total: 4 }, "preview: part 2/4"],
    [{ id: "mp4-share-rung", edge: 1080, fps: 30, index: 1, total: 4 }, "preview: 1080p30 (1/4)"],
    [{ id: "anim-cut" }, "anim: cut (full-res)"],
    [{ id: "gif-palette" }, "gif: palette"],
    [{ id: "gif-full", edge: 1920, fps: 30 }, "gif: full 1920p30"],
    [{ id: "avif-full", encoder: "libsvtav1", crf: 30 }, "avif: full libsvtav1 crf30"],
    [{ id: "share-rung", edge: 750, fps: 30, index: 1, total: 12 }, "share: 750p30 (1/12)"],
    [{ id: "share-emergency", edge: 186, fps: 25 }, "share: 186p25 (emergency)"],
    [{ id: "share-verify" }, "share: verify"],
  ];
  for (const [stage, text] of cases) {
    expect(stageText(stage)).toBe(text);
  }
});
