import { env, type WorkflowStep } from "cloudflare:workers";
import type { BillingCustomerContext } from "@/server/billing/subscription";
import { RankTrackingRepository } from "@/server/features/rank-tracking/repositories/RankTrackingRepository";
import { createDataforseoClient } from "@/server/lib/dataforseo";
import { pgStep } from "@/server/workflows/pgStep";
import {
  aggregateChunkStats,
  chunkInstanceId,
  parentStatusPolls,
} from "@/server/workflows/rankCheckChunks";
import {
  runLiveCheck,
  runQueuedCheck,
  type QueuedCheckStats,
} from "@/server/workflows/rankCheckPaths";

const SINGLE_ATTEMPT_STEP_CONFIG = {
  retries: { limit: 0, delay: "1 second" as const },
  timeout: "2 minutes" as const,
};

export interface RankCheckParams {
  runId: string;
  configId: string;
  billingCustomer: BillingCustomerContext;
  projectId: string;
  domain: string;
  locationCode: number;
  languageCode: string;
  locationName?: string;
  devices: "both" | "desktop" | "mobile";
  serpDepth: number;
  trigger: "manual" | "scheduled";
  keywordIds?: string[];
  maxCostCredits?: number;
  /** Set on child instances: check only these keywords for the parent run. */
  chunk?: { index: number; keywords: KeywordEntry[] };
}

type KeywordEntry = { id: string; keyword: string };

// A parent run first waits for as long as its children should need: queued
// children poll the queue for 25 minutes plus a short live fallback, live
// (manual) children finish in seconds. It then polls sparingly, because
// workflow binding calls spend the parent's own 50-request budget too
// (2026-11-09: 1-minute polls of 4 children hit "Too many subrequests"
// after ~10 polls and the run wrongly reported every chunk unfinished).
const CHUNK_FIRST_WAIT = {
  scheduled: "27 minutes",
  manual: "30 seconds",
} as const;
const CHUNK_POLL_INTERVAL = {
  scheduled: "3 minutes",
  manual: "30 seconds",
} as const;
const CHUNK_TERMINAL_STATUSES = new Set(["complete", "errored", "terminated"]);

type ChunkStatus = {
  status: string;
  errorMessage: string | null;
  output: QueuedCheckStats | null;
};

function isQueuedCheckStats(value: unknown): value is QueuedCheckStats {
  if (!value || typeof value !== "object") return false;
  return (
    "queueTasks" in value &&
    "queueCollected" in value &&
    "fallbackTasks" in value &&
    "fallbackChecked" in value
  );
}

async function readChunkStatuses(ids: string[]): Promise<ChunkStatus[]> {
  return Promise.all(
    ids.map(async (id): Promise<ChunkStatus> => {
      try {
        const instance = await env.RANK_CHECK_WORKFLOW.get(id);
        const status = await instance.status();
        return {
          status: status.status,
          errorMessage: status.error?.message ?? null,
          output: isQueuedCheckStats(status.output) ? status.output : null,
        };
      } catch (error) {
        return {
          status: "unknown",
          errorMessage: error instanceof Error ? error.message : String(error),
          output: null,
        };
      }
    }),
  );
}

/**
 * Check a run's keywords in child Workflow instances, one per chunk, so each
 * chunk gets its own Workers Free subrequest budget (see rankCheckChunks.ts).
 * The parent instance (id === run id) stays alive while they run, so the
 * stale-run guard keeps seeing an active workflow, and finalizes afterwards.
 */
export async function runChunkedCheck(
  step: WorkflowStep,
  payload: RankCheckParams,
  chunks: KeywordEntry[][],
): Promise<{ queueStats: QueuedCheckStats; batchError: string | null }> {
  const ids = chunks.map((_, index) => chunkInstanceId(payload.runId, index));
  try {
    return await startAndAwaitChunks(step, payload, chunks, ids);
  } catch (error) {
    // Whatever failed, no child may keep spending credits or write snapshots
    // after the parent finalizes or marks the run failed.
    await stopChunks(step, "stop-chunks-after-error", ids);
    throw error;
  }
}

async function stopChunks(step: WorkflowStep, name: string, ids: string[]) {
  await pgStep(step, name, SINGLE_ATTEMPT_STEP_CONFIG, async () => {
    for (const id of ids) {
      try {
        await (await env.RANK_CHECK_WORKFLOW.get(id)).terminate();
      } catch (error) {
        // Already finished, never created, or already stopped.
        console.warn(`[rank-check] could not stop ${id}:`, error);
      }
    }
    return ids.length;
  });
}

async function startAndAwaitChunks(
  step: WorkflowStep,
  payload: RankCheckParams,
  chunks: KeywordEntry[][],
  ids: string[],
): Promise<{ queueStats: QueuedCheckStats; batchError: string | null }> {
  await pgStep(step, "start-chunks", SINGLE_ATTEMPT_STEP_CONFIG, async () => {
    for (const [index, keywords] of chunks.entries()) {
      try {
        await env.RANK_CHECK_WORKFLOW.create({
          id: ids[index],
          params: {
            ...payload,
            keywordIds: undefined,
            maxCostCredits: undefined,
            chunk: { index, keywords },
          },
        });
      } catch (error) {
        // A replayed step finds its children already created.
        const message = error instanceof Error ? error.message : String(error);
        if (!/already exists/i.test(message)) throw error;
      }
    }
    return ids.length;
  });

  await step.sleep("chunks-wait-first", CHUNK_FIRST_WAIT[payload.trigger]);
  // Settled statuses are kept; each poll only asks about unfinished children.
  const statuses = new Map<string, ChunkStatus>();
  const maxPolls = parentStatusPolls(ids.length);
  for (let poll = 0; poll < maxPolls; poll++) {
    const open = ids.filter((id) => !statuses.has(id));
    const read = await pgStep(
      step,
      `chunks-status-${poll}`,
      SINGLE_ATTEMPT_STEP_CONFIG,
      () => readChunkStatuses(open),
    );
    read.forEach((s, index) => {
      if (CHUNK_TERMINAL_STATUSES.has(s.status)) statuses.set(open[index], s);
    });
    if (statuses.size === ids.length || poll === maxPolls - 1) break;
    await step.sleep(
      `chunks-wait-${poll}`,
      CHUNK_POLL_INTERVAL[payload.trigger],
    );
  }

  const problems = ids.flatMap((id, index) => {
    const s = statuses.get(id);
    if (s?.status === "complete") return [];
    const label = s ? s.status : "did not finish";
    return [
      `chunk ${index} ${label}${s?.errorMessage ? `: ${s.errorMessage}` : ""}`,
    ];
  });
  const unfinished = ids.filter((id) => !statuses.has(id));
  if (unfinished.length > 0) {
    // Stop stragglers so they cannot write snapshots after finalize.
    await stopChunks(step, "stop-chunks", unfinished);
  }

  return {
    queueStats: aggregateChunkStats(
      ids.map((id) => {
        const s = statuses.get(id);
        return s?.status === "complete" ? s.output : null;
      }),
    ),
    batchError: problems.length > 0 ? problems.join("; ") : null,
  };
}

/** Child instance body: check one chunk of a parent run's keywords. */
export async function runChunk(
  step: WorkflowStep,
  payload: RankCheckParams,
  chunk: NonNullable<RankCheckParams["chunk"]>,
): Promise<QueuedCheckStats | null> {
  const active = await pgStep(
    step,
    "chunk-check-run",
    { retries: { limit: 0, delay: "1 second" } },
    async () => {
      const run = await RankTrackingRepository.getRunById(payload.runId);
      return run?.status === "pending" || run?.status === "running";
    },
  );
  if (!active) return null;

  const checkContext = {
    client: createDataforseoClient(payload.billingCustomer),
    keywords: chunk.keywords,
    devices: payload.devices,
    serpDepth: payload.serpDepth,
    domain: payload.domain,
    locationCode: payload.locationCode,
    languageCode: payload.languageCode,
    locationName: payload.locationName,
    runId: payload.runId,
  };
  if (payload.trigger === "scheduled") {
    return runQueuedCheck(step, checkContext);
  }
  await runLiveCheck(step, checkContext);
  return null;
}
