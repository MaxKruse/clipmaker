# AGENTS.md - clipmaker

Technical documentation for agents working on this codebase. User-facing
docs live in README.md; keep the two in sync when behavior changes.

**UI changes require a README screenshot reshoot.** The README's "At a
glance" section shows the use-case flow with the example cat video
(`docs/screenshot-1-add.png` ... `docs/screenshot-4-main.png`). When a
change alters the rendered interface (layout, components, labels,
colors), reshoot all four screenshots with the same cat video and
replace the PNGs, so the examples keep matching the live UI.

**The example video lives in `docs/example/cat-lapping.webm`**
(gitignored, 1280x720, 23.7s, ~10.4 MB) and is ALWAYS reused for
reshoots - register it by path (`POST /api/videos`), remove it
(`DELETE /api/videos/<id>`) when done. Never store scratch copies in
`.tmp/`: the store's `sweepTmp` wipes everything under it on every
server init (an HMR module reload counts). If the file is missing,
restore it with:
`curl -sL -A "clipmaker-docs/1.0" -o docs/example/cat-lapping.webm "https://web.archive.org/web/20181001004442id_/https://upload.wikimedia.org/wikipedia/commons/a/ac/Cat_lapping_water_off_ground_in_slow_motion.gk.webm"`

## What it is

A local web app that cuts clips from local videos and exports them as
MP4 - ONE file per clip, under 512 MB - and/or animated: ONE GIF (longest
edge <= 1000 px) and ONE animated AVIF, each in its own subfolder. Solid
black bars at a clip's edges are cropped out on the fly at export time,
and same-note clips can be combined into compilations. Next.js 15 App
Router, React 19, TypeScript, Tailwind v4 (hand-rolled UI, no component
library). All
ffmpeg work runs server-side; the browser only handles UI and download
links.

## Read before writing code

- **docs/api.md** - in full, before touching any route under
  `src/app/api/` or anything that shapes request/response JSON.
- **docs/export-recipes.md** - in full, before touching `src/lib/args.ts`,
  `runner.ts`, `ladder.ts`, `combine.ts`, `crop.ts`, or the export naming
  in `names.ts`.
- **docs/ui-conventions.md** - in full, before touching `src/app/page.tsx`
  or anything under `src/components/`.
- **docs/verification.md** - before running the end-to-end or ingest
  verification steps.

## Architecture

The code is layered so that everything testable is pure.

The layout, one line each - the per-file detail is in the docs above and
the easy-to-get-wrong facts are the invariants and gotchas below (every
sole-home rule - the export-dir path, the runner as the only
export-job ffmpeg spawner, `jobs.ts` purity - is stated there, not
here): `src/lib/*.ts` is one pure module per concern (the testable
logic, unit-tested in `test/*.test.ts`; the server-only ones say so in
the gotchas), `src/app/api/**` is thin routes over store/runner,
`src/components/**` is presentational "use client" UI, and
`src/app/page.tsx` owns the page state.

Key invariants:

- **`args.ts` builders are locked by their unit tests.** Changing the
  order or content of the generated ffmpeg arguments without updating
  `test/args.test.ts` breaks the suite. The tests pin the exact recipes.
- **One export batch = one createdAt stamp.** The export route stamps
  every job of one request with a single timestamp; `sortJobs` (jobs.ts)
  relies on stable tie order so a batch renders in clip order, and a
  newer batch renders above older ones.
- **The runner is the only place that spawns ffmpeg for export jobs.**
  Routes and components never build ffmpeg commands; the one exception
  is filmstrip thumbnails, which spawn single-frame encodes directly in
  lib/filmstrip.ts (their argv is inline, not an args.ts builder).
- **Crops are stored in source pixels** (`CropBox {x,y,w,h,angle}`, x/y/w/h
  even, min 16px, clamped to the frame). `x,y` are the axis-aligned base
  box; `angle` (degrees, 0 = axis-aligned, positive = clockwise, clamped
  to +/-45) is the crop's rotation about its center. The UI converts
  between screen px and source px via the measured frame rect and a
  `toLocal` (pointer rotated into the crop's own frame); every stored
  and exported crop goes through `normalizeCrop` via `toClip`, so a
  stale UI crop can never produce an invalid filter.
- **A tilted crop is straightened on export, not exported tilted.** The
  output is the crop's content at 0 degrees, sized `w x h`, with no black
  corners; `normalizeCrop` keeps the crop's EVENED bounding box inside
  the frame before the filter chain runs. The full rule (evened-box fit,
  sub-minimum crops on tiny frames, parity slack) is in
  docs/export-recipes.md and pinned by test/crop.test.ts.
- **The terminal log has one home and one rule**: `logstore.ts`
  appends JSONL lines to `.data/logs.log` (capped at 512 KB, oldest
  lines dropped) and every reader goes through `readLogs`. It is
  disk-backed on purpose: dev mode gives each API route its own module
  registry, and an in-memory log would be per-route (and would not
  survive the restart a post-mortem usually follows). Client code may
  import the `LogLine` TYPE only - the module is server-only like
  `jobFiles.ts`. Sources: `server`, `ffmpeg`, `ingest`,
  `filmstrip:<videoId>`, `job:<jobId>`; `GET /api/logs?src=` filters a
  source and everything below it.
- **Progress events use `-progress pipe:1`**; only `runProgress` in
  ffmpeg.ts parses it (`run` does not) and it reports a 0..1 FRACTION
  (the UI multiplies by 100). It reads ONLY `out_time_us`: ffmpeg's
  `out_time_ms` field is ALSO microseconds - parsing it as ms pins the
  bar at the 0.99 clamp for the whole stage. Every builder that feeds
  `runProgress` must carry `-progress pipe:1` (all of args.ts does).
- **The export-dir path rule has exactly one home**: `exportDir` /
  `outputPath` (jobFiles.ts) - dated ids get a subfolder of just that
  date under the video folder. The runner, the download route, and
  `outputsGone` all resolve through it. `timestamps.txt` is NOT in that
  folder: it always sits at the video root, rewritten by the clips PUT
  route on every save AND by the runner after every done job
  (`saveTimestampsMirror`, best-effort).
- **Duration checks share one tolerance**: `DURATION_TOLERANCE_FRAMES`
  (1.5 frames of the OUTPUT fps) in runner.ts, used by the mp4/combined
  checks (miss = one retry) and the preview check (miss = warning).
- **Black bars are cropped at export time, not stored.** Every export
  runs one decode-only cropdetect pass over the clip's own range (and one
  per combined part); the solid black borders the median frame reports
  are cropped out of the EXPORT's crop on the fly (lib/blackbar.ts) -
  the stored clip crop never changes. Tilted crops skip the pass; a
  detection leaving under half the frame is ignored.
- **Job stages are structured, not free strings.** The runner builds
  `JobStage` objects (stages.ts); the export modal renders them through
  `stageText`, whose wording is pinned by `test/stages.test.ts`.
  jobs.json rows with a legacy string stage migrate to null on load
  (store.ts:loadJobs).

## Data model

Field-level detail lives in `src/lib/types.ts` (self-documenting); the
cross-file semantics that must not be lost:

- `VideoInfo.id` comes from `newVideoId(basename)` (lib/vodDate.ts):
  `<date>_<random>` when the source file name carries a broadcast date,
  plain `<random>` otherwise; the date comes back out via
  `dateFromVideoId`. Videos registered before that stay on their legacy
  random id and flat layout. `uploaded` marks files copied into
  `uploads/` (safe to delete).
- `ClipSpec.formats` is `"mp4"` and/or `"animated"` (gif + avif are ONE
  option, always together); `ClipSpec.anim { fps }` drives the animated
  tier's shared intermediate and both of its outputs. `fade` (default
  false) fades both edges of every tier. Legacy `gif`/`avif` format
  entries and the old `anim.maxMB`/`anim.maxEdge` knobs migrate/are
  dropped by `toClip`/`toDefaults` on read. New and imported clips are
  created by `defaultClip(note, defaults)` from the persisted
  `ClipDefaults` (`.data/defaults.json`, validated by `toDefaults`);
  existing clips keep their own settings.
- `Job.clips` (present only on combined jobs) is the same-name group;
  the job produces ONE mp4 compilation, `clip` = the group's first
  member (with `formats` forced to `["mp4"]` for display). `clipNo` is
  the 1-based queue position of that first member. `status` is
  queued/running/done/error; `stage` is the structured `JobStage` while
  running, null when settled (including on error). `outputs` entries
  are `{ kind, name, size, tier? }` under the video's export dir; for
  dated videos `name` may be relative (`gif/...`, `avif/...`,
  `Compilations/...`, `Compilations/Preview/...`, plus legacy
  `sharable/...`); `tier` is carried by combined jobs (full/preview) and
  legacy rows only - single-clip jobs carry one file per format and no
  tier.

## Disk layout (all gitignored, created lazily)

- `.data/` - persisted session state: videos.json, jobs.json, clips.json,
  defaults.json (each self-heals on load through its validator), plus
  logs.log - the terminal log (append-only, capped, oldest lines
  dropped; survives restarts, never self-heals into the JSON files).
- `uploads/<videoId>/<name>` - uploaded files.
- `ingest/` - drop folder for huge files (user-created, relocatable via
  `CLIPMAKER_INGEST_DIR`); the next page load sweeps it. Behavior: see
  the gotchas and docs/api.md.
- `out/<videoId>/...` - per-video export dir. The dated-subfolder rule
  lives ONLY in `exportDir`/`outputPath` (jobFiles.ts): dated ids put
  every export under `out/<videoId>/<date>/` (the mp4 at the folder
  root, plus `gif/`, `avif/`, `Compilations/`, `Compilations/Preview/`);
  undated and legacy videos keep the flat layout. `timestamps.txt`
  (clips mirror) ALWAYS sits at the video root, rewritten on every clip
  save and after every done export job.
- `thumbs/<videoId>/` - filmstrip JPEG cache: deleted with the video
  (DELETE route) or swept as an orphan on the next page load.
- `.tmp/<jobId>/` - per-job temp files, deleted in a `finally`; swept
  on every server init (`sweepTmp`).

## Export recipes

Full narrative and the exact argument recipes in
**docs/export-recipes.md** (must-read, see above). Constraints that
must stay visible at load time:

- The "animated" option produces ONE gif (longest edge <= `GIF_MAX_EDGE`,
  1000 px, `edgeCap` - never upscaled) in `gif/` and ONE full-res avif
  in `avif/`: one file per format, no sharable copy. One shared
  full-res VIDEO-ONLY intermediate feeds both; the clip's fade is baked
  into that cut; the intermediate and AVIF keep the exact `anim.fps`;
  only the GIF tier snaps (`gifSafeFps`).
- The mp4 tier is ONE file under `MP4_MAX_MB` (512 MB): an over-cap
  encode re-encodes at the bitrate the measured size implies (`capKbit`
  in bitrate.ts), up to three passes.
- Every cut (single clips and each combined part) first runs one
  decode-only cropdetect pass; the median frame's solid black borders
  are cropped out of the export's crop on the fly (lib/blackbar.ts).
- Combined exports ADD ONE compilation per same-note group (2+ parts)
  on top of the parts' individual exports, plus a middle-sections
  preview; a preview cap miss is a warning, never a failure.
- Compilation and preview names are collision-safe: `combinedBase`
  hashes the raw note whenever sanitizing changed it.
- Encoder choice is probed once per kind and cached in-process
  (`nvencAvailable`, `avifEncoder`: libsvtav1 preferred, libaom-av1
  fallback; null = AVIF jobs fail cleanly).

## API

Full endpoint reference: **docs/api.md** (must-read, see above). The
cross-cutting rules that must not be lost live in the invariants and
gotchas: `GET /api/videos` is the ONLY ingest trigger, the export-dir
path rule has exactly one home, and job settling (cancel, retry queue
positions, warning accumulation) is centralized in the runner and
jobs.ts.

## Frontend conventions

The full per-component tour and the sharp rules live in
**docs/ui-conventions.md** (must-read, see above) - that doc is their
single home. The two rules that span both files and must not be lost
here: `page.tsx` owns all state (components are presentational), and
`jobs.ts` must stay client-safe (see the gotchas).

## Gotchas

- **`jobs.ts` is imported by client components** (page, ExportModal,
  ExportPill) and must never gain a runtime `node:` import - `next build`
  fails with `UnhandledSchemeError` (dev mode does not catch it).
  Server-only job helpers live in `jobFiles.ts` (which also may not be
  imported by client code).
- **typescript is pinned to ^5.9** - TS 7 breaks Next 15's config
  transpile. Do not bump it.
- **Ingest "still writing" has two triggers**: a size change during the
  probe, or the rename failing with EBUSY/EPERM/EACCES
  (`classifyMoveFailure`) because the writer still owns the file. The
  size check alone misses write stalls, so the errno class is the
  backstop - both report the file as pending, not rejected.
- **`CLIPMAKER_INGEST_DIR` may point at another volume** (a mount): the
  sweep falls back to copy+unlink when rename hits EXDEV.
- **The ingest sweep runs inside `GET /api/videos`** - a page load is the
  ingest trigger by contract. Drops after a load wait for the next
  navigation/refresh; the sweep is single-flight, so concurrent loads
  share one run.
- ffmpeg/ffprobe discovery order: `CLIPMAKER_FFMPEG`/`CLIPMAKER_FFPROBE`
  env vars > PATH > `C:\ProgramData\chocolatey\bin`. The probe is
  spawnSync `-version`, cached in-process; `findBin` must keep working
  when the binary is absent (routes return a clean error, no crash).
- **The store self-heals stale rows on load, and rewrites the JSON
  files when it drops or migrates anything.** On load: video sessions
  whose source file is gone are dropped, done jobs whose output files
  were deleted by hand (`outputsGone` in lib/jobFiles.ts) are dropped,
  jobs whose video no longer exists are dropped, running/queued jobs
  become errored ("server restarted before the job finished"), and clip
  lists for videos that no longer exist are dropped. Each of the
  `.data` JSON files is rewritten whenever a row is dropped/migrated,
  so the disk matches the in-memory sessions. `store.updateJob` no-ops
  for a job whose video is gone. Temp files in `.tmp/` of a dead job are
  orphaned and can be removed; legacy jobs.json rows with a string
  `stage` migrate to null.
- **Self-heal never deletes `out/<videoId>/`.** A dropped session's
  export files are FINISHED EXPORTS (user data, potentially GBs): only
  the user's own DELETE removes them. The filmstrip cache IS pure
  cache, so `GET /api/videos` sweeps orphaned `thumbs/<videoId>/` dirs
  via `removeOrphanedThumbs`. Do not "help" by deleting out/ on
  self-heal.
- The MP4 stage encodes directly into `out/<videoId>/` (not a temp
  file), so a job that is cancelled or errors mid-MP4-encode leaves a
  partial `.mp4` behind in `out/` (it is not in the job's `outputs`).
  GIF/AVIF/preview stages only write to `out/` after the whole tier
  succeeds, so they are clean.
- Uploads stream straight from `req.body` (Web stream reader) into the
  destination file with `once(ws, "drain")` backpressure - do not buffer
  the body in memory.
- On Windows, never create `nul` files (reserved name); redirect command
  output to real temp files.
- The dev server runs natively on :10100 (not Docker) because it needs
  local video paths and the local NVENC GPU. Long-lived processes must
  be killed by PID, never by image name. The optimized version is
  `bun run prod` (`next build` then `next start`, same :10100 port).
- **In dev mode, each API route's first lazy compile re-initializes the
  store and runner modules** (one module registry per route): an export
  enqueued via `/api/export` runs to completion and writes its files,
  but `/api/jobs` serves its own registry's store, which healed the
  still-running jobs as "server restarted before the job finished".
  Export e2e verification must run against `bun run prod` (one server
  bundle, one store), where jobs poll live.

## Verification

- `bun test` - unit tests over the pure libs (times, bitrate, avif,
  ladder, names, vodDate, crop, combine, args, clipsTxt, clips, types,
  jobs, stages, exportView, clipSession, layout, filmstrip, math,
  dialogStack, ingest, range, jobFiles, blackbar, ffmpeg's once).
- `bunx tsc --noEmit` - typecheck.
- **docs/verification.md** - the end-to-end export and ingest
  verification procedures (run them against `bun run prod`: see the
  dev-mode store gotcha above).
