import { test } from "node:test";
import * as assert from "node:assert/strict";
import { Octokit } from "@octokit/rest";
import { GithubClient, getPullRequestReviews, getRepositoryContributors } from "./index";

function paginatedClient(route: string, records: unknown[]) {
  const calls: URL[] = [];
  const octokit = new Octokit({
    request: {
      fetch: async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : input);
        calls.push(url);
        assert.equal(url.pathname, route);
        assert.equal(url.searchParams.get("per_page"), "100");
        const page = Number(url.searchParams.get("page") ?? "1");
        const data = records.slice((page - 1) * 100, page * 100);
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (page * 100 < records.length) {
          const next = new URL(url);
          next.searchParams.set("page", String(page + 1));
          headers.link = `<${next}>; rel="next"`;
        }
        return new Response(JSON.stringify(data), { status: 200, headers });
      },
    },
  });
  return { octokit, calls };
}

test("fetches every issue comment page", async () => {
  const records = Array.from({ length: 205 }, (_, id) => ({ id, body: `Comment ${id}` }));
  const { octokit, calls } = paginatedClient("/repos/owner/repo/issues/42/comments", records);
  const client = new GithubClient();
  client.octokit = octokit;
  assert.deepEqual(await client.fetchIssueComments("owner", "repo", 42), records);
  assert.equal(calls.length, 3);
});

test("fetches every pull request comment page", async () => {
  const records = Array.from({ length: 101 }, (_, id) => ({ id }));
  const { octokit, calls } = paginatedClient("/repos/owner/repo/pulls/42/comments", records);
  const client = new GithubClient();
  client.octokit = octokit;
  assert.deepEqual(await client.fetchPullRequestComments("owner", "repo", 42), records);
  assert.equal(calls.length, 2);
});

test("fetches every review page and uses ghost for deleted authors", async () => {
  const records = Array.from({ length: 101 }, (_, id) => ({ id, state: "APPROVED", user: id === 100 ? null : { login: "reviewer" }, body: "", submitted_at: null }));
  const { octokit, calls } = paginatedClient("/repos/owner/repo/pulls/42/reviews", records);
  const reviews = await getPullRequestReviews(octokit, "owner", "repo", 42);
  assert.equal(reviews.length, 101);
  assert.equal(reviews[0]?.author, "reviewer");
  assert.deepEqual(reviews[100], { id: 100, state: "APPROVED", author: "ghost", body: undefined, submittedAt: undefined });
  assert.equal(calls.length, 2);
});

test("fetches every contributor page and supports an explicit result limit", async () => {
  const records = Array.from({ length: 205 }, (_, id) => ({ login: `user-${id}`, contributions: 300 - id, avatar_url: `https://example.com/${id}` }));
  const { octokit, calls } = paginatedClient("/repos/owner/repo/contributors", records);
  const contributors = await getRepositoryContributors(octokit, "owner", "repo");
  assert.equal(contributors.length, 205);
  assert.deepEqual(contributors[204], { login: "user-204", contributions: 96, avatarUrl: "https://example.com/204" });
  assert.equal(calls.length, 3);
  assert.equal((await getRepositoryContributors(octokit, "owner", "repo", 150)).length, 150);
});

test("returns an empty list for an empty endpoint", async () => {
  const { octokit, calls } = paginatedClient("/repos/owner/repo/contributors", []);
  assert.deepEqual(await getRepositoryContributors(octokit, "owner", "repo"), []);
  assert.equal(calls.length, 1);
});
