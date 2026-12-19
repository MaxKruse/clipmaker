import { describe, expect, test } from "bun:test";
import { capKbit, resolveOutKbit, resolveSourceKbit, round50k, targetVideoKbit } from "../src/lib/bitrate";

const MB = 1024 * 1024;

describe("capKbit", () => {
  test("scales the bitrate by the measured over-cap ratio with a 5% margin, floored to 50k", () => {
    // 5000kbit landed at 600MB under a 512MB cap: 5000 * 0.95 * 512/600 = 4053 -> 4050
    expect(capKbit(5000, 600 * MB, 512 * MB)).toBe(4050);
  });

  test("a file exactly at the cap still gets the safety margin", () => {
    expect(capKbit(1000, 512 * MB, 512 * MB)).toBe(950);
  });

  test("null when the floor (250k) would be reached - the clip cannot fit", () => {
    // 300kbit at double the cap: 300 * 0.95 * 0.5 = 142.5 -> 100 < 250
    expect(capKbit(300, 1024 * MB, 512 * MB)).toBeNull();
  });

  test("null on a nonsensical size", () => {
    expect(capKbit(5000, 0, 512 * MB)).toBeNull();
    expect(capKbit(5000, -1, 512 * MB)).toBeNull();
  });

  test("the target is always below the current kbit when over the cap", () => {
    for (const [kbit, size] of [[5000, 600], [8000, 900], [1200, 513]] as const) {
      const target = capKbit(kbit, size * MB, 512 * MB);
      expect(target).not.toBeNull();
      expect(target!).toBeLessThan(kbit);
    }
  });
});

describe("round50k", () => {
  test("rounds to 50k units", () => {
    expect(round50k(2501.5)).toBe(2500);
    expect(round50k(2084.58)).toBe(2100);
    expect(round50k(2525)).toBe(2550);
  });

  test("floor at 500k", () => {
    expect(round50k(100)).toBe(500);
    expect(round50k(499.9)).toBe(500);
    expect(round50k(500)).toBe(500);
  });
});

describe("targetVideoKbit", () => {
  test("scales with fps reduction (skill examples)", () => {
    // 5003k source at 60fps -> 30fps and 25fps
    expect(targetVideoKbit(5003, 60, 30)).toBe(2500);
    expect(targetVideoKbit(5003, 60, 25)).toBe(2100);
  });

  test("same fps keeps source bitrate", () => {
    expect(targetVideoKbit(6000, 30, 30)).toBe(6000);
    expect(targetVideoKbit(8000, 25, 25)).toBe(8000);
  });

  test("low source floors at 500k", () => {
    expect(targetVideoKbit(300, 30, 30)).toBe(500);
  });

  test("higher out fps scales up", () => {
    // 30fps source -> 60fps doubles the target
    expect(targetVideoKbit(3000, 30, 60)).toBe(6000);
  });
});

describe("resolveSourceKbit", () => {
  test("prefers stream bit_rate", () => {
    expect(resolveSourceKbit({ videoKbit: 5003, formatKbit: 6000, audioKbit: 96 })).toBe(5003);
  });

  test("falls back to format minus audio", () => {
    expect(resolveSourceKbit({ videoKbit: null, formatKbit: 8000, audioKbit: 128 })).toBe(7872);
  });

  test("falls back to 6000k when nothing usable", () => {
    expect(resolveSourceKbit({ videoKbit: null, formatKbit: null, audioKbit: null })).toBe(6000);
    expect(resolveSourceKbit({ videoKbit: null, formatKbit: 100, audioKbit: 128 })).toBe(6000);
  });
});

describe("resolveOutKbit", () => {
  const video = { videoKbit: 5003, formatKbit: null, audioKbit: null, fps: 60 };

  test("source mode: source-scaled, rounded to 50k", () => {
    expect(resolveOutKbit(video, 30, { mode: "source", kbit: 0 })).toBe(2500);
  });

  test("manual mode with a kbit wins", () => {
    expect(resolveOutKbit(video, 30, { mode: "manual", kbit: 4001 })).toBe(4001);
  });

  test("manual mode without a kbit falls back to the source value", () => {
    expect(resolveOutKbit(video, 30, { mode: "manual", kbit: 0 })).toBe(2500);
  });
});
