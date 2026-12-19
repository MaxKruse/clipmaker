export interface Rung {
  edge: number;
  fps: number;
}

export function evenFloor(x: number): number {
  return Math.max(2, Math.floor(x / 2) * 2);
}

/** Which axis of a frame holds the longest edge. */
export type LongAxis = "w" | "h";

/** Which axis of a w x h frame holds the longest edge (a square favors w). */
export function longAxis(w: number, h: number): LongAxis {
  return w >= h ? "w" : "h";
}

/**
 * Cap and scale axis for an edge-limited tier (the gif's GIF_MAX_EDGE):
 * the cap is the limit limited to the frame's LONGEST edge (never
 * upscaling), and `axis` is the frame's longest edge - the cap is applied
 * on that axis, so a portrait frame's height stays under the limit too.
 */
export function edgeCap(maxEdge: number, w: number, h: number): { cap: number; axis: LongAxis } {
  return { cap: Math.min(maxEdge, evenFloor(Math.max(w, h))), axis: longAxis(w, h) };
}
