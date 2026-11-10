import type { QueuedCheckStats } from "@/server/workflows/rankCheckPaths";
import type { RankTrackingConfig } from "@/types/schemas/rank-tracking";

// Workers Free caps every Workflow instance at 50 external subrequests
// (https://developers.cloudflare.com/workflows/reference/limits/). Past that,
// every fetch throws "Too many subrequests" at once: task_get looked like a
// task still in the queue and the live fallback found nothing, so most of a
// run's keywords were never checked although task_post had already charged
// for them. A run therefore checks its keywords in chunks, each in its own
// child Workflow instance with its own budget.
export const FREE_PLAN_SUBREQUEST_LIMIT = 50;

/** Keyword/device pairs one child instance checks. */
export const CHUNK_MAX_TASKS = 12;

/** Poll cadence for queued tasks; cumulative 4/6/8/10/12/15/20/25 minutes.
 *  Standard-queue tasks sometimes take 15-25 minutes (2026-11-09: about a
 *  quarter were still queued at 15), and each one left goes to the ~3x
 *  pricier live fallback, so the window reaches 25 minutes. */
export const QUEUED_POLL_INTERVALS = [
  "4 minutes",
  "2 minutes",
  "2 minutes",
  "2 minutes",
  "2 minutes",
  "3 minutes",
  "5 minutes",
  "5 minutes",
] as const;

/** Status polls a parent can afford for `chunkCount` children. Workflow
 *  binding calls count against the parent's 50 as well (2026-11-09: the
 *  parent hit "Too many subrequests" polling 4 children every minute):
 *  one create and one stop (get + terminate) per child, plus get + status
 *  per child per poll. */
export function parentStatusPolls(chunkCount: number): number {
  const budget = FREE_PLAN_SUBREQUEST_LIMIT - 5 - chunkCount * 3;
  return Math.max(1, Math.floor(budget / (chunkCount * 2)));
}

/** Worst-case external requests one chunk makes: one task_post, one
 *  tasks_ready per poll round, then one task_get and one live fallback call
 *  per task. Kept below the limit with room for incidental calls. */
export function externalRequestsPerChunk(): number {
  return 1 + QUEUED_POLL_INTERVALS.length + CHUNK_MAX_TASKS * 2;
}

type KeywordEntry = { id: string; keyword: string };

export function splitKeywordsIntoChunks<T extends KeywordEntry>(
  keywords: T[],
  devices: RankTrackingConfig["devices"],
): T[][] {
  const perKeyword = devices === "both" ? 2 : 1;
  const size = Math.max(1, Math.floor(CHUNK_MAX_TASKS / perKeyword));
  const chunks: T[][] = [];
  for (let i = 0; i < keywords.length; i += size) {
    chunks.push(keywords.slice(i, i + size));
  }
  return chunks;
}

export function chunkInstanceId(runId: string, index: number): string {
  return `${runId}-c${index}`;
}

export function aggregateChunkStats(
  outputs: Array<QueuedCheckStats | null>,
): QueuedCheckStats {
  const total: QueuedCheckStats = {
    queueTasks: 0,
    queueCollected: 0,
    fallbackTasks: 0,
    fallbackChecked: 0,
  };
  for (const stats of outputs) {
    if (!stats) continue;
    total.queueTasks += stats.queueTasks;
    total.queueCollected += stats.queueCollected;
    total.fallbackTasks += stats.fallbackTasks;
    total.fallbackChecked += stats.fallbackChecked;
  }
  return total;
}
