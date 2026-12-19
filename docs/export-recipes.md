# Export recipes

The full pipeline recipes. The EXACT ffmpeg arguments are pinned by
`test/args.test.ts` and commented in `src/lib/args.ts` - this document is
the narrative, the code is the source of truth. Changing a recipe means
updating the args builder AND its test in the same change.

## Crop / rotation (the first `-vf` stage)

`cropFilter` (lib/crop.ts) is the first video filter of every encode that
carries a crop. A crop is `{x,y,w,h,angle}`: the axis-aligned base box plus a
rotation `angle` (degrees) about its center.

- Axis-aligned (`angle=0`): plain `crop=w:h:x:y`.
- Tilted (`angle!=0`): the crop is straightened, not exported tilted. Three
  stages: crop the crop's axis-aligned bounding box, `rotate` it about the
  crop center (the bbox center) by `-angle` (`c=black`, `ow`/`oh` set to
  the evened bbox - at least the crop's own `w`/`h`, so a thin crop at a
  large tilt is not clipped), then crop the centered
  `w x h`. The output is the crop's content at 0 degrees, sized `w x h`, with
  no black corners. `normalizeCrop` re-centers/shrinks a tilted crop so its
  EVENED bounding box stays inside the frame before this runs (the chain crops
  the evened box, so on odd-sized sources the evened size - not the raw one -
  is what must fit; a frame too small for the 16px minimum at the tilt gets a
  sub-minimum even crop instead of a failing encode).

## Black-bar auto-crop (every cut, on the fly)

Every export analyzes the clip's own range for solid black bars before
encoding (stage `autocrop`): one decode-only pass runs the clip's crop
chain followed by `cropdetect=limit=24:round=2` into a null muxer
(`detectArgs` in lib/blackbar.ts), and the bars the MEDIAN frame reports
(`stableInsets` - a transient dark frame cannot over-crop; a bar must be
present in the majority of frames) are cropped out of the export's crop
(`autoCrop`): with no crop the detected box becomes one; with an
axis-aligned crop it shrinks in source space. The stored clip crop never
changes - the adjustment is per-export, and it feeds every stage of the
job (mp4 encode, intermediate cut, combined part cuts) and the gif's
edge cap. Tilted crops skip the pass (a bar in the straightened output
does not map back to a source-space box). A detection that would leave
less than half the frame on either axis is a misdetection and ignored.
Combined exports run one detection per part.

## MP4

Input seek `-ss <start>`, output cut `-t <dur>`, always re-encode.
`start` is `clip.start` floored to the frame grid (`frameAt` in
`times.ts`), so the first output frame is the frame a player displays at
the in-point, not the first frame after it.

- Video: nvenc (fullres VBR) when available, else libx264 slow.
- Bitrate: source-matched by default
  (`targetVideoKbit(sourceKbit, srcFps, outFps)`), manual kbit allowed.
- Audio: AAC 192k with `asetpts,apad` when the source has audio and the
  clip keeps audio.
- Fade: when `clip.fade` is on, both edges get a 0.5s ease-in/out -
  `fade=t=in:st=0:d=0.5,fade=t=out:st=<dur-0.5>:d=0.5` on the video
  (before `setpts`) and the matching `afade` pair appended to the audio
  chain. The edge length is pre-clamped to `min(0.5, dur/2)` by
  `comboFade`, so the in and out fades never overlap past the midpoint
  of a short clip.
- After encoding, container+video durations are verified within
  `DURATION_TOLERANCE_FRAMES` (1.5 frames of the OUTPUT fps - the one
  constant shared with the preview check in `runner.ts`); one retry; a
  second miss becomes a `job.warning` (the file is kept).
- The mp4 tier is ONE file under `MP4_MAX_MB` (512MB), at the export
  dir root: when the encode lands over the cap it is re-encoded at the
  bitrate the measured size implies (`capKbit` in bitrate.ts - file size
  scales with bitrate, plus a 5% margin for VBR peaks and the audio),
  up to three passes (stage `mp4-shrink`); a clip that cannot fit even
  at the 250k floor fails the job with a clear error.

## Animated tier (never gif/avif-from-VOD)

The "animated" format option produces ONE gif and ONE animated avif per
clip, always together, in their own subfolders - no duplicates, no
sharable copy. One shared full-res intermediate mp4 is cut first at the
clip's frame (same floored start as the MP4, crop applied - including
the black-bar adjustment - at `anim.fps`, VIDEO ONLY: the gif format
holds no audio and the avif encode is `-an`, so nothing downstream of
the cut ever reads an audio stream - and the clip's fade baked into the
cut when it is on, so both tiers carry it). Its `-vf` chain ends with
`setpts=PTS-STARTPTS` (the pattern every builder that re-times from a
seeked source uses): a `-ss` fast seek can leave the first decoded
frame off the fps grid (e.g. at 1/30s), and the AVIF muxer anchors BOTH
the sequence and its loop edit list to the first frame's pts - an
off-grid start makes it write one frame too many and a too-long elst,
which glitches looping in edit-list-respecting viewers. The clip
produces:

- ONE gif in `gif/`: the frame's longest edge capped at `GIF_MAX_EDGE`
  (1000px, `edgeCap` in ladder.ts - never upscaled, and a portrait
  frame scales its height), at `gifSafeFps(anim.fps)`;
- ONE avif in `avif/`: the cut's full resolution at crf30, no cap.

### GIF

Shared `palettegen` from the full-res cut (256 colors,
`stats_mode=full`); one stage-3 encode at the capped edge, at
`gifSafeFps(anim.fps)` - GIF delays are whole centiseconds and
ffmpeg writes `round(100/fps)` of them: when that rounds the delay
DOWN (30fps -> 3.33cs -> 3cs) the gif plays FASTER than requested
(33.3fps, 0.9s instead of 1.0s), so the gif tier snaps to the nearest
rate the format can hold (30 -> 25fps; rates ffmpeg already rounds up
- 15, 60 - or that divide evenly - 20, 25 - pass through unchanged).
The intermediate and the AVIF tier keep the exact `anim.fps`.

### AVIF

One crf30 encode at the cut's full resolution, no cap.

## Combined MP4 (compilations)

MP4 ONLY - a same-name group is ONE job producing ONE mp4 file, never
gif/avif. This job is IN ADDITION to the parts' individual exports,
which the export route always enqueues.

Every part first runs its own black-bar detection pass (stage
`autocrop`, one per part), then (stage `combo-cut`) a segment
`tmp/seg-i.mp4` is cut at the part's floored frame with
`buildComboCutArgs`: the black-bar-adjusted crop (if any) then
scale/pad to the group's target size (`comboTarget` = the LARGEST clip's
adjusted crop-or-source size, by area - ties: list order - so the
biggest part keeps its own frame and every part lands in the same size;
same-aspect parts scale to fill it, different-aspect parts are centered
with letterbox/pillarbox padding), `fps=N`, `fade=in`/`fade=out` over
`comboFade(dur) = min(0.5s, dur/2)`, `setpts=PTS-STARTPTS`, libx264
ultrafast crf14 (segments must concat frame-accurate). Audio is per
part: source audio with matching `afade` in/out (48kHz AAC), a silent
`anullsrc` track when the part mutes audio, or none at all when the whole
group has no audio.

Then `buildConcatArgs` demuxer-concats the segments (a `concat.txt` list
of `file '...'` lines) into the final mp4 with the normal mp4 video
encoder (nvenc when available, else x264 slow) at the group's fps and
quality (first clip's), `+faststart`; the final encode is
duration-verified against `comboDuration` (sum of per-part durations)
with one retry (stage `mp4-encode`). Output file:
`Compilations/<note>-combined.mp4` - the combined file sits in the
`Compilations/` folder in the export dir (bare name from `combinedFileName`
in names.ts), never a `clipN-` name, so it can never collide with a part's
own mp4 (part #N owns `clipN-<note>.mp4` and exports alongside it). The
name is collision-safe across groups: `combinedBase` appends a `-x<hash>`
of the raw note whenever sanitizing changed the note, so two different
notes that sanitize alike ("a/b" and "a b") land on different files, and
re-exporting a subset of the same group lands on the same name.

### Preview tier (an ADDITION to the full file)

ONE short file per group that represents every part - each part
contributes its MIDDLE section (stage `mp4-share-cut`):
`comboShareSections` picks ~180s of content total (8-15s per part by
part count, a shorter part gives its whole length), cut from the part's
pre-cut segment at a fixed 30fps with its own 0.5s fade in/out and the
part's audio (source aac, a silent aac track, or none - uniform, so the
concat demuxer sees one stream). The sections are concat-demuxed straight
through the rung ladder (stage `mp4-share-rung`): re-encoded rung by rung
(top-down) at the fixed 30fps, longest edge scaled to one rung of
`comboShareRungs` (the full tier's own longest edge first, then
1080/768/512/256 - never upscaled, even-floored, deduped; a portrait
group scales the height), a quality-based encode (x264 crf20 / nvenc
**constqp** cq20 - this nvenc build has no `crf` rc value), 96k aac when
the group has audio, and the first file under the 48MB cap
(`COMBO_SHARE_MAX_MB`) wins: `Compilations/Preview/<note>-Preview.mp4`
(bare name from `previewFileName` in names.ts, same collision-safe base).
Unlike the gif/avif ladders this runs AFTER the full tier is on disk, so a
cap miss is a `job.warning` (no preview written) instead of a failed job.
No part splitting: the full tier stays one file, the preview stays one
file.

## Encoder choice

Probed once per kind and cached in-process (`once` in ffmpeg.ts):

- `nvencAvailable()` - a 320x180 testsrc probe-encode (320x180, not
  64x64: some drivers reject tiny frames even when nvenc works at real
  sizes).
- `avifEncoder()` - a 320x180 testsrc probe-encode into a `.avif`:
  `libsvtav1` preferred, `libaom-av1` fallback; null when neither works
  (AVIF jobs then fail with a clear error, MP4/GIF unaffected).
