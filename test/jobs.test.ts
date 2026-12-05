import { describe, expect, test } from "bun:test";
import { appendWarning, batchTimeLabel, findOutput, groupBatches, isActiveJob, jobCounts, resolveClipNo, retryRequest, resolveTier, sortJobs } from "../src/lib/jobs";
import { defaultClip, type Job, type JobOutput } from "../src/lib/types";

const job = (id: string, clipNo: number, createdAt: number): Job => ({
  id,
  videoId: "v1",
  clip: { ...defaultClip(), id: "c-" + id },
  clipNo,
  status: "queued",
  stage: null,
  pct: 0,
  outputs: [],
  createdAt,
});

const out = (kind: JobOutput["kind"], name: string, tier?: JobOutput["tier"]): JobOutput => ({
  kind,
  name,
  size: 1,
  tier,
});

describe("sortJobs", () => {
  test("one batch renders in clip order, top to bottom", () => {
    // One export request stamps every job with the same createdAt.
    const a = job("a", 1, 1000);
    const b = job("b", 2, 1000);
    const c = job("c", 3, 1000);
    expect(sortJobs([a, b, c]).map((j) => j.id)).toEqual(["a", "b", "c"]);
  });

  test("the newest batch comes first, batches keep their clip order", () => {
    const a1 = job("a1", 1, 1000);
    const a2 = job("a2", 2, 1000);
    const a3 = job("a3", 3, 1000);
    const b1 = job("b1", 1, 2000);
    const b2 = job("b2", 2, 2000);
    expect(sortJobs([a1, a2, a3, b1, b2]).map((j) => j.id)).toEqual([
      "b1",
      "b2",
      "a1",
      "a2",
      "a3",
    ]);
  });

  test("does not mutate the input array", () => {
    const a1 = job("a1", 1, 1000);
    const b1 = job("b1", 1, 2000);
    const input = [a1, b1];
    sortJobs(input);
    expect(input.map((j) => j.id)).toEqual(["a1", "b1"]);
  });
});

describe("findOutput", () => {
  const outs = [
    out("gif", "clip1-note.gif", "full"),
    out("gif", "sharable/clip1-note-1024.gif", "sharable"),
  ];

  test("picks the requested tier, not the first output of the kind", () => {
    expect(findOutput(outs, "gif", "sharable")?.name).toBe("sharable/clip1-note-1024.gif");
    expect(findOutput(outs, "gif", "full")?.name).toBe("clip1-note.gif");
  });

  test("an unknown tier matches nothing", () => {
    expect(findOutput(outs, "gif", "nope")).toBeUndefined();
  });

  test("a link without a tier keeps the first match (legacy links)", () => {
    expect(findOutput(outs, "gif")?.name).toBe("clip1-note.gif");
  });

  test("legacy rows infer the tier from the sharable path", () => {
    const legacy = [out("gif", "clip1.gif"), out("gif", "sharable/clip1-512.gif")];
    expect(resolveTier(legacy[0])).toBe("full");
    expect(resolveTier(legacy[1])).toBe("sharable");
    expect(findOutput(legacy, "gif", "sharable")?.name).toBe("sharable/clip1-512.gif");
  });
});

describe("sortJobs tie-break", () => {
  test("equal timestamps order by clip number", () => {
    const c3 = job("c", 3, 1000);
    const c2 = job("b", 2, 1000);
    const c1 = job("a", 1, 1000);
    expect(sortJobs([c3, c2, c1]).map((j) => j.id)).toEqual(["a", "b", "c"]);
  });
});

describe("jobCounts", () => {
  const withStatus = (id: string, status: Job["status"]): Job => ({ ...job(id, 1, 0), status });

  test("splits active, done, and failed", () => {
    expect(jobCounts([])).toEqual({ active: 0, done: 0, failed: 0 });
    expect(
      jobCounts([
        withStatus("q", "queued"),
        withStatus("r", "running"),
        withStatus("d", "done"),
        withStatus("e", "error"),
      ]),
    ).toEqual({ active: 2, done: 1, failed: 1 });
  });

  test("queued and running are active, settled are not", () => {
    expect(isActiveJob(withStatus("q", "queued"))).toBe(true);
    expect(isActiveJob(withStatus("r", "running"))).toBe(true);
    expect(isActiveJob(withStatus("d", "done"))).toBe(false);
    expect(isActiveJob(withStatus("e", "error"))).toBe(false);
  });
});

describe("groupBatches", () => {
  test("splits display-ordered jobs into export batches by createdAt", () => {
    const b = 2000, a = 1000;
    const jobs = sortJobs([job("3", 1, a), job("1", 2, b), job("2", 1, b)]);
    const groups = groupBatches(jobs);
    expect(groups.length).toBe(2);
    expect(groups[0].map((j) => j.id)).toEqual(["2", "1"]);
    expect(groups[1].map((j) => j.id)).toEqual(["3"]);
  });

  test("a single run yields one batch in clip order", () => {
    const jobs = sortJobs([job("2", 2, 5), job("1", 1, 5)]);
    const groups = groupBatches(jobs);
    expect(groups.length).toBe(1);
    expect(groups[0].map((j) => j.id)).toEqual(["1", "2"]);
  });

  test("empty list yields no batches", () => {
    expect(groupBatches([])).toEqual([]);
  });
});

describe("batchTimeLabel", () => {
  test("formats createdAt as zero-padded HH:MM:SS", () => {
    expect(batchTimeLabel(1731000000000)).toMatch(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/);
  });
});

describe("retryRequest", () => {
  test("a single-clip job re-exports its clip snapshot at the same queue position", () => {
    const j = job("j1", 3, 1);
    j.clip.note = "funny";
    expect(retryRequest(j)).toEqual({
      clips: [j.clip],
      nos: [3],
      combine: [],
    });
  });

  test("a combined job re-exports the group's parts and its combine key", () => {
    const j = job("j2", 1, 1);
    const parts = [
      { ...defaultClip("Highlight"), id: "p1" },
      { ...defaultClip("  highlight "), id: "p2" },
    ];
    j.clips = parts;
    expect(retryRequest(j)).toEqual({
      clips: parts,
      nos: [],
      combine: ["highlight"],
    });
  });
});

describe("resolveClipNo", () => {
  const mk = (id: string) => ({ ...defaultClip(), id });

  test("a valid client-sent nos entry wins", () => {
    const saved = [mk("a"), mk("b"), mk("c")];
    expect(resolveClipNo(0, [9], mk("c"), saved)).toBe(9);
  });

  test("missing or invalid nos falls back to the clip's stored queue position", () => {
    const saved = [mk("a"), mk("b"), mk("c")];
    // A combined-job retry sends no nos: the parts must land back at
    // their stored positions, not at the retry batch's subset indices.
    expect(resolveClipNo(0, [], mk("c"), saved)).toBe(3);
    expect(resolveClipNo(0, null, mk("c"), saved)).toBe(3);
    expect(resolveClipNo(0, [0], mk("c"), saved)).toBe(3);
    expect(resolveClipNo(0, ["2"], mk("c"), saved)).toBe(3);
    expect(resolveClipNo(0, [2.5], mk("c"), saved)).toBe(3);
  });

  test("a clip no longer in the stored list falls back to the subset index", () => {
    expect(resolveClipNo(1, [], mk("gone"), [mk("a")])).toBe(2);
  });
});

describe("appendWarning", () => {
  test("the first warning sets the row's warning", () => {
    const j = job("w", 1, 0);
    appendWarning(j, "first");
    expect(j.warning).toBe("first");
  });

  test("later warnings append instead of replacing", () => {
    const j = job("w", 1, 0);
    appendWarning(j, "first");
    appendWarning(j, "second");
    expect(j.warning).toBe("first · second");
  });
});
