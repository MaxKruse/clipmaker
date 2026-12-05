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
  constant shared with the sharable check in `runner.ts`); one retry; a
  second miss becomes a `job.warning` (the file is kept).

## Animated tiers (never gif/avif-from-VOD)

One shared full-res intermediate mp4 is cut first at the clip's frame
(same floored start as the MP4, crop applied, at `anim.fps`, with the
clip's audio as aac 192k/48k - a silent source just has no audio
stream - and the clip's fade baked into the cut when it is on, so every
animated tier carries it) and feeds every animated tier. Its `-vf`
chain ends with `setpts=PTS-STARTPTS` (the pattern every builder that
re-times from a seeked source uses): a `-ss` fast seek can leave the
first decoded frame off the fps
grid (e.g. at 1/30s), and the AVIF muxer anchors BOTH the sequence and
its loop edit list to the first frame's pts - an off-grid start makes
it write one frame too many and a too-long elst, which glitches
looping in edit-list-respecting viewers. Each clip with
gif and/or avif selected produces:

- **full** tier per selected format: full resolution (crop size if
  cropped, else source size) at `anim.fps`, uncapped, at the export dir
  root;
- **sharable** tier: ONE mp4 per clip carrying the clip's audio
  (Twitter does not play AVIF, and the GIFs come out too big) - the
  intermediate's longest edge scaled to `anim.maxEdge` (`sharableCap`
  picks the axis, so a portrait crop scales the height), at `anim.fps`,
  capped at `anim.maxMB`, in `sharable/`. It is named like the clip's
  mp4 (`clipN[-note].mp4`), so
  the tier chip in the export modal is what tells the two apart.

### GIF (full tier)

Shared `palettegen` from the full-res cut (256 colors,
`stats_mode=full`); one stage-3 encode at full size, no cap, at
`gifSafeFps(anim.fps)` - GIF delays are whole centiseconds and
ffmpeg writes `round(100/fps)` of them: when that rounds the delay
DOWN (30fps -> 3.33cs -> 3cs) the gif plays FASTER than requested
(33.3fps, 0.9s instead of 1.0s), so the GIF tier snaps to the nearest
rate the format can hold (30 -> 25fps; rates ffmpeg already rounds up
- 15, 60 - or that divide evenly - 20, 25 - pass through unchanged).
The intermediate and AVIF tiers keep the exact `anim.fps`; the sharable
ladder steps fps down (x5/6) on lower rungs (its top rung uses it).

### AVIF (full tier)

One crf30 encode at full size, no cap.

### Sharable mp4

The quality rung ladder (`buildLadder`, the same ping-pong edge x fps
grid as before: each edge step - maxEdge x 1.0, .75, .625, .5, .375,
.25, even-floored, capped at the full tier's longest edge via
`sharableCap` and scaled on that axis so it never upscales - is tried at
anim.fps and then at 5/6 x anim.fps, deduped) is walked top-down: each
rung is the intermediate scaled to the rung's edge at the rung's fps,
encoded quality-based at crf20 (x264 slow, or nvenc **constqp** cq20 -
this nvenc build has no `crf` rc value) so a smaller rung is a smaller
file, the clip's audio copied from the intermediate (`-c:a copy`;
`-an` when Muted or the source has no audio), `+faststart`. The first
rung whose file is <= maxMB
wins; an emergency 0.1875-edge rung at the stepped fps is tried last; if
it still exceeds the cap the job fails. Duration verify uses the winning
rung's fps (sharable check = warn, not retry).

## Combined MP4 (compilations)

MP4 ONLY - a same-name group is ONE job producing ONE mp4 file, never
gif/avif. This job is IN ADDITION to the parts' individual exports,
which the export route always enqueues.

Per part (stage `combo-cut`), a segment `tmp/seg-i.mp4` is cut at the
part's floored frame with `buildComboCutArgs`: crop (if any) then
scale/pad to the group's target size (`comboTarget` = the LARGEST clip's
crop-or-source size, by area - ties: list order - so the biggest part
keeps its own frame and every part lands in the same size; same-aspect
parts scale to fill it, different-aspect parts are centered with
letterbox/pillarbox padding), `fps=N`, `fade=in`/`fade=out` over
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
