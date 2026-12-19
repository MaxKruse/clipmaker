# Verification

When you need this: before shipping a change that touches exports,
jobs, routes, or the ingest flow - the manual end-to-end checks the
unit suite cannot cover.

Run the app against `bun run prod` (one server bundle, one store) -
see the dev-mode store gotcha in AGENTS.md.

## End-to-end export

- Load a video by path, mark in/out, draw a crop, export.
- Check the job output with ffprobe: duration within 1.5 frames of the
  requested range, expected fps, audio stream when expected (the mp4
  only - gif/avif carry none), the mp4 ONE file under 512 MB at the
  export dir root, the gif in `gif/` with its longest edge <= 1000 px
  at the gif-safe fps, the avif in `avif/` at the cut's full resolution
  with codec `av1`, and - for a faded clip - the first and last frames
  faded to black on every tier.
- A clip from a source with solid black bars exports WITHOUT the bars
  (e.g. the sleepylulu VOD's 6px top+bottom bands -> a 1920x1068 frame)
  while the stored clip crop stays unchanged; a clip with no bars keeps
  its frame.
- Confirm `GET /api/videos/<id>/file` answers 206 for a Range request.
- The terminal log (top-bar `Terminal`, or `GET /api/logs`) shows the
  job's walk: queued, the stage lines, the black-bar detection result
  (or its absence), every ffmpeg command, cap/duration retries,
  warnings, and the done/error line with output sizes; `?src=job:<id>`
  filters to that job alone.
- A combined export writes `Compilations/<note>-combined.mp4` (one
  file, all parts, 0.5s fades) plus
  `Compilations/Preview/<note>-Preview.mp4` (30fps, the
  middle-sections file - ~180s of content from 8-15s middles per part,
  longest edge at the first fitting rung starting at the full
  resolution, under 48MB, one file no matter how long the full tier
  is).
- `out/<videoId>/timestamps.txt` exists after a save AND comes back
  after deleting the export folder and re-exporting.

## Ingest

- Drop a file into `ingest/` and refresh - it is moved into
  `uploads/<videoId>/`, registered (banner + auto-selected).
- A file still being written reports pending and ingests on the next
  refresh.
- An unproberable file is left in place and retried on the next
  refresh, and only after three consecutive failed sweeps lands in
  `ingest/failed/` with a `.err` sidecar.
- Deleting a source file outside the app and refreshing drops the
  session AND its `thumbs/<videoId>/` cache dir (the `out/` dir stays -
  user data).
