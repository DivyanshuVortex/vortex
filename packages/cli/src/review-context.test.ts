import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Indexer, IntelligenceAgent, MemoryService } from "@vortex/engine";
import { GithubClient } from "@vortex/github";
import { reviewCommand } from "./commands/review";

test("review uses the repository root when launched from a subdirectory", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vortex-review-command-")));
  const originalCwd = process.cwd();
  t.after(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q"], { cwd: root });
  const subdirectory = join(root, "src");
  mkdirSync(subdirectory);
  process.chdir(subdirectory);
  for (const key of ["GITHUB_OWNER", "GITHUB_REPO", "GROQ_API_KEY"]) {
    const previous = process.env[key];
    process.env[key] = "fixture";
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  t.mock.method(GithubClient.prototype, "fetchPullRequestDiff", async () => "diff --git a/a.ts b/a.ts\n+const a = 1;");
  const recovery = t.mock.method(Indexer.prototype, "needsRecovery", async () => false);
  t.mock.method(IntelligenceAgent.prototype, "extractSearchQueriesFromDiff", async () => []);
  t.mock.method(MemoryService.prototype, "recallRelevantMemories", async () => ["Historical review"]);
  t.mock.method(MemoryService.prototype, "storeReviewMemory", async () => {});
  const review = t.mock.method(IntelligenceAgent.prototype, "generateMultiAgentReview", async () => ({
    verdict: "SAFE_TO_MERGE",
    summary: "Fixture review",
    markdownReport: "Fixture review",
    agentOutputs: {
      security: { findings: [] },
      architecture: { findings: [] },
      synthesis: { verdict: "SAFE_TO_MERGE" },
    },
  }));
  const errors = t.mock.method(console, "error", () => {});

  await reviewCommand({ pr: 1 });
  assert.equal(errors.mock.callCount(), 0);
  assert.deepEqual(recovery.mock.calls[0]?.arguments, [root]);
  assert.deepEqual(review.mock.calls[0]?.arguments.slice(2), [["Historical review"], root]);
});
