import { describe, expect, it } from "vitest";
import {
  aggregateChunkStats,
  CHUNK_MAX_TASKS,
  chunkInstanceId,
  externalRequestsPerChunk,
  FREE_PLAN_SUBREQUEST_LIMIT,
  splitKeywordsIntoChunks,
} from "./rankCheckChunks";

const keywords = (n: number) =>
  Array.from({ length: n }, (_, index) => ({
    id: `kw_${index}`,
    keyword: `keyword ${index}`,
  }));

describe("rank check chunks", () => {
  it("keeps every chunk's keyword/device pairs within the chunk size", () => {
    const chunks = splitKeywordsIntoChunks(keywords(25), "both");
    expect(chunks.map((c) => c.length)).toEqual([6, 6, 6, 6, 1]);
    for (const chunk of chunks) {
      expect(chunk.length * 2).toBeLessThanOrEqual(CHUNK_MAX_TASKS);
    }
    expect(chunks.flat().map((k) => k.id)).toEqual(
      keywords(25).map((k) => k.id),
    );
  });

  it("fits twice as many keywords per chunk for a single device", () => {
    expect(
      splitKeywordsIntoChunks(keywords(20), "mobile").map((c) => c.length),
    ).toEqual([12, 8]);
  });

  it("leaves a single chunk when everything fits", () => {
    expect(splitKeywordsIntoChunks(keywords(6), "both")).toHaveLength(1);
  });

  it("budgets a chunk under the Workers Free per-instance subrequest limit", () => {
    // post + one tasks_ready per poll round + one task_get and one live
    // fallback per task, worst case.
    // Room is left for transport retries (core.ts retries 5xx responses).
    expect(externalRequestsPerChunk()).toBeLessThanOrEqual(
      FREE_PLAN_SUBREQUEST_LIMIT - 15,
    );
  });

  it("derives child instance ids from the run id", () => {
    expect(chunkInstanceId("run_1", 2)).toBe("run_1-c2");
  });

  it("sums queue stats and ignores missing outputs", () => {
    expect(
      aggregateChunkStats([
        {
          queueTasks: 16,
          queueCollected: 14,
          fallbackTasks: 2,
          fallbackChecked: 1,
        },
        null,
        {
          queueTasks: 2,
          queueCollected: 2,
          fallbackTasks: 0,
          fallbackChecked: 0,
        },
      ]),
    ).toEqual({
      queueTasks: 18,
      queueCollected: 16,
      fallbackTasks: 2,
      fallbackChecked: 1,
    });
  });
});
