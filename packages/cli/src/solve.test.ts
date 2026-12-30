import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";

function loadSolve(file: "solve" | "solve-issue") {
  const errors: string[] = [];
  const runs: any[] = [];
  let initialized = 0;
  let discoveries = 0;
  let prompts = 0;
  const fakeProcess = { stdin: { isTTY: false }, stdout: {}, cwd: () => "/repository", exitCode: undefined as number | undefined };
  const spinner = { text: "", start: () => spinner, stop() {}, stopAndPersist() {}, fail() {} };
  const color: any = new Proxy((value: string) => value, { get: () => color });
  class Tool {
    constructor(...args: any[]) {}
  }
  const engine = {
    AutonomousAgent: class {
      registerTools() {}
      async run(input: unknown, options: unknown) {
        runs.push(options);
        return {};
      }
    },
    IntelligenceAgent: class {
      async extractWebSearchQueries() { return []; }
      async generateExecutionPlan() { return JSON.stringify({ summary: "Update code", steps: [] }); }
    },
    FileReadTool: Tool,
    FileWriteTool: Tool,
    FileEditTool: Tool,
    ShellExecuteTool: Tool,
    GrepTool: Tool,
    RagSearchTool: Tool,
    WebSearchTool: Tool,
    formatLLMUsage: () => "",
    discoverRepoConventions: (root: string) => {
      assert.equal(root, "/repository");
      discoveries++;
      return { verificationPlan: [{ name: "build", command: "pnpm run build" }, { name: "test", command: "pnpm run test" }] };
    },
  };
  const dependencies: Record<string, unknown> = {
    ora: () => spinner,
    chalk: color,
    "node:readline/promises": { createInterface: () => { prompts++; throw new Error("Unexpected interactive prompt"); } },
    child_process: { execSync: () => "" },
    fs: {},
    path,
    "@vortex/engine": engine,
    "@vortex/db": { initDatabase: async () => { initialized++; } },
    "@vortex/git": { isGitRepo: () => false },
    "@vortex/retrieval": { VectorStore: Tool, LocalEmbedder: Tool, BM25Index: Tool, HybridRetriever: Tool },
    "../utils/gitignore": {},
    "@vortex/github": {},
    "./solve": {},
  };
  const exports: any = {};
  const source = fs.readFileSync(path.join(__dirname, "commands", `${file}.ts`), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  vm.runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    },
    process: fakeProcess,
    console: { log() {}, warn() {}, error: (message: string) => errors.push(message) },
  });
  return { exports, fakeProcess, errors, runs, counts: () => ({ initialized, discoveries, prompts }) };
}

test("solve and solve-issue require approval before any work in a non-TTY", async () => {
  for (const file of ["solve", "solve-issue"] as const) {
    const harness = loadSolve(file);
    if (file === "solve") await harness.exports.solveCommand("Update code");
    else await harness.exports.solveIssueCommand({ id: 42 });
    assert.equal(harness.fakeProcess.exitCode, 1);
    assert.match(harness.errors[0]!, /Approval required.*--auto-approve/);
    assert.deepEqual(harness.counts(), { initialized: 0, discoveries: 0, prompts: 0 });
  }
});

test("auto-approve skips the plan prompt and verification only runs when explicitly requested", async () => {
  for (const verify of [undefined, false, true, "npm run custom-check"]) {
    const harness = loadSolve("solve");
    await harness.exports.solveCommand("Update code", { autoApprove: true, verify, contextChunks: [{ file: "index.ts", content: "code", symbolPath: "main", kind: "function" }] });
    assert.deepEqual(harness.errors, []);
    assert.equal(harness.runs.length, 1);
    assert.equal(harness.runs[0].verifyCommand, verify === true ? "pnpm run build && pnpm run test" : typeof verify === "string" ? verify : undefined);
    assert.deepEqual(harness.counts(), { initialized: 1, discoveries: verify === true ? 1 : 0, prompts: 0 });
  }
});
