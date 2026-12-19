import { expect, test } from "bun:test";
import {
  FORMAT_OPTIONS,
  GIF_MAX_EDGE,
  MP4_MAX_MB,
  defaultClip,
  defaultClipDefaults,
  defaultsSummary,
  toggleFormatIn,
  type Format,
} from "../src/lib/types";

test("FORMAT_OPTIONS are the two clip formats", () => {
  expect(FORMAT_OPTIONS).toEqual(["mp4", "animated"]);
});

test("the export caps are constants", () => {
  expect(MP4_MAX_MB).toBe(512);
  expect(GIF_MAX_EDGE).toBe(1000);
});

test("toggleFormatIn: adds an unselected format", () => {
  expect(toggleFormatIn(["mp4"], "animated")).toEqual(["mp4", "animated"]);
});

test("toggleFormatIn: removes a selected format", () => {
  expect(toggleFormatIn(["mp4", "animated"], "mp4")).toEqual(["animated"]);
});

test("toggleFormatIn: null when the only format would be removed", () => {
  expect(toggleFormatIn(["mp4"], "mp4")).toBeNull();
});

test("defaultClip: MP4 defaults to 60 fps", () => {
  expect(defaultClip().fps).toBe(60);
});

test("defaultClip: the 0.5s fade in/out is off by default", () => {
  expect(defaultClip().fade).toBe(false);
});

test("defaultClip: animated fps defaults to 30", () => {
  expect(defaultClip().anim).toEqual({ fps: 30 });
});

test("defaultClip: new clips default to mp4 + animated", () => {
  expect(defaultClip().formats).toEqual(["mp4", "animated"]);
});

test("defaultClipDefaults: the shipped defaults", () => {
  expect(defaultClipDefaults()).toEqual({
    formats: ["mp4", "animated"],
    audio: true,
    fps: 60,
    quality: { mode: "source", kbit: 0 },
    anim: { fps: 30 },
  });
});

test("defaultClip: custom defaults fill formats, audio, fps, quality, anim", () => {
  const d = defaultClipDefaults();
  d.formats = ["animated"];
  d.audio = false;
  d.fps = 25;
  d.quality = { mode: "manual", kbit: 5000 };
  d.anim = { fps: 15 };
  const c = defaultClip("n", d);
  expect(c.note).toBe("n");
  expect(c.formats).toEqual(["animated"]);
  expect(c.audio).toBe(false);
  expect(c.fps).toBe(25);
  expect(c.quality).toEqual({ mode: "manual", kbit: 5000 });
  expect(c.anim).toEqual({ fps: 15 });
  // The clip range is always fresh.
  expect(c.start).toBe(0);
  expect(c.end).toBe(5);
  expect(c.crop).toBeNull();
});

test("defaultClip: mutating the result does not touch the defaults", () => {
  const d = defaultClipDefaults();
  const c = defaultClip("", d);
  c.formats.push("animated");
  expect(d.formats).toEqual(["mp4", "animated"]);
});

test("defaultsSummary: the shipped defaults", () => {
  expect(defaultsSummary(defaultClipDefaults())).toBe(
    "MP4+ANIMATED · audio · MP4 60 fps (source) · GIF/AVIF 30 fps",
  );
});

test("defaultsSummary: manual quality shows the kbit value", () => {
  const d = { ...defaultClipDefaults(), quality: { mode: "manual" as const, kbit: 2500 } };
  expect(defaultsSummary(d)).toBe(
    "MP4+ANIMATED · audio · MP4 60 fps (2500 kbit) · GIF/AVIF 30 fps",
  );
});

test("defaultsSummary: audio off", () => {
  expect(defaultsSummary({ ...defaultClipDefaults(), audio: false })).toContain("no audio");
});

test("defaultsSummary: omits the MP4 part when mp4 is not a format", () => {
  const d = { ...defaultClipDefaults(), formats: ["animated"] as Format[] };
  expect(defaultsSummary(d)).toBe("ANIMATED · audio · GIF/AVIF 30 fps");
});

test("defaultsSummary: omits the GIF/AVIF part when only mp4 is a format", () => {
  const d = { ...defaultClipDefaults(), formats: ["mp4"] as Format[] };
  expect(defaultsSummary(d)).toBe("MP4 · audio · MP4 60 fps (source)");
});