/**
 * Shared scalar helpers for the pure libs (crop geometry, layout
 * clamping). Boring on purpose: one home, so the copies cannot drift.
 */

/** Clamp v into [lo, hi] (inclusive). */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
