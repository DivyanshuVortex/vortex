import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { getGitRoot, isGitRepo, listTrackedFiles, getGithubRepoInfo, createWorktree, removeWorktree } from "./index";

test("lists tracked filenames without quoting or whitespace loss", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-git-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  const names = ["normal.ts", "日本語.ts", "with space.ts", "line\nbreak.ts", 'quote".ts', " trailing ", "-leading.ts"];
  for (const name of names) fs.writeFileSync(path.join(root, name), "content");
  execFileSync("git", ["add", "--", ...names], { cwd: root });
  assert.equal(isGitRepo(root), true);
  assert.equal(getGitRoot(root), fs.realpathSync(root));
  assert.deepEqual(listTrackedFiles(root).sort(), names.map((name) => path.join(root, name)).sort());
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/project.git"], { cwd: root });
  assert.deepEqual(getGithubRepoInfo(root), { owner: "example", repo: "project" });
});

test("parses dotted GitHub remotes without truncating names", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-remote-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", root]);
  assert.equal(getGithubRepoInfo(root), null);
  execFileSync("git", ["remote", "add", "origin", "https://github.com/vercel/next.js.git"], { cwd: root });
  for (const remote of ["https://github.com/vercel/next.js.git", "git@github.com:vercel/next.js.git", "ssh://git@github.com/vercel/next.js", "https://github.com/vercel/next.js/"]) {
    execFileSync("git", ["remote", "set-url", "origin", remote], { cwd: root });
    assert.deepEqual(getGithubRepoInfo(root), { owner: "vercel", repo: "next.js" });
  }
  execFileSync("git", ["remote", "set-url", "origin", "https://notgithub.com/owner/repo"], { cwd: root });
  assert.equal(getGithubRepoInfo(root), null);
});

test("creates a detached worktree and refuses to remove uncommitted work", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-worktree-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = getGitRoot(process.cwd());
  const repository = path.join(root, "repository.git");
  execFileSync("git", ["clone", "--bare", "--shared", "--quiet", source, repository]);
  const branchesBefore = execFileSync("git", ["branch", "--list"], { cwd: repository, encoding: "utf8" });
  const destination = path.join(root, "isolated worktree ; literal");
  assert.equal(createWorktree(repository, destination), destination);
  assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: destination, encoding: "utf8" }).trim(), "HEAD");
  assert.equal(execFileSync("git", ["branch", "--list"], { cwd: repository, encoding: "utf8" }), branchesBefore);
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: destination, encoding: "utf8" }), execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }));
  const untracked = path.join(destination, "uncommitted.txt");
  fs.writeFileSync(untracked, "keep this work");
  assert.throws(() => removeWorktree(repository, destination), /Git command failed/);
  assert.equal(fs.readFileSync(untracked, "utf8"), "keep this work");
  fs.unlinkSync(untracked);
  removeWorktree(repository, destination);
  assert.equal(fs.existsSync(destination), false);
  assert.throws(() => createWorktree(repository, destination, "missing-reference"), /Git command failed/);
  assert.equal(fs.existsSync(destination), false);
});
