# clipmaker

A local web app for cutting clips out of your own videos. Load a video from
your disk (or upload a file), scrub it, mark in/out points, optionally crop
and rotate the frame (to level a tilted shot), mute the audio, pick a
quality and frame rate, and export each clip as an MP4 and/or an animated
pair (ONE GIF + ONE animated AVIF). Every export is exactly one file per
format: the MP4 stays under 512 MB, the GIF's longest edge stays under
1000 px, and the AVIF is full resolution. Solid black bars at a clip's
edges (letterbox or UI overlays are common in VODs) are detected and
cropped out automatically at export time - your crop settings are never
modified.

Everything runs on your machine: the video files never leave it, and
exports are encoded with your local `ffmpeg` (NVENC GPU encoding is
used automatically when available). Your clip lists are saved per
video as project files (`.data/clips.json`), and your default export
settings for new clips (`.data/defaults.json`) survive reloads and
restarts.

## At a glance

![](docs/screenshot-1-add.png)

Freshly loaded: the video plays on the left, the clip queue is on the
right. "Add clip" glows until you pick a starting point.

![](docs/screenshot-2-times.png)

Setting the times: the timeline below the player glows - drag on it to
mark the in and out points.

![](docs/screenshot-3-crop.png)

Optional crop: drag a rectangle over the frame, then grab the corner
handle to rotate it - straighten a tilted shot; the angle shows in the
crop chip.

![](docs/screenshot-4-main.png)

The finished clip: the crop is straightened (tilt it with the corner
handle, then straighten it back), sits over the frame, the timeline
holds the in/out range, and the clip (with its MP4/AVIF and crop chips)
is ready in the queue.

## How to run

Prerequisites:

- [Bun](https://bun.sh) on your PATH
- `ffmpeg` and `ffprobe` on your PATH (or set the `CLIPMAKER_FFMPEG` /
  `CLIPMAKER_FFPROBE` environment variables to their paths; a Chocolatey
  install location is also tried as a fallback)

```
bun install
bun run dev
```

Then open **http://localhost:10100**.

For the optimized version: `bun run prod` (builds, then starts - same
port).

## How to use it

1. **Load a video** - either type a local file path (recommended for big
   files: it is used in place, never copied) or upload a file (copied
   into `uploads/`). To import a batch of clips from a notes file in
   one go, see [Clips from a notes file](#clips-from-a-notes-file).
2. **Pick a range** - click the timeline to seek, drag on it to draw
   the in/out range (right-click the range to clear it), or press
   `I` (in) and `O` (out) at the playhead. Without a range, playback
   runs free; with a range set, playback loops it so you can preview
   the clip. Space toggles playback; `Shift` + arrow seeks one frame.
   Scroll on the timeline to zoom - 10 seconds at closest, the whole
   video at furthest; `Shift` + scroll or `Shift` + drag pans the
   view, and double-click (or the `fit` button) returns to the whole
   video. While dragging the range near a track edge, the view
   auto-scrolls, so you can carry a clip across the whole video. The
   video's committed clips show as thin bands on the track (hover one for
   its note and times); clicking a band previews that clip like clicking
   it in the queue.
   While you drag the in/out handles (or draw a new range), playback is
   temporarily paused so the frame under your pointer stays exactly
   where you put it; if it was playing, it resumes when you let go.
3. **Crop (optional)** - click and drag a rectangle over the video (a
   plain click plants a small crop at that point; with a crop already
   there, a click outside it keeps it). You can move it,
   resize it from any of the 8 handles, and lock the aspect ratio
   (16:9, 1:1, 9:16 for vertical/Shorts, 4:5, source). To straighten a tilted shot, grab the round
   handle just outside a corner and drag - the crop turns about its
   center and is exported level (no black corners). Clicking the video
   never starts playback - use the
   Play button or `space`.
   A thin scrub bar sits directly under the video: click or drag it
   to jump anywhere; the active in/out range shows as a band.
4. **Tune the export** - per clip: note, formats (MP4 and/or Animated -
   new and imported clips default to both; Animated is ONE GIF + ONE
   animated AVIF, always exported together), audio on/off, an optional
   0.5s fade in/out (off by default; the mp4's audio fades with the
   video, and on clips shorter than 1s each fade is clamped to half the
   clip), frame rate (MP4: 25/30/60, default 60; Animated: 15/20/25/30/60,
   default 30), and MP4 quality (matched to the source by default, or a
   manual bitrate - the file stays under 512 MB either way; a longer
   clip is re-encoded at a lower bitrate until it fits). The GIF is
   capped at 1000 px on its longest edge (never upscaled), the AVIF is
   full resolution. AVIF encodes are slow, so a clip that includes them
   warns in yellow once it is longer than 45 seconds and in red above
   60 seconds. The **Settings** page (the Settings button in the top
   bar) sets these options once for all new and imported clips
   (persisted in `.data/defaults.json`); existing clips always keep
   their own settings.
5. **"Add clip"** starts a clip: it is created right away (at the
   playhead if you have not marked a range yet) and selected, and the
   app guides you - the timeline glows so you can set the exact times,
   then the player glows if you want a crop. Every change updates the
   selected clip in place, and everything is saved automatically, so
   your clips are there after a reload. Selecting an existing clip
   edits it the same way. You can queue several clips from one video
   and export them all at once. Every row has an **export** button that
   exports just that clip (skipping the plan), and deleting a clip asks
   for confirmation first.
6. **Export** - clicking "Export" first opens an export plan: your
   clips as a card list with a checkbox each (all ticked by default), a
   select-all, and a **"compilations"** pane with a checkbox on every
   group of clips that share the same note (part count and total length
   per group, plus a "combine all groups" box). Every ticked clip is
   exported individually; each ticked group ADDS one combined MP4 on
   top of its parts - its selected clips merged with a 0.5s fade in and
   out per part, named `Compilations/<note>-combined.mp4` (in its own
   `Compilations/` folder; combined files are MP4 only, no GIF/AVIF, and
   a group needs 2+ selected clips). Every combined file also gets a
   preview copy (`Compilations/Preview/<note>-Preview.mp4`): one short
   file that shows a bit of every part - each part contributes its
   middle (about 3 minutes of content total, 8-15s per part) with a
   fade in and out, re-encoded at a fixed 30fps with the longest edge
   starting at full resolution and stepping down 1080, 768, 512, or 256
   (the first size that fits under 48MB), small enough to send over
   chat no matter how long the combined file is. The footer shows how many
   clips and how many exports the plan produces. Unticked clips are
   skipped. "Start export" closes the plan and starts the jobs;
   several jobs run in parallel (two at a time by default, raise it
   with the CLIPMAKER_CONCURRENCY env var).
   A front-and-center export view opens: an overall progress bar plus a
   progress bar and stage text per clip (e.g. `gif: 1000p25` or
   `preview: 720p30 (1/2)`), and download links for every finished file. While it is
   working you can minimize it to a small pill in the bottom-right
   corner ("show" reopens it); when everything is done it stays open
   with the outputs until you close it. Any queued or running row has a
   cancel button: it stops just that job (kills its ffmpeg process and
   deletes its temp files) and marks it `cancelled by user`, leaving
   the rest of the batch to finish. A failed row (anything except a
   user cancel) has a **retry** button: it re-exports the clip snapshot
   that job had, at the same queue position (a failed compilation
   re-exports its parts and the combined file). Each row's files sit
   next to an **open folder** button that reveals the video's
   export folder in your file manager. Files are also written to
   `out/<video-id>/` on disk: the mp4 at the folder root, GIFs in
   `out/<video-id>/gif/`, AVIFs in `out/<video-id>/avif/`, combined
   files in `out/<video-id>/Compilations/`, and their previews in
   `out/<video-id>/Compilations/Preview/`. When the video's file name carries a
   broadcast date (e.g. a Twitch download named
   `twitch_user_2026-11-19 07-03-30_...`), the video id starts with it
   (`2026-11-19_ab12cd34`) so the folders sort chronologically, and
   the export files sit in a subfolder of just that date
   (`out/<video-id>/2026-11-19/`). In/out points keep their sub-second
   precision (shown to the millisecond in the clip list and timeline),
   and the exported clip starts on the exact frame at the in-point.
   For extra debugging, the **Terminal** button in the top bar opens
   the server's log as a terminal - every ffmpeg command that ran,
   black-bar detections, cap retries, warnings and errors, filterable
   by source (every export row has a **log** button that opens it
   filtered to that job); the log lives in `.data/logs.log` and
   survives restarts.

Clicking a clip in the list jumps the player to that clip's start and
selects it as a preview, and the timeline zooms in around the clip
(5 seconds of margin on each side) so you can fine-tune its in/out
points on the track. Click on empty space, press `Esc`, or use the
back button in the transport row to return to where you were and
deselect the clip.

**Resizing the layout** - on wide screens, drag the thin grip between
two panels (player / timeline / filmstrip, left / right column,
options / clip list) to make them bigger or smaller; double-click a
grip to put that panel back to its natural size. Your arrangement is
remembered across reloads.

Keyboard: `space` play/pause, `I`/`O` in/out, `left`/`right` seek,
`shift` + `left`/`right` = one frame, `esc` back from a clip preview (deselects it).
The arrow keys still seek the video even when a button (e.g. a format
pill) has focus.

## Clips from a notes file

If you keep notes about what to clip, you can import them in one go:

1. Load the video the notes are about and keep it active.
2. In the video loader, click **"Clips (.txt)"** and pick your notes
   file.

File format - one clip per line:

```txt
# my-vod-2026-10-21.mp4
14:47 - 15:22 Funny
20:42 - 20:58 Cute Cat

1:01:41 - 1:02:54 Cat falls off the couch
```

- Times are `m:ss` or `h:mm:ss` (plain seconds also work).
- The text after the end time becomes the clip's note (optional).
- A `# header` line starts a section for a different video. When a file
  has several sections, only the one whose header contains the active
  video's file name is imported; when none matches, nothing is imported
  and the mismatch is reported instead.
- Blank lines are ignored and unparseable lines are skipped. Ranges are
  clamped to the video's length.

Imported clips get the default settings (MP4 + AVIF, audio on, MP4 at
60 fps, GIF/AVIF at 30 fps - configurable in the **Settings** page in
the top bar) and can be adjusted individually in the queue before
export.

The other direction is automatic: every time your clip list is saved,
clipmaker writes `out/<video-id>/timestamps.txt` - one
`<start> - <end> <note>` line per clip, sub-second timestamps included
- in exactly this format. It is also re-established whenever an export
job for the video finishes, so deleting the export folder (or just the
file) and re-exporting brings it back. Copy it into your notes file
(or merge it into a multi-video one) and it imports cleanly again.
The file is deleted when the clip list becomes empty.

## Ingest folder for huge files

Browser uploads of very large files are slow. The third way to load a
video: drop a file into an ingest folder and refresh the page.

1. Create an `ingest/` folder in the project root (or point
   `CLIPMAKER_INGEST_DIR` at any folder you like, e.g. a mount).
2. Copy a video into it - even while it is still copying.
3. Navigate to the page (or refresh it).

On every page load, clipmaker probes each file in the folder and moves
the good ones into `uploads/`, loading them as videos. A freshly
ingested video becomes the active one, and a one-line report in the
top bar (next to the video button) says what happened:

- **still writing** - the file is still being written (or still locked
  by the copy in progress), or it could not be probed yet (a file
  mid-write probes as garbage); it is picked up on the next refresh.
- **ingest failed** - the file could not be probed after three
  consecutive refreshes. It is moved to `ingest/failed/` with a `.err`
  file next to it that explains why.

Note: ingested files are *moved*, not copied, and are treated like
uploads - removing the video from the app deletes its export files, and
for uploaded/ingested videos also the file itself from disk. If the
original must stay in place, use "Add by path" instead.

## Limitations

- Exports run a few at a time (two in parallel by default); the rest
  queue in order.
- Exports are always re-encoded (no stream-copy), so even "source"
  quality takes a moment; NVENC makes this fast on supported GPUs.
- Uploaded files are copied into `uploads/`; for very large files prefer
  the local-path option (references the file in place) or the ingest
  folder (moves the file into `uploads/`).
- The app assumes it runs on the same machine as the videos (it cannot
  reach paths on other hosts).
- GIFs are built in three stages (cut, palette, encode) and capped at
  1000 px on the longest edge, but they can still get large (a 10s
  1000px GIF is easily tens of MB).
- The MP4 is capped at 512 MB: an encode that lands over the cap is
  re-encoded at a lower bitrate automatically until it fits, and the
  job fails with an error if it cannot fit even at the 250 kbit floor -
  shorten the clip then. The Mute toggle (or a source without audio)
  leaves it silent.
- Solid black bars at a clip's edges (top/bottom/left/right) are
  detected per clip at export time (one decode-only pass over the
  clip's range) and cropped out of the export on the fly. Tilted crops
  are skipped, and a crop is never shrunk below the app's 16 px minimum.
- Animated AVIF needs an ffmpeg with an AV1 encoder (`libsvtav1` is
  preferred, `libaom-av1` is the fallback); without one the animated
  export fails with a clear error after its GIF is on disk (MP4 exports
  are unaffected). AVIF encodes are slower than GIFs but far smaller at
  the same quality.
- The preview copy of a combined file is not the finished file shrunk -
  it is a condensed cut: every part contributes its middle section
  (about 3 minutes of content total, 8-15s per part), re-encoded at a
  fixed 30fps with the longest edge starting at full resolution and
  stepping down 1080, 768, 512, or 256 (never upscaled, 48MB cap, audio
  at 96k). When even the smallest size exceeds the cap, the full file
  is kept and the job shows a warning instead of failing. The combined
  file itself is always one file, no matter how long.
- Session data (loaded videos, clip lists, job history, new-clip
  defaults) lives in `.data/`; running jobs are not resumable after a
  server restart.
- The web UI needs a browser with `fetch` streaming for uploads; it is
  tested in Chromium.

## Getting help

- Check the browser console and the terminal running the dev server for
  errors.
- `bun test` runs the unit test suite; `bunx tsc --noEmit` typechecks.
- Job errors and warnings are shown in the export view (e.g. an mp4
  that could not be shrunk under the 512 MB cap).
- File issues to the repo's issue tracker.
