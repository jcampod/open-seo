import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";

const mocks = vi.hoisted(() => ({
  fetchRankCheckTaskResult:
    vi.fn<(input: { taskId: string; keywordId: string }) => Promise<unknown>>(),
  fetchReadyRankCheckTaskIds: vi.fn(),
  insertSnapshots: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  updateRun: vi.fn(),
  rankCheckTaskPost: vi.fn(),
  rankCheck: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({}));
vi.mock("@/server/lib/dataforseo", () => ({
  fetchRankCheckTaskResult: mocks.fetchRankCheckTaskResult,
  fetchReadyRankCheckTaskIds: mocks.fetchReadyRankCheckTaskIds,
  MAX_TASKS_PER_POST: 100,
}));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({
    RankTrackingRepository: {
      insertSnapshots: mocks.insertSnapshots,
      getSnapshotsForRun: mocks.getSnapshotsForRun,
      updateRun: mocks.updateRun,
    },
  }),
);
vi.mock("@/server/workflows/pgStep", () => ({
  pgStep: (
    _step: unknown,
    _name: string,
    _config: unknown,
    fn: () => unknown,
  ) => fn(),
}));

import { runQueuedCheck } from "./rankCheckPaths";

const step = {
  sleep: vi.fn(async () => undefined),
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only sleep is used; pgStep is mocked
} as unknown as WorkflowStep;

const ctx = {
  client: {
    serp: {
      rankCheckTaskPost: mocks.rankCheckTaskPost,
      rankCheck: mocks.rankCheck,
    },
  },
  keywords: [
    { id: "kw-1", keyword: "alpha" },
    { id: "kw-2", keyword: "beta" },
  ],
  devices: "desktop" as const,
  serpDepth: 40,
  domain: "example.com",
  locationCode: 2724,
  languageCode: "es",
  runId: "run_1",
};

const completed = (keywordId: string) => ({
  status: "completed",
  result: {
    keywordId,
    keyword: keywordId,
    position: 3,
    url: null,
    serpFeatures: [],
  },
});

describe("queued rank check collection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rankCheckTaskPost.mockResolvedValue([
      { keyword: "alpha", keywordId: "kw-1", device: "desktop", taskId: "t1" },
      { keyword: "beta", keywordId: "kw-2", device: "desktop", taskId: "t2" },
    ]);
    mocks.getSnapshotsForRun.mockResolvedValue([]);
  });

  it("only calls task_get for tasks tasks_ready reports finished", async () => {
    mocks.fetchReadyRankCheckTaskIds
      .mockResolvedValueOnce(new Set(["t1", "someone-else"]))
      .mockResolvedValueOnce(new Set(["t2"]));
    mocks.fetchRankCheckTaskResult.mockImplementation(async (input) =>
      completed(input.keywordId),
    );

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test client implements only the serp calls the path uses
    const stats = await runQueuedCheck(step, ctx as never);

    expect(
      mocks.fetchRankCheckTaskResult.mock.calls.map(([input]) => input.taskId),
    ).toEqual(["t1", "t2"]);
    expect(mocks.fetchReadyRankCheckTaskIds).toHaveBeenCalledTimes(2);
    expect(stats).toEqual({
      queueTasks: 2,
      queueCollected: 2,
      fallbackTasks: 0,
      fallbackChecked: 0,
    });
    expect(mocks.rankCheck).not.toHaveBeenCalled();
  });

  it("keeps tasks pending without task_get when tasks_ready fails", async () => {
    mocks.fetchReadyRankCheckTaskIds
      .mockRejectedValueOnce(new Error("Too many subrequests."))
      .mockResolvedValue(new Set(["t1", "t2"]));
    mocks.fetchRankCheckTaskResult.mockImplementation(async (input) =>
      completed(input.keywordId),
    );

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the test client implements only the serp calls the path uses
    const stats = await runQueuedCheck(step, ctx as never);

    expect(mocks.fetchRankCheckTaskResult).toHaveBeenCalledTimes(2);
    expect(stats.queueCollected).toBe(2);
  });
});
