import { execFileSync } from "child_process";
import * as path from "path";

/**
 * Executes a git command in the specified directory.
 */
function runGitCmd(args: string[], cwd: string): string {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf-8", maxBuffer: 10 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`Git command failed: git ${args.join(" ")} in ${cwd}`);
  }
}

/**
 * Checks if the given path is inside a git repository.
 */
export function isGitRepo(cwd: string): boolean {
  try {
    runGitCmd(["rev-parse", "--is-inside-work-tree"], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * Gets the absolute path to the root of the git repository.
 */
export function getGitRoot(cwd: string): string {
  return runGitCmd(["rev-parse", "--show-toplevel"], cwd).trim();
}

/**
 * Lists all tracked files in the git repository.
 * Returns absolute paths.
 */
export function listTrackedFiles(cwd: string): string[] {
  const root = getGitRoot(cwd);
  const output = runGitCmd(["ls-files", "-z"], root);
  return output
    .split("\0")
    .filter((line) => line.length > 0)
    .map((file) => path.join(root, file));
}

/**
 * Retrieves the latest commit hash for a specific file or the repository.
 */
export function getLatestCommitHash(cwd: string, filePath?: string): string {
  if (filePath) {
    return runGitCmd(["log", "-n", "1", "--pretty=format:%H", "--", filePath], cwd);
  }
  return runGitCmd(["rev-parse", "HEAD"], cwd).trim();
}

/**
 * Retrieves the latest commit date (UNIX timestamp) for a specific file.
 */
export function getLatestCommitTimestamp(cwd: string, filePath?: string): number {
  const cmd = filePath 
    ? ["log", "-n", "1", "--pretty=format:%ct", "--", filePath]
    : ["log", "-n", "1", "--pretty=format:%ct"];
  const output = runGitCmd(cmd, cwd);
  return parseInt(output, 10);
}

/**
 * Extracts the GitHub owner and repo name from the local git remote.
 */
export function getGithubRepoInfo(cwd: string): { owner: string; repo: string } | null {
  try {
    const remoteUrl = runGitCmd(["remote", "get-url", "origin"], cwd).trim();
    const match = remoteUrl.match(/^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[:/]([^/\s]+)\/([^/?#\s]+)(?:[/?#].*)?$/);
    const repo = match?.[2]?.replace(/\.git$/, "");
    if (match?.[1] && repo) {
      return { owner: match[1], repo };
    }
    return null;
  } catch {
    return null;
  }
}

export function createWorktree(cwd: string, worktreePath: string, ref = "HEAD"): string {
  const target = path.resolve(cwd, worktreePath);
  const commit = runGitCmd(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], cwd).trim();
  runGitCmd(["worktree", "add", "--detach", "--", target, commit], cwd);
  return target;
}

export function removeWorktree(cwd: string, worktreePath: string): void {
  runGitCmd(["worktree", "remove", "--", path.resolve(cwd, worktreePath)], cwd);
}

