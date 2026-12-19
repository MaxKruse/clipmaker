import fs from "node:fs";
import path from "node:path";

/**
 * The server's terminal log: one JSONL line per event (timestamp, source,
 * level, message), appended to `.data/logs.log` and capped at LOG_MAX_BYTES
 * (the oldest lines are dropped first). Export jobs, ingest sweeps,
 * filmstrip generation and every ffmpeg/ffprobe spawn report here; the
 * terminal modal reads it through GET /api/logs.
 *
 * On disk (not in memory) so the log survives a server restart - the
 * post-mortem of a job that died with it is exactly what the log is for -
 * and so every API route's module registry sees the same lines (dev mode
 * gives each route its own registry; an in-memory log would be per-route).
 *
 * Server-only module (node:fs). Client code imports the LogLine TYPE only.
 */

/** What a line is about: the rendering weight it gets in the terminal.
 * "cmd" lines are the commands themselves (rendered with a `$` prompt). */
export type LogLevel = "info" | "cmd" | "ok" | "warn" | "error";

export interface LogLine {
  /** epoch ms of the event */
  ts: number;
  /**
   * What produced the line: "server" (video register/remove), "ffmpeg"
   * (probes and anything without a closer context), "ingest" (the drop
   * folder sweep), "filmstrip:<videoId>", "job:<jobId>". The terminal's
   * source filter matches a source and everything below it ("job" matches
   * every job line, "job:abc" only that job).
   */
  src: string;
  lvl: LogLevel;
  msg: string;
}

/** The log file's size ceiling: past it the oldest lines are dropped. */
export const LOG_MAX_BYTES = 512 * 1024;

const LOG_FILE = path.join(process.cwd(), ".data", "logs.log");

const LEVELS: Record<string, true> = { info: true, cmd: true, ok: true, warn: true, error: true };

/** Serialize one line (JSONL: one compact JSON object per line). */
export function formatLine(l: LogLine): string {
  return JSON.stringify(l);
}

/** Parse one JSONL line; null when it is not a well-formed log line
 * (a truncated last line of a crashed write must not break the read). */
export function parseLine(s: string): LogLine | null {
  let j: unknown;
  try {
    j = JSON.parse(s);
  } catch {
    return null;
  }
  if (typeof j !== "object" || j === null) return null;
  const o = j as Record<string, unknown>;
  if (typeof o.ts !== "number" || typeof o.src !== "string" || typeof o.msg !== "string") return null;
  if (typeof o.lvl !== "string" || !LEVELS[o.lvl]) return null;
  return { ts: o.ts, src: o.src, lvl: o.lvl as LogLevel, msg: o.msg };
}

/** Does a line match a source filter? No filter (or "") matches
 * everything; a filter matches its own source and every source below it
 * ("job" matches "job:<id>", but "job:abc" does not match "job:abcd"). */
export function matchesSource(l: LogLine, src: string | undefined): boolean {
  if (!src) return true;
  return l.src === src || l.src.startsWith(`${src}:`);
}

/**
 * Keep the newest lines that fit under maxBytes. Whole lines only (the
 * file stays parseable), oldest dropped first; a single line longer than
 * the cap itself - impossible in practice, the longest message is an
 * ffmpeg error tail - keeps its tail.
 */
export function trimLog(text: string, maxBytes: number = LOG_MAX_BYTES): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const lines = text.split("\n").filter((l) => l.length > 0);
  const kept: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const b = Buffer.byteLength(lines[i]) + 1; // + the newline
    if (bytes + b > maxBytes) {
      // Only the very first (newest) line can be over the cap alone.
      return kept.length === 0 ? lines[i].slice(-maxBytes) : `${kept.reverse().join("\n")}\n`;
    }
    kept.push(lines[i]);
    bytes += b;
  }
  // The walk is newest-first; the file stays chronological.
  return `${kept.reverse().join("\n")}\n`;
}

/**
 * Append one line to a log file, keeping the file under maxBytes.
 * Fire-and-forget by design: debug logging must never take the app down,
 * so every failure is swallowed.
 */
export function appendLog(file: string, src: string, lvl: LogLevel, msg: string, maxBytes: number = LOG_MAX_BYTES): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${formatLine({ ts: Date.now(), src, lvl, msg })}\n`);
    if (fs.statSync(file).size > maxBytes) {
      fs.writeFileSync(file, trimLog(fs.readFileSync(file, "utf8"), maxBytes));
    }
  } catch {
    // never throw into the caller
  }
}

/** Append one line to the server log (the LOG_FILE home). */
export function log(src: string, lvl: LogLevel, msg: string): void {
  appendLog(LOG_FILE, src, lvl, msg);
}

/**
 * The log's lines, oldest first, filtered by source and limited to the
 * newest `limit` (default 500). A missing or unreadable file reads empty.
 */
export function readLogs(opts: { src?: string; limit?: number; file?: string } = {}): LogLine[] {
  let text: string;
  try {
    text = fs.readFileSync(opts.file ?? LOG_FILE, "utf8");
  } catch {
    return [];
  }
  const out: LogLine[] = [];
  for (const l of text.split("\n")) {
    if (!l) continue;
    const p = parseLine(l);
    if (p && matchesSource(p, opts.src)) out.push(p);
  }
  const limit = opts.limit ?? 500;
  return out.length > limit ? out.slice(-limit) : out;
}