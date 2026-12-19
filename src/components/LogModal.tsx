"use client";

import { useEffect, useRef, useState } from "react";
import { Dialog } from "@/components/Dialog";
import type { LogLine } from "@/lib/logstore";

/** What each level gets in the terminal: commands are the accent (`$`
 * prompts), successes green, warnings yellow, errors red. */
const LVL_CLASS: Record<LogLine["lvl"], string> = {
  info: "text-fg",
  cmd: "text-accent",
  ok: "text-ok",
  warn: "text-warn",
  error: "text-danger",
};

/** HH:MM:SS.mmm - the terminal line's timestamp column. */
function clock(ts: number): string {
  const d = new Date(ts);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

interface Props {
  /** The filtered log lines, oldest first (the page polls them). */
  lines: LogLine[];
  /** Source filter options: "all activity" + every source seen. */
  sources: { value: string; label: string }[];
  /** The active source filter ("" = all). */
  filter: string;
  onFilterChange: (v: string) => void;
  onClose: () => void;
}

/**
 * The server log as a terminal: one monospace line per event (timestamp,
 * source, level-colored message; commands carry a `$` prompt). The page
 * owns the state and polls /api/logs while the modal is open; this is the
 * view - a source filter, and tail-follow that disengages when you scroll
 * up to read (the button re-engages it).
 */
export function LogModal({ lines, sources, filter, onFilterChange, onClose }: Props) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [follow, setFollow] = useState(true);

  // Tail-follow: new lines keep the view pinned to the bottom - unless the
  // user scrolled up to read.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && follow) el.scrollTop = el.scrollHeight;
  }, [lines, follow]);

  return (
    <Dialog
      label="Server log"
      onClose={onClose}
      overlay="items-center justify-center p-4"
      panel="relative flex h-[80vh] w-full max-w-4xl flex-col overflow-hidden"
      focusRef={closeRef}
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-border p-3">
        <span className="text-sm font-semibold">Terminal</span>
        <span className="font-mono text-[11px] text-muted">{lines.length} lines</span>
        <select
          className="input ml-auto max-w-[340px] font-mono text-xs"
          value={filter}
          onChange={(e) => onFilterChange(e.target.value)}
          aria-label="log source"
        >
          {sources.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
        <button ref={closeRef} className="btn btn-sm" onClick={onClose}>
          close
        </button>
      </div>

      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
        }}
        className="min-h-0 flex-1 overflow-y-auto bg-bg p-3 font-mono text-xs leading-relaxed"
      >
        {lines.length === 0 ? (
          <p className="text-muted">
            no log lines for this filter yet - exports, ingests and ffmpeg runs land here
          </p>
        ) : (
          lines.map((l, i) => (
            <div key={`${l.ts}-${i}`} className="flex gap-2 whitespace-pre-wrap break-words">
              <span className="shrink-0 text-muted/60">{clock(l.ts)}</span>
              <span className="shrink-0 text-muted">{l.src}</span>
              <span className={LVL_CLASS[l.lvl]}>{l.lvl === "cmd" ? `$ ${l.msg}` : l.msg}</span>
            </div>
          ))
        )}
      </div>

      {!follow && (
        <button className="btn btn-sm btn-primary absolute bottom-4 right-6" onClick={() => setFollow(true)}>
          follow ↓
        </button>
      )}
    </Dialog>
  );
}