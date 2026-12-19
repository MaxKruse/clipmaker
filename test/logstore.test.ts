import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendLog,
  formatLine,
  matchesSource,
  parseLine,
  readLogs,
  trimLog,
  type LogLine,
} from "../src/lib/logstore";

const line = (over: Partial<LogLine> = {}): LogLine => ({
  ts: 1_700_000_000_000,
  src: "job:abc",
  lvl: "info",
  msg: "hello",
  ...over,
});

const tmpFile = (name: string) => path.join(os.tmpdir(), `clipmaker-logtest-${name}-${process.pid}.log`);

describe("formatLine/parseLine", () => {
  test("round-trips a line", () => {
    const l = line({ lvl: "cmd", msg: '$ ffmpeg -i "a b.mp4"' });
    expect(parseLine(formatLine(l))).toEqual(l);
  });

  test("rejects garbage, non-objects, missing fields and unknown levels", () => {
    expect(parseLine("not json")).toBeNull();
    expect(parseLine("[1,2]")).toBeNull();
    expect(parseLine('"a string"')).toBeNull();
    // no msg
    expect(parseLine(JSON.stringify({ ts: 1, src: "s", lvl: "info" }))).toBeNull();
    // unknown level
    expect(parseLine(JSON.stringify({ ts: 1, src: "s", lvl: "trace", msg: "m" }))).toBeNull();
    // wrong field types
    expect(parseLine(JSON.stringify({ ts: "1", src: "s", lvl: "info", msg: "m" }))).toBeNull();
    expect(parseLine(JSON.stringify({ ts: 1, src: 2, lvl: "info", msg: "m" }))).toBeNull();
  });
});

describe("matchesSource", () => {
  test("no filter matches everything", () => {
    expect(matchesSource(line(), undefined)).toBe(true);
    expect(matchesSource(line(), "")).toBe(true);
  });

  test("a filter matches its own source and every source below it", () => {
    expect(matchesSource(line({ src: "job:abc" }), "job:abc")).toBe(true);
    expect(matchesSource(line({ src: "job:abc" }), "job")).toBe(true);
    // a longer id is NOT below a shorter prefix without the separator
    expect(matchesSource(line({ src: "job:abcd" }), "job:abc")).toBe(false);
    expect(matchesSource(line({ src: "ingest" }), "job")).toBe(false);
    expect(matchesSource(line({ src: "filmstrip:v1" }), "filmstrip")).toBe(true);
  });
});

describe("trimLog", () => {
  test("keeps text under the cap untouched", () => {
    const t = `${formatLine(line())}\n`;
    expect(trimLog(t, 1024)).toBe(t);
  });

  test("keeps the newest whole lines that fit under the cap", () => {
    const lines = Array.from({ length: 100 }, (_, i) => formatLine(line({ msg: `m${i}` })));
    const text = `${lines.join("\n")}\n`;
    const trimmed = trimLog(text, 500);
    expect(Buffer.byteLength(trimmed)).toBeLessThanOrEqual(500);
    const kept = trimmed.split("\n").filter(Boolean).map(parseLine);
    expect(kept.every((l) => l !== null)).toBe(true);
    expect((kept[kept.length - 1] as LogLine).msg).toBe("m99"); // newest survives
    expect((kept[0] as LogLine).msg).not.toBe("m0"); // oldest is gone
  });

  test("a single line over the cap keeps its tail", () => {
    const trimmed = trimLog(`${"x".repeat(2000)}\n`, 500);
    expect(trimmed.length).toBeLessThanOrEqual(500);
    expect(trimmed.endsWith("x")).toBe(true);
  });
});

describe("appendLog/readLogs", () => {
  test("appends parseable JSONL lines, oldest first", () => {
    const f = tmpFile("append");
    appendLog(f, "job:x", "ok", "done");
    appendLog(f, "ffmpeg", "cmd", "$ ffmpeg -v");
    const lines = readLogs({ file: f });
    expect(lines.map((l) => l.msg)).toEqual(["done", "$ ffmpeg -v"]);
    expect(lines[0].lvl).toBe("ok");
    expect(lines[0].src).toBe("job:x");
    fs.rmSync(f, { force: true });
  });

  test("readLogs filters by source and limits to the newest", () => {
    const f = tmpFile("filter");
    for (let i = 0; i < 10; i++) appendLog(f, i % 2 ? "job:a" : "ingest", "info", `m${i}`);
    expect(readLogs({ file: f, src: "ingest" }).map((l) => l.msg)).toEqual(["m0", "m2", "m4", "m6", "m8"]);
    expect(readLogs({ file: f, src: "job:a" }).map((l) => l.msg)).toEqual(["m1", "m3", "m5", "m7", "m9"]);
    expect(readLogs({ file: f, limit: 3 }).map((l) => l.msg)).toEqual(["m7", "m8", "m9"]);
    fs.rmSync(f, { force: true });
  });

  test("a missing log file reads as empty", () => {
    expect(readLogs({ file: tmpFile("missing") })).toEqual([]);
  });

  test("appendLog keeps the file under the cap", () => {
    const f = tmpFile("cap");
    for (let i = 0; i < 10; i++) appendLog(f, "s", "info", `m${i}-${"x".repeat(40)}`, 200);
    const text = fs.readFileSync(f, "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(200);
    const parsed = text.split("\n").filter(Boolean).map(parseLine);
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.every((l) => l !== null)).toBe(true);
    expect((parsed[parsed.length - 1] as LogLine).msg.startsWith("m9")).toBe(true);
    fs.rmSync(f, { force: true });
  });
});