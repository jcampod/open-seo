import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/lib/runtime-env", () => ({
  getRequiredEnvValue: vi.fn(async () => "test-api-key"),
}));

import {
  fetchLiveSerp,
  fetchRankCheckSerp,
  fetchRankCheckTaskResult,
  postRankCheckTasks,
} from "@/server/lib/dataforseo/serp";

const ignore = () => undefined;

function parseDataforseoRequestBody(init: RequestInit | undefined): unknown {
  const body = init?.body;
  if (typeof body !== "string") {
    throw new Error("Expected DataForSEO request body to be a string");
  }
  return JSON.parse(body) as unknown;
}

describe("live SERP", () => {
  // 40102 is the documented "No Search Results." code (40501 is "Invalid
  // Field."). isNoResultsTask matches on the status message, not the code, so
  // this stays correct whichever code DataForSEO attaches to the message.
  it("returns an empty result for DataForSEO's no-results task", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          status_code: 20000,
          tasks: [
            {
              status_code: 40102,
              status_message: "No Search Results.",
              path: ["v3", "serp", "google", "organic", "live", "advanced"],
              cost: 0.002,
              result_count: 0,
              result: [],
            },
          ],
        }),
      ),
    );

    await expect(
      fetchLiveSerp({
        keyword: "obscure query",
        locationCode: 2840,
        languageCode: "en",
      }),
    ).resolves.toMatchObject({
      data: [],
      billing: { costUsd: 0.002 },
    });
  });
});

describe("SERP page limit", () => {
  // This deployment only ever buys the first Google page: every further 10
  // results is an extra DataForSEO charge.
  it("never asks DataForSEO for more than one page of results", async () => {
    // Only the request body matters here, so the response is never parsed.
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("not under test"));
    vi.stubGlobal("fetch", fetchMock);

    await fetchLiveSerp({
      keyword: "aba",
      locationCode: 2724,
      languageCode: "es",
      depth: 100,
    }).catch(ignore);
    await fetchLiveSerp({
      keyword: "aba",
      locationCode: 2724,
      languageCode: "es",
    }).catch(ignore);
    await fetchRankCheckSerp({
      keyword: "aba",
      keywordId: "kw-1",
      locationCode: 2724,
      languageCode: "es",
      device: "mobile",
      targetDomain: "example.com",
      depth: 100,
    }).catch(ignore);
    await postRankCheckTasks({
      tasks: [{ keyword: "aba", keywordId: "kw-1", device: "desktop" }],
      locationCode: 2724,
      languageCode: "es",
      depth: 100,
      targetDomain: "example.com",
    }).catch(ignore);

    for (const [, init] of fetchMock.mock.calls) {
      expect(parseDataforseoRequestBody(init)).toMatchObject([{ depth: 10 }]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  // From 2026-12-21 DataForSEO bills an extra page for its "poisoned results"
  // check unless the request turns it off, even at depth 10.
  it("turns off the poisoned-results check on every Google organic request", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("not under test"));
    vi.stubGlobal("fetch", fetchMock);

    await fetchLiveSerp({
      keyword: "aba",
      locationCode: 2724,
      languageCode: "es",
    }).catch(ignore);
    await fetchRankCheckSerp({
      keyword: "aba",
      keywordId: "kw-1",
      locationCode: 2724,
      languageCode: "es",
      device: "desktop",
      targetDomain: "example.com",
      depth: 10,
    }).catch(ignore);
    await postRankCheckTasks({
      tasks: [
        { keyword: "aba", keywordId: "kw-1", device: "desktop" },
        { keyword: "aba", keywordId: "kw-1", device: "mobile" },
      ],
      locationCode: 2724,
      languageCode: "es",
      depth: 10,
      targetDomain: "example.com",
    }).catch(ignore);

    const guard = { resolve_poisoned_results: false };
    expect(
      fetchMock.mock.calls.map(([url, init]) => [
        typeof url === "string" || url instanceof URL ? url.toString() : "",
        parseDataforseoRequestBody(init),
      ]),
    ).toEqual([
      [
        expect.stringContaining("/v3/serp/google/organic/live/advanced"),
        [expect.objectContaining(guard)],
      ],
      [
        expect.stringContaining("/v3/serp/google/organic/live/advanced"),
        [expect.objectContaining(guard)],
      ],
      [
        expect.stringContaining("/v3/serp/google/organic/task_post"),
        [expect.objectContaining(guard), expect.objectContaining(guard)],
      ],
    ]);
  });
});

describe("rank check task queue", () => {
  it("posts queued tasks, maps ids by tag, and sums cost over all entries", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:desktop" },
          },
          {
            id: "task-b",
            status_code: 20100,
            cost: 0.0006,
            data: { tag: "kw-1:mobile" },
          },
          {
            id: "task-c",
            status_code: 40006,
            status_message: "Task Limit Exceeded",
            cost: 0.0006,
            data: { tag: "kw-2:desktop" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await postRankCheckTasks({
      tasks: [
        { keyword: "alpha", keywordId: "kw-1", device: "desktop" },
        { keyword: "alpha", keywordId: "kw-1", device: "mobile" },
        { keyword: "beta", keywordId: "kw-2", device: "desktop" },
      ],
      locationCode: 2840,
      languageCode: "en",
      depth: 20,
      targetDomain: "example.com",
    });

    expect(
      fetchMock.mock.calls.map(([url]) =>
        typeof url === "string" || url instanceof URL
          ? url.toString()
          : url.url,
      ),
    ).toEqual(["https://api.dataforseo.com/v3/serp/google/organic/task_post"]);

    // Every posted task asks DataForSEO to stop crawling at the target's
    // organic listing — that is what cuts the actual crawl cost for ranking
    // domains without false "not ranking" stops on sitelinks/PAA mentions.
    const stopCrawl = {
      stop_crawl_on_match: [
        { match_value: "example.com", match_type: "with_subdomains" },
      ],
      find_targets_in: ["organic"],
    };
    expect(
      parseDataforseoRequestBody(fetchMock.mock.calls[0]?.[1]),
    ).toMatchObject([stopCrawl, stopCrawl, stopCrawl]);
    expect(result.data).toEqual([
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "desktop",
        taskId: "task-a",
      },
      {
        keyword: "alpha",
        keywordId: "kw-1",
        device: "mobile",
        taskId: "task-b",
      },
    ]);
    // The rejected entry's cost is still metered: a charge is a charge.
    expect(result.billing.costUsd).toBeCloseTo(0.0018, 10);
    expect(result.billing.path).toEqual([
      "v3",
      "serp",
      "google",
      "organic",
      "task_post",
    ]);
  });

  it("reports a queued task still in progress as pending", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [{ id: "task-a", status_code: 40602 }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({ status: "pending" });
  });

  it("parses a completed queued task into a rank check result", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        status_code: 20000,
        tasks: [
          {
            id: "task-a",
            status_code: 20000,
            cost: 0,
            path: ["v3", "serp", "google", "organic", "task_get", "advanced"],
            result: [
              {
                items: [
                  {
                    type: "organic",
                    rank_group: 3,
                    rank_absolute: 4,
                    domain: "www.example.com",
                    url: "https://www.example.com/page",
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await fetchRankCheckTaskResult({
      taskId: "task-a",
      keywordId: "kw-1",
      keyword: "alpha",
      targetDomain: "example.com",
    });

    expect(outcome).toEqual({
      status: "completed",
      result: {
        keywordId: "kw-1",
        keyword: "alpha",
        position: 3,
        url: "https://www.example.com/page",
        serpFeatures: ["organic"],
      },
    });
  });
});
