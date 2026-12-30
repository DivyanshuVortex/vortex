import { test } from "node:test";
import * as assert from "node:assert/strict";
import { parseGitHubUrl } from "./index";

test("parses dotted repository names and strips only the terminal git suffix", () => {
  for (const url of [
    "https://github.com/vercel/next.js.git",
    "https://github.com/vercel/next.js",
    "git@github.com:vercel/next.js.git",
    "ssh://git@github.com/vercel/next.js.git",
    "https://github.com/vercel/next.js/pull/123",
  ]) {
    assert.deepEqual(parseGitHubUrl(url), { owner: "vercel", repo: "next.js" });
  }
  assert.deepEqual(parseGitHubUrl("https://github.com/example/tool.git.data.git"), {
    owner: "example", repo: "tool.git.data",
  });
});

test("rejects missing repositories and non-GitHub hosts", () => {
  for (const url of ["", "https://github.com/owner", "https://github.com/owner/.git", "https://notgithub.com/owner/repo", "https://github.com.example/owner/repo", "git@gitlab.com:owner/repo.git"]) {
    assert.equal(parseGitHubUrl(url), null);
  }
});
