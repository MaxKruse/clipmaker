"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { avifDurationLevel, avifWarningText } from "@/lib/avif";
import { resolveSourceKbit, targetVideoKbit } from "@/lib/bitrate";
import { formatTime, parseTime } from "@/lib/times";
import { ANIM_FPS_OPTIONS, ANIM_MAX_EDGE_OPTIONS, ANIM_MAX_MB_OPTIONS, FORMAT_OPTIONS, MIN_CLIP_SECONDS, MP4_FPS_OPTIONS, toggleFormatIn, type ClipSpec, type Format, type VideoInfo } from "@/lib/types";
import type { Aspect } from "@/lib/crop";

function TimeInput({ value, onCommit }: { value: number; onCommit: (t: number) => void }) {
  const [txt, setTxt] = useState(formatTime(value));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setTxt(formatTime(value));
  }, [value]);
  const commit = () => {
    let t = NaN;
    try {
      t = parseTime(txt);
    } catch {
      // fall back to the last good value
    }
    if (Number.isFinite(t)) {
      setTxt(formatTime(t));
      if (Math.abs(t - value) > 1e-6) onCommit(t);
    } else {
      setTxt(formatTime(value));
    }
  };
  return (
    <input
      className="input w-full font-mono"
      value={txt}
      placeholder="m:ss.mmm"
      onFocus={() => (focused.current = true)}
      onChange={(e) => setTxt(e.target.value)}
      onBlur={() => {
        focused.current = false;
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

/** A titled group below a divider: keeps the panel scannable instead of
 * one flat list of controls. */
function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border-t border-border pt-3">
      <span className="label">{title}</span>
      {children}
    </div>
  );
}

/** A collapsible titled group: the summary line stays visible so the
 * current settings read at a glance; click to expand the controls.
 * Used for the format-detail sections to keep the rail short. */
function Collapsible({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-border pt-3">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 text-left"
        onClick={() => setOpen(!open)}
      >
        <span className="label">{title}</span>
        <span className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-muted">{summary}</span>
          <span className={`text-muted transition-transform duration-150 ${open ? "rotate-90" : ""}`}>&#8250;</span>
        </span>
      </button>
      {open && <div className="mt-2 flex flex-col gap-2">{children}</div>}
    </div>
  );
}

interface Props {
  video: VideoInfo;
  /** In/out bounds; null = no range set (inputs disabled). */
  inOut: { start: number; end: number } | null;
  draft: ClipSpec;
  aspect: Aspect;
  onChange: (patch: Partial<ClipSpec>) => void;
  onAspect: (a: Aspect) => void;
  onClearCrop: () => void;
}

export function OptionsPanel({
  video, draft, inOut, aspect, onChange, onAspect, onClearCrop,
}: Props) {
  // toggleFormatIn keeps at least one format (null = no change).
  const toggleFormat = (f: Format) => {
    const formats = toggleFormatIn(draft.formats, f);
    if (formats) onChange({ formats });
  };

  const srcKbit = resolveSourceKbit(video);
  const autoKbit = targetVideoKbit(srcKbit, video.fps, draft.fps);
  // AVIF encodes are slow: flag long ones (yellow above 45s, red above 60s).
  const avifLevel = draft.formats.includes("avif") ? avifDurationLevel(draft.end - draft.start) : "none";

  const pill = (on: boolean) =>
    on
      ? "rounded-full border border-accent/60 bg-accent/15 px-2.5 py-0.5 font-mono text-[11px] text-accent"
      : "chip cursor-pointer hover:border-accent/40";

  // h-full/min-h-0: the panel fills its (possibly user-resized) row;
  // overflow-y-auto scrolls the form when the row is shorter than the
  // natural content.
  return (
    <div data-clip-options className="panel scrollbar-thin flex h-full min-h-0 shrink-0 flex-col gap-3 overflow-y-auto p-3">
      <span className="label">Clip options</span>

      <div className="flex flex-col gap-1.5">
        <span className="label">Note</span>
        <input
          className="input w-full"
          value={draft.note}
          placeholder="what is this clip?"
          onChange={(e) => onChange({ note: e.target.value })}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1.5">
          <span className="label">In</span>
          {inOut ? (
            <TimeInput value={inOut.start} onCommit={(t) => onChange({ start: Math.min(t, inOut.end - MIN_CLIP_SECONDS) })} />
          ) : (
            <input className="input w-full font-mono" value="" placeholder="--:--" disabled />
          )}
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="label">Out</span>
          {inOut ? (
            <TimeInput value={inOut.end} onCommit={(t) => onChange({ end: Math.max(t, inOut.start + MIN_CLIP_SECONDS) })} />
          ) : (
            <input className="input w-full font-mono" value="" placeholder="--:--" disabled />
          )}
        </div>
      </div>

      <Section title="Formats">
        <div className="flex flex-wrap items-center gap-2">
          {FORMAT_OPTIONS.map((f) => (
            <button
              key={f}
              className={pill(draft.formats.includes(f))}
              title={
                f === "mp4"
                  ? "H.264 video with audio - the default"
                  : f === "gif"
                    ? "GIF: plays anywhere, but heavy for its quality"
                    : "animated AVIF (AV1): much better quality per byte than GIF, but a slower encode"
              }
              onClick={() => toggleFormat(f)}
            >
              {f.toUpperCase()}
            </button>
          ))}
        </div>
        <label
          className="flex cursor-pointer items-center gap-2 text-sm"
          title="Fades the clip in and out over 0.5s on every export (the mp4's audio fades with it). On clips shorter than 1s each fade is clamped to half the clip."
        >
          <input
            type="checkbox"
            className="size-4 accent-accent"
            checked={draft.fade}
            onChange={(e) => onChange({ fade: e.target.checked })}
          />
          Fade in/out
          <span className="text-[11px] text-muted">(0.5s)</span>
        </label>
      </Section>

      {draft.formats.includes("mp4") && (
        <Collapsible
          title="MP4 video"
          summary={`${draft.fps} fps · ${draft.quality.mode === "source" ? "~" + autoKbit + "k" : draft.quality.kbit + "k"} · ${draft.audio && video.hasAudio ? "audio" : "no audio"}`}
        >
          <div className="grid grid-cols-2 gap-2">
            <div className="flex flex-col gap-1.5">
              <span className="label">Frame rate</span>
              <select
                className="input w-full"
                value={draft.fps}
                onChange={(e) => onChange({ fps: Number(e.target.value) })}
              >
                {MP4_FPS_OPTIONS.map((f) => (
                  <option key={f} value={f}>{f} fps</option>
                ))}
              </select>
            </div>
            <label className="flex cursor-pointer items-end gap-2 pb-2 text-sm">
              <input
                type="checkbox"
                className="size-4 accent-accent"
                disabled={!video.hasAudio}
                checked={draft.audio && video.hasAudio}
                onChange={(e) => onChange({ audio: e.target.checked })}
              />
              Audio
              {!video.hasAudio && <span className="text-[11px] text-muted">(none in source)</span>}
            </label>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="label">Quality</span>
            <div className="flex flex-wrap items-center gap-2">
              {(["source", "manual"] as const).map((m) => (
                <button
                  key={m}
                  className={pill(draft.quality.mode === m)}
                  onClick={() => onChange({ quality: { ...draft.quality, mode: m } })}
                >
                  {m}
                </button>
              ))}
              {draft.quality.mode === "source" ? (
                <span className="chip">video ~{autoKbit}k</span>
              ) : (
                <input
                  type="number"
                  min={250}
                  step={50}
                  className="input w-24 font-mono"
                  value={draft.quality.kbit || ""}
                  placeholder="kbit"
                  onChange={(e) => onChange({ quality: { ...draft.quality, kbit: Number(e.target.value) || 0 } })}
                />
              )}
            </div>
          </div>
        </Collapsible>
      )}

      {(draft.formats.includes("gif") || draft.formats.includes("avif")) && (
        <Collapsible
          title="GIF / AVIF"
          summary={`${draft.anim.fps} fps · ${draft.anim.maxMB} MB cap · ${draft.anim.maxEdge} px`}
        >
          <p className="text-xs leading-relaxed text-muted">
            Each clip exports a full-res original per format, plus ONE mp4 in{" "}
            <span className="font-mono">sharable/</span> for sharing (with the clip's audio; Twitter does not play AVIF, and GIFs come out too big).
          </p>
          {avifLevel !== "none" && (
            <p className={avifLevel === "danger" ? "text-xs leading-relaxed text-danger" : "text-xs leading-relaxed text-warn"}>
              {avifWarningText(avifLevel, draft.end - draft.start)}.
            </p>
          )}
          <div className="grid grid-cols-3 gap-2">
            <div className="flex flex-col gap-1.5">
              <span className="label">Frame rate</span>
              <select
                className="input w-full"
                value={draft.anim.fps}
                onChange={(e) => onChange({ anim: { ...draft.anim, fps: Number(e.target.value) } })}
              >
                {ANIM_FPS_OPTIONS.map((f) => (
                  <option key={f} value={f}>{f} fps</option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="label">Sharable size cap</span>
              <select
                className="input w-full"
                value={draft.anim.maxMB}
                onChange={(e) => onChange({ anim: { ...draft.anim, maxMB: Number(e.target.value) } })}
              >
                {ANIM_MAX_MB_OPTIONS.map((mb) => (
                  <option key={mb} value={mb}>{mb} MB</option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="label">Sharable max edge</span>
              <select
                className="input w-full"
                value={draft.anim.maxEdge}
                onChange={(e) => onChange({ anim: { ...draft.anim, maxEdge: Number(e.target.value) } })}
              >
                {ANIM_MAX_EDGE_OPTIONS.map((px) => (
                  <option key={px} value={px}>{px} px</option>
                ))}
              </select>
            </div>
          </div>
        </Collapsible>
      )}

      <Section title="Crop">
        <div className="flex flex-wrap items-center gap-2">
          <select className="input" value={aspect} onChange={(e) => onAspect(e.target.value as Aspect)}>
            <option value="free">free</option>
            <option value="16:9">16:9</option>
            <option value="1:1">1:1</option>
            <option value="9:16">9:16 (vertical)</option>
            <option value="4:5">4:5</option>
            <option value="source">source</option>
          </select>
          {draft.crop && (
            <>
              <span className="chip">
                {draft.crop.w}x{draft.crop.h} @ ({draft.crop.x},{draft.crop.y})
                {draft.crop.angle !== 0 && ` · ${draft.crop.angle}\u00b0`}
              </span>
              {draft.crop.angle !== 0 && (
                <button
                  className="btn btn-sm"
                  title="Straighten the crop back to 0 degrees"
                  onClick={() => onChange({ crop: { ...draft.crop!, angle: 0 } })}
                >
                  straighten
                </button>
              )}
              <button className="btn btn-sm btn-danger" onClick={onClearCrop}>
                clear
              </button>
            </>
          )}
        </div>
      </Section>
    </div>
  );
}
