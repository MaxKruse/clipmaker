/**
 * The pipeline stage of a running export job. Structured (not a free
 * string) so the runner builds it exhaustively; `stageText` renders the
 * user-facing wording for the export modal. Persisted in jobs.json as
 * the object; legacy string stages predate this and migrate to null.
 */
export type JobStage =
  | { id: "starting" }
  | { id: "autocrop" }
  | { id: "combo-cut"; index: number; total: number }
  | { id: "mp4-encode"; encoder: string; kbit: number; fps: number }
  | { id: "mp4-retry" }
  | { id: "mp4-shrink"; kbit: number }
  | { id: "mp4-share-cut"; index: number; total: number }
  | { id: "mp4-share-rung"; edge: number; fps: number; index: number; total: number }
  | { id: "anim-cut" }
  | { id: "gif-palette" }
  | { id: "gif-encode"; edge: number; fps: number }
  | { id: "avif-encode"; encoder: string; crf: number };

export function stageText(s: JobStage): string {
  switch (s.id) {
    case "starting":
      return "starting";
    case "autocrop":
      return "auto-crop: black bars";
    case "combo-cut":
      return `combine: part ${s.index}/${s.total}`;
    case "mp4-encode":
      return `mp4 ${s.encoder} ${s.kbit}k ${s.fps}fps`;
    case "mp4-retry":
      return "mp4 retry";
    case "mp4-shrink":
      return `mp4 shrink ${s.kbit}k`;
    case "mp4-share-cut":
      return `preview: part ${s.index}/${s.total}`;
    case "mp4-share-rung":
      return `preview: ${s.edge}p${s.fps} (${s.index}/${s.total})`;
    case "anim-cut":
      return "anim: cut (full-res)";
    case "gif-palette":
      return "gif: palette";
    case "gif-encode":
      return `gif: ${s.edge}p${s.fps}`;
    case "avif-encode":
      return `avif: ${s.encoder} crf${s.crf}`;
  }
}
