import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import {
  prepareRankCheckKeywords,
  RankCheckWorkflow,
} from "./RankCheckWorkflow";

const mocks = vi.hoisted(() => ({
  getConfigById: vi.fn(),
  getRunById: vi.fn(),
  getKeywordsForConfig: vi.fn(),
  updateRun:
    vi.fn<
      (
        id: string,
        patch: { status?: string; errorMessage?: string },
      ) => Promise<void>
    >(),
  autumnCheck: vi.fn(),
  createDataforseoClient: vi.fn(),
  runLiveCheck: vi.fn(),
  failRunIfActive: vi.fn(),
  captureServerEvent:
    vi.fn<(event: { properties: Record<string, unknown> }) => Promise<void>>(),
  isHostedServerAuthMode: vi.fn(),
  runQueuedCheck: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  updateConfig: vi.fn(),
  workflowCreate:
    vi.fn<
      (options: {
        id: string;
        params: { chunk: { keywords: unknown[] } };
      }) => Promise<unknown>
    >(),
  workflowGet: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  WorkflowEntrypoint: vi.fn(),
  env: {
    RANK_CHECK_WORKFLOW: {
      create: mocks.workflowCreate,
      get: mocks.workflowGet,
    },
  },
}));
vi.mock("cloudflare:workflows", () => ({
  NonRetryableError: class extends Error {},
}));
vi.mock("@/db", () => ({ withPgClient: (fn: () => unknown) => fn() }));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);
vi.mock("@/server/features/rank-tracking/services/rankCheckRunGuards", () => ({
  failRunIfActive: mocks.failRunIfActive,
}));
vi.mock("@/server/workflows/rankCheckPaths", () => ({
  runLiveCheck: mocks.runLiveCheck,
  runQueuedCheck: mocks.runQueuedCheck,
}));
vi.mock("@/server/workflows/pgStep", () => ({
  pgStep: (
    _step: unknown,
    _name: string,
    _config: unknown,
    fn: () => unknown,
  ) => fn(),
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: mocks.createDataforseoClient,
}));
vi.mock("@/server/lib/posthog", () => ({
  captureServerEvent: mocks.captureServerEvent,
}));
vi.mock("@/server/billing/autumn", () => ({
  autumn: { check: mocks.autumnCheck },
}));
vi.mock("@/server/lib/runtime-env", () => ({
  isHostedServerAuthMode: mocks.isHostedServerAuthMode,
}));

const billingCustomer = {
  userId: "user_1",
  userEmail: "user@example.com",
  organizationId: "org_1",
  projectId: "project_1",
};

const activeRun = {
  id: "run_1",
  status: "running",
};

describe("rank check workflow credit ceiling", () => {
  beforeEach(() => {
    mocks.getRunById.mockResolvedValue(activeRun);
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.isHostedServerAuthMode.mockResolvedValue(true);
    mocks.autumnCheck.mockResolvedValue({ balance: { remaining: 1_000 } });
  });

  it("rejects a keyword-list race before balance or DataForSEO calls", async () => {
    mocks.getConfigById.mockResolvedValue({ isActive: true });
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 5 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked base class does not inspect Worker constructor context
    const workflow = new RankCheckWorkflow({} as ExecutionContext, {} as Env);

    await expect(
      workflow.run(
        {
          instanceId: "run_1",
          timestamp: new Date(),
          payload: {
            runId: "run_1",
            configId: "config_1",
            billingCustomer,
            projectId: "project_1",
            domain: "example.com",
            locationCode: 2840,
            languageCode: "en",
            devices: "desktop",
            serpDepth: 10,
            trigger: "manual",
            maxCostCredits: 12,
          },
        },
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- workflow steps are executed directly by the pgStep mock
        {} as WorkflowStep,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(mocks.autumnCheck).not.toHaveBeenCalled();
    expect(mocks.createDataforseoClient).not.toHaveBeenCalled();
    expect(mocks.runLiveCheck).not.toHaveBeenCalled();
  });

  it("accepts the same reloaded list at the approved ceiling", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 4 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );

    const result = await prepareRankCheckKeywords({
      runId: "run_1",
      configId: "config_1",
      billingCustomer,
      devices: "desktop",
      serpDepth: 10,
      trigger: "manual",
      maxCostCredits: 12,
    });

    expect(result.keywords).toHaveLength(4);
    expect(mocks.autumnCheck).toHaveBeenCalledTimes(2);
  });

  it("preserves callers that do not provide a ceiling", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 5 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );
    mocks.isHostedServerAuthMode.mockResolvedValue(false);

    const result = await prepareRankCheckKeywords({
      runId: "run_1",
      configId: "config_1",
      billingCustomer,
      devices: "desktop",
      serpDepth: 10,
      trigger: "manual",
    });

    expect(result.keywords).toHaveLength(5);
    expect(mocks.autumnCheck).not.toHaveBeenCalled();
  });
});

const stats = (queueTasks: number) => ({
  queueTasks,
  queueCollected: queueTasks,
  fallbackTasks: 0,
  fallbackChecked: 0,
});

const step = {
  sleep: vi.fn(async () => undefined),
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only sleep is used; pgStep is mocked
} as unknown as WorkflowStep;

function basePayload() {
  return {
    runId: "run_1",
    configId: "config_1",
    billingCustomer,
    projectId: "project_1",
    domain: "example.com",
    locationCode: 2484,
    languageCode: "es",
    devices: "both" as const,
    serpDepth: 40,
    trigger: "scheduled" as const,
  };
}

function newWorkflow() {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked base class does not inspect Worker constructor context
  return new RankCheckWorkflow({} as ExecutionContext, {} as Env);
}

describe("rank check workflow chunking (Workers Free subrequest budget)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getConfigById.mockResolvedValue({ isActive: true });
    mocks.getRunById.mockResolvedValue({ ...activeRun, keywordsTotal: 25 });
    mocks.updateRun.mockResolvedValue(undefined);
    mocks.updateConfig.mockResolvedValue(undefined);
    mocks.getSnapshotsForRun.mockResolvedValue([]);
    mocks.isHostedServerAuthMode.mockResolvedValue(false);
  });

  it("checks a large run in child instances and finalizes once", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 25 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );
    mocks.workflowCreate.mockResolvedValue({});
    mocks.workflowGet.mockImplementation(async (id: string) => ({
      status: async () => ({
        status: "complete",
        output: stats(id.endsWith("-c4") ? 2 : 12),
      }),
    }));

    await newWorkflow().run(
      { instanceId: "run_1", timestamp: new Date(), payload: basePayload() },
      step,
    );

    const created = mocks.workflowCreate.mock.calls.map(([options]) => [
      options.id,
      options.params.chunk.keywords.length,
    ]);
    expect(created).toEqual([
      ["run_1-c0", 6],
      ["run_1-c1", 6],
      ["run_1-c2", 6],
      ["run_1-c3", 6],
      ["run_1-c4", 1],
    ]);
    expect(mocks.runQueuedCheck).not.toHaveBeenCalled();
    const finalPatch = mocks.updateRun.mock.calls.find(
      ([, patch]) => patch.status === "completed",
    )?.[1];
    expect(finalPatch).toBeDefined();
    expect(
      mocks.captureServerEvent.mock.calls.at(-1)?.[0].properties.queue_tasks,
    ).toBe(50);
  });

  it("names a child that failed in the run's error", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );
    mocks.workflowCreate.mockResolvedValue({});
    mocks.workflowGet.mockImplementation(async (id: string) => ({
      status: async () =>
        id.endsWith("-c1")
          ? { status: "errored", error: { message: "boom" } }
          : { status: "complete", output: stats(16) },
    }));

    await newWorkflow().run(
      { instanceId: "run_1", timestamp: new Date(), payload: basePayload() },
      step,
    );

    const finalPatch = mocks.updateRun.mock.calls.find(
      ([, patch]) => patch.status === "completed",
    )?.[1];
    expect(finalPatch?.errorMessage ?? "").toContain("chunk 1 errored: boom");
  });

  it("stops every child when waiting for them fails", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 10 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );
    mocks.workflowCreate.mockResolvedValue({});
    const terminate = vi.fn(async () => undefined);
    mocks.workflowGet.mockImplementation(async () => ({
      status: async () => ({ status: "running" }),
      terminate,
    }));
    const failingStep = {
      sleep: vi
        .fn(async () => undefined)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("sleep failed")),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only sleep is used; pgStep is mocked
    } as unknown as WorkflowStep;

    await newWorkflow().run(
      { instanceId: "run_1", timestamp: new Date(), payload: basePayload() },
      failingStep,
    );

    expect(terminate).toHaveBeenCalledTimes(2);
    const finalPatch = mocks.updateRun.mock.calls.find(
      ([, patch]) => patch.status === "completed",
    )?.[1];
    expect(finalPatch?.errorMessage ?? "").toContain("sleep failed");
  });

  it("runs a small run inline without child instances", async () => {
    mocks.getKeywordsForConfig.mockResolvedValue(
      Array.from({ length: 6 }, (_, index) => ({
        id: `kw_${index}`,
        keyword: `keyword ${index}`,
      })),
    );
    mocks.runQueuedCheck.mockResolvedValue(stats(12));

    await newWorkflow().run(
      { instanceId: "run_1", timestamp: new Date(), payload: basePayload() },
      step,
    );

    expect(mocks.workflowCreate).not.toHaveBeenCalled();
    expect(mocks.runQueuedCheck).toHaveBeenCalledTimes(1);
  });

  it("a child checks only its keywords and never prepares or finalizes", async () => {
    mocks.runQueuedCheck.mockResolvedValue(stats(4));
    const keywords = [
      { id: "kw_1", keyword: "one" },
      { id: "kw_2", keyword: "two" },
    ];

    const output = await newWorkflow().run(
      {
        instanceId: "run_1-c0",
        timestamp: new Date(),
        payload: { ...basePayload(), chunk: { index: 0, keywords } },
      },
      step,
    );

    expect(output).toEqual(stats(4));
    expect(mocks.runQueuedCheck).toHaveBeenCalledWith(
      step,
      expect.objectContaining({ keywords, runId: "run_1" }),
    );
    expect(mocks.getKeywordsForConfig).not.toHaveBeenCalled();
    expect(mocks.updateRun).not.toHaveBeenCalled();
  });

  it("a child stops when its run is no longer active", async () => {
    mocks.getRunById.mockResolvedValue({ id: "run_1", status: "failed" });

    const output = await newWorkflow().run(
      {
        instanceId: "run_1-c0",
        timestamp: new Date(),
        payload: {
          ...basePayload(),
          chunk: { index: 0, keywords: [{ id: "kw_1", keyword: "one" }] },
        },
      },
      step,
    );

    expect(output).toBeNull();
    expect(mocks.runQueuedCheck).not.toHaveBeenCalled();
  });
});
