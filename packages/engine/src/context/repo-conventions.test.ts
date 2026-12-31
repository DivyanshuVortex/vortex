import { test, type TestContext } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildPublicationProposal, discoverRepoConventions } from "./repo-conventions";

function fixture(t: TestContext, files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-conventions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
  }
  return root;
}

test("discovers npm scripts in verification order without adding unrelated commands", (t) => {
  const root = fixture(t, {
    "package-lock.json": "{}",
    "package.json": JSON.stringify({ scripts: { test: "node --test", build: "tsc", "check-types": "tsc --noEmit", typecheck: "tsc --noEmit", lint: "eslint .", deploy: "publish", clean: "rm -rf dist" } }),
  });
  const conventions = discoverRepoConventions(root);
  assert.equal(conventions.packageManager, "npm");
  assert.deepEqual(Object.keys(conventions.scripts), ["build", "check-types", "typecheck", "lint", "test"]);
  assert.deepEqual(conventions.verificationPlan, ["build", "check-types", "typecheck", "lint", "test"].map((name) => ({ name, command: `npm run ${name}` })));
  assert.equal(conventions.dcoRequired, false);
  assert.equal(conventions.prTemplatePath, undefined);
});

test("prefers the declared package manager and discovers DCO and the PR template", (t) => {
  const root = fixture(t, {
    "package-lock.json": "{}",
    "package.json": JSON.stringify({ packageManager: "pnpm@9.1.0", scripts: { test: "tsx --test", build: "tsup" } }),
    "CONTRIBUTING.md": "Each commit requires a Signed-off-by trailer.",
    ".github/pull_request_template.md": "## Changes\n\n## Testing\n",
  });
  const conventions = discoverRepoConventions(root);
  assert.equal(conventions.packageManager, "pnpm");
  assert.equal(conventions.dcoRequired, true);
  assert.equal(conventions.prTemplatePath, path.join(root, ".github/pull_request_template.md"));
  assert.deepEqual(conventions.verificationPlan, [{ name: "build", command: "pnpm run build" }, { name: "test", command: "pnpm run test" }]);
});

test("recognizes each supported lockfile", (t) => {
  for (const [file, expected] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["npm-shrinkwrap.json", "npm"], ["bun.lock", "bun"], ["bun.lockb", "bun"]]) {
    const root = fixture(t, { [file!]: "", "package.json": JSON.stringify({ scripts: { lint: "eslint ." } }) });
    const conventions = discoverRepoConventions(root);
    assert.equal(conventions.packageManager, expected);
    assert.deepEqual(conventions.verificationPlan, [{ name: "lint", command: `${expected} run lint` }]);
  }
});

test("recognizes DCO and the git signoff flag plus the uppercase template", (t) => {
  for (const contribution of ["Follow the DCO.", "Use `git commit -s`."]) {
    const root = fixture(t, { "CONTRIBUTING.md": contribution, ".github/PULL_REQUEST_TEMPLATE.md": "Template" });
    const conventions = discoverRepoConventions(root);
    assert.equal(conventions.dcoRequired, true);
    assert.equal(conventions.prTemplatePath, path.join(root, ".github/PULL_REQUEST_TEMPLATE.md"));
  }
  const root = fixture(t, { "CONTRIBUTING.md": "Run tests using --silent." });
  assert.equal(discoverRepoConventions(root).dcoRequired, false);
});

test("does not guess commands for missing metadata or an unknown package manager", (t) => {
  const root = fixture(t, {});
  assert.deepEqual(discoverRepoConventions(root), { packageManager: "unknown", scripts: {}, dcoRequired: false, prTemplatePath: undefined, verificationPlan: [] });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "", lint: false } }));
  assert.deepEqual(discoverRepoConventions(root).scripts, { build: "tsc" });
  assert.deepEqual(discoverRepoConventions(root).verificationPlan, []);
});

test("builds an explicit proposal without modifying the repository or marking checks complete", (t) => {
  const root = fixture(t, { "package.json": JSON.stringify({ packageManager: "npm@10", scripts: { test: "node --test" } }) });
  const conventions = discoverRepoConventions(root);
  const before = fs.readdirSync(root);
  const proposal = buildPublicationProposal({ summary: "Fix dotted repository names", conventions });
  assert.deepEqual(proposal, {
    branchName: "solve/fix-dotted-repository-names",
    commitMessage: "Fix dotted repository names",
    commitFlags: [],
    signOffNote: undefined,
    prTitle: "Fix dotted repository names",
    prBody: "## Summary\n\nFix dotted repository names\n\n## Verification\n\n- [ ] `npm run test`\n",
  });
  assert.deepEqual(fs.readdirSync(root), before);
  assert.deepEqual(discoverRepoConventions(root), conventions);
});

test("recommends DCO signoff and preserves supplied branch and PR template", (t) => {
  const conventions = discoverRepoConventions(fixture(t, { "CONTRIBUTING.md": "DCO required" }));
  const template = "## Summary\n\n## Test plan\n\n- [ ] Tests pass\n";
  const proposal = buildPublicationProposal({ summary: "fix: preserve repository dots", conventions, branchName: "fix/repository-dots", prTemplate: template });
  assert.equal(proposal.branchName, "fix/repository-dots");
  assert.equal(proposal.commitMessage, "fix: preserve repository dots");
  assert.deepEqual(proposal.commitFlags, ["-s"]);
  assert.match(proposal.signOffNote!, /Signed-off-by/);
  assert.equal(proposal.prBody, template);
  assert.throws(() => buildPublicationProposal({ summary: "", conventions }), /nonempty single line/);
  assert.throws(() => buildPublicationProposal({ summary: "Fix\nextra line", conventions }), /single line/);
});
