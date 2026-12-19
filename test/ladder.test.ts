import { describe, expect, test } from "bun:test";
import { edgeCap, longAxis } from "../src/lib/ladder";

describe("edgeCap", () => {
  test("landscape frame: cap is min(maxEdge, width), axis w", () => {
    expect(edgeCap(1000, 1920, 1080)).toEqual({ cap: 1000, axis: "w" });
  });

  test("narrower frame than maxEdge: keeps the frame's longest edge (no upscale)", () => {
    expect(edgeCap(1440, 1008, 568)).toEqual({ cap: 1008, axis: "w" });
  });

  test("portrait frame: cap targets the HEIGHT, so h stays under maxEdge", () => {
    expect(edgeCap(1000, 1000, 1008)).toEqual({ cap: 1000, axis: "h" });
  });

  test("portrait frame shorter than maxEdge: keeps what it has, axis h", () => {
    expect(edgeCap(1000, 700, 900)).toEqual({ cap: 900, axis: "h" });
  });

  test("square frame: axis w", () => {
    expect(edgeCap(1000, 900, 900)).toEqual({ cap: 900, axis: "w" });
  });
});

describe("longAxis", () => {
  test("the longer axis holds the longest edge; a square frame favors w", () => {
    expect(longAxis(1920, 1080)).toBe("w");
    expect(longAxis(1080, 1920)).toBe("h");
    expect(longAxis(900, 900)).toBe("w");
  });
});