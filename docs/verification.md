# Verification

When you need this: before shipping a change that touches exports,
jobs, routes, or the ingest flow - the manual end-to-end checks the
unit suite cannot cover.

Run the app against `bun run prod` (one server bundle, one store) -
see the dev-mode store gotcha in AGENTS.md.

## End-to-end export

- Load a video by path, mark in/out, draw a crop, export.
- Check the job output with ffprobe: duration within 1.5 frames of the
  requested range, expected fps, audio stream when expected, full-tier
  gif/avif at source resolution uncapped, the sharable mp4 with an
  audio stream unless Muted and its longest edge at maxEdge (or the
  crop's longest edge when smaller) within the size cap, avif codec
  `av1`, and - for a faded clip - the first and last frames faded to
  black on every tier.
- Confirm `GET /api/videos/<id>/file` answers 206 for a Range request.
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
