import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GitHubCache } from "./github";

type Rel = { tag_name: string; draft: boolean };

function release(tag: string, draft: boolean): Rel & Record<string, unknown> {
  return { tag_name: tag, name: tag, body: "", published_at: draft ? null : "2026-12-24T00:00:00Z", assets: [], draft };
}

const realFetch = globalThis.fetch;
let calls: string[] = [];

function mockPages(pages: Rel[][]) {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    const page = Number(new URL(url).searchParams.get("page") ?? "1");
    return new Response(JSON.stringify(pages[page - 1] ?? []), { status: 200 });
  }) as typeof fetch;
}

beforeEach(() => {
  Bun.env.GITHUB_ACCOUNT = "conta";
  Bun.env.GITHUB_REPO = "repo";
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("GitHubCache.getAllReleases", () => {
  test("acha o release publicado mesmo com a primeira página cheia de drafts", async () => {
    const drafts = Array.from({ length: 100 }, (_, i) => release(`v1.0.${i}`, true));
    mockPages([drafts, [release("v1.9.8", false), release("v1.9.7", false)]]);

    const github = new GitHubCache();
    const all = await github.getAllReleases();

    expect(all.map((r) => r.version)).toEqual(["1.9.8", "1.9.7"]);
    expect((await github.getRelease("1.9.8"))?.version).toBe("1.9.8");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("per_page=100&page=1");
    expect(calls[1]).toContain("page=2");
  });

  test("para na primeira página incompleta", async () => {
    mockPages([[release("v1.9.8", true), release("v1.9.8", false)]]);

    const all = await new GitHubCache().getAllReleases();

    expect(all.map((r) => r.version)).toEqual(["1.9.8"]);
    expect(calls).toHaveLength(1);
  });

  test("invalidateAllReleases força nova busca", async () => {
    mockPages([[release("v1.9.7", false)]]);
    const github = new GitHubCache();
    await github.getAllReleases();
    await github.getAllReleases();
    expect(calls).toHaveLength(1);

    mockPages([[release("v1.9.8", false), release("v1.9.7", false)]]);
    github.invalidateAllReleases();
    const all = await github.getAllReleases();

    expect(all[0]?.version).toBe("1.9.8");
    expect(calls).toHaveLength(1);
  });
});
