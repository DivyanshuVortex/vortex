import * as fs from "node:fs";
import * as path from "node:path";

export type PackageManager = "pnpm" | "yarn" | "npm" | "bun" | "unknown";
export type VerificationScript = "build" | "test" | "check-types" | "typecheck" | "lint";
export type VerificationPlan = { name: VerificationScript; command: string }[];

export interface RepoConventions {
  packageManager: PackageManager;
  scripts: Partial<Record<VerificationScript, string>>;
  dcoRequired: boolean;
  prTemplatePath?: string;
  verificationPlan: VerificationPlan;
}

const verificationOrder: VerificationScript[] = ["build", "check-types", "typecheck", "lint", "test"];

function readOptional(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function discoverRepoConventions(rootDir: string): RepoConventions {
  const root = path.resolve(rootDir);
  const packageText = readOptional(path.join(root, "package.json"));
  const pkg = packageText ? JSON.parse(packageText) : {};
  const declaredManager = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
  let packageManager: PackageManager = "unknown";
  if (["pnpm", "yarn", "npm", "bun"].includes(declaredManager)) {
    packageManager = declaredManager as PackageManager;
  } else {
    const lockfiles: [string, PackageManager][] = [
      ["pnpm-lock.yaml", "pnpm"],
      ["yarn.lock", "yarn"],
      ["package-lock.json", "npm"],
      ["npm-shrinkwrap.json", "npm"],
      ["bun.lock", "bun"],
      ["bun.lockb", "bun"],
    ];
    packageManager = lockfiles.find(([file]) => fs.existsSync(path.join(root, file)))?.[1] ?? "unknown";
  }

  const scripts: RepoConventions["scripts"] = {};
  for (const name of verificationOrder) {
    const script = pkg.scripts?.[name];
    if (typeof script === "string" && script.trim()) scripts[name] = script;
  }

  const contributing = readOptional(path.join(root, "CONTRIBUTING.md")) ?? "";
  const dcoRequired = /\bSigned-off-by\b|\bDCO\b|(?:^|[\s`"'])-s(?=$|[\s`"'.,])/im.test(contributing);
  const prTemplatePath = ["pull_request_template.md", "PULL_REQUEST_TEMPLATE.md"]
    .map((file) => path.join(root, ".github", file))
    .find((file) => fs.existsSync(file));
  const verificationPlan: VerificationPlan = packageManager === "unknown" ? [] : verificationOrder
    .filter((name) => scripts[name] !== undefined)
    .map((name) => ({ name, command: `${packageManager} run ${name}` }));

  return { packageManager, scripts, dcoRequired, prTemplatePath, verificationPlan };
}

export interface PublicationProposalInput {
  summary: string;
  conventions: RepoConventions;
  branchName?: string;
  prTemplate?: string;
}

export interface PublicationProposal {
  branchName: string;
  commitMessage: string;
  commitFlags: string[];
  signOffNote?: string;
  prTitle: string;
  prBody: string;
}

export function buildPublicationProposal(input: PublicationProposalInput): PublicationProposal {
  const summary = input.summary.trim();
  if (!summary || /[\r\n]/.test(summary)) throw new Error("Publication summary must be a nonempty single line.");
  const slug = summary.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");
  const checks = input.conventions.verificationPlan.map(({ command }) => `- [ ] \`${command}\``).join("\n");

  return {
    branchName: input.branchName ?? `solve/${slug || "task"}`,
    commitMessage: summary,
    commitFlags: input.conventions.dcoRequired ? ["-s"] : [],
    signOffNote: input.conventions.dcoRequired
      ? "Use git commit -s to append Signed-off-by with the configured author identity."
      : undefined,
    prTitle: summary,
    prBody: input.prTemplate ?? `## Summary\n\n${summary}\n\n## Verification\n\n${checks || "Verification has not been run."}\n`,
  };
}
