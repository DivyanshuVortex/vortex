import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import * as ts from "typescript";

function loadSolve(file: "solve" | "solve-issue", overrides?: { isGitRepo?: boolean; gitRoot?: string; runResult?: any; throwOnRun?: Error; tavily?: boolean }) {
  const errors: string[] = [];
  const logs: string[] = [];
  const runs: Array<{ input: any; options: any }> = [];
  const indexerRoots: string[] = [];
  const retrievalCalls: Array<[string, number]> = [];
  const journals: object[] = [];
  const writeJournals: Array<object | undefined> = [];
  const historyTools: Array<{ journal: object; name: string }> = [];
  const gitCalls: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
  const solveCalls: Array<{ prompt: string; options: any }> = [];
  let ragSearch: ((query: string, config: { topK: number }) => Promise<unknown>) | undefined;
  let initialized = 0;
  let discoveries = 0;
  let prompts = 0;
  const fakeProcess = { stdin: { isTTY: false }, stdout: {}, env: overrides?.tavily ? { TAVILY_API_KEY: "fixture" } : {}, cwd: () => "/repository/subdir", exitCode: undefined as number | undefined };
  const spinner = { text: "", start: () => spinner, stop() {}, stopAndPersist() {}, fail() {}, succeed() {} };
  const color: any = new Proxy((value: string) => value, { get: () => color });
  class Tool {
    constructor(...args: any[]) {}
  }
  const engine = {
    Indexer: class {
      constructor(root: string) { indexerRoots.push(root); }
      async syncWorkspaceFiles() { return ""; }
      async hybridSearch(query: string, limit: number) {
        retrievalCalls.push([query, limit]);
        return [];
      }
    },
    AutonomousAgent: class {
      registerTools() {}
      async run(input: unknown, options: unknown) {
        runs.push({ input, options });
        if (overrides?.throwOnRun) throw overrides.throwOnRun;
        return overrides?.runResult ?? {
          agentName: "Vortex",
          findings: [],
          summary: "FINAL_ANSWER: done",
          runOutcome: {
            status: "COMPLETE",
            reason: "Completed.",
            iterations: 2,
            state: {
              evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "HIGH" },
              plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
              execution: { filesModified: ["src/a.ts"], commandsRun: [], lastError: null, consecutiveFailures: 0 },
              verification: { contractItems: [], passed: [], failed: [] },
              verdict: "COMPLETE",
            },
          },
        };
      }
    },
    IntelligenceAgent: class {
      async extractWebSearchQueries() { return ["public API"]; }
      async generateExecutionPlan() { return JSON.stringify({ summary: "Update code", filesToRead: ["src/a.ts"], steps: [] }); }
    },
    FileReadTool: class {
      async executeStructured() { return { status: "error", output: "Fixture file unavailable" }; }
    },
    FileWriteTool: class {
      constructor(_root: string, _store: unknown, _embedder: unknown, _index: unknown, _approval: unknown, journal?: object) {
        writeJournals.push(journal);
      }
    },
    FileEditTool: class {
      constructor(_root: string, _store: unknown, _embedder: unknown, _index: unknown, _approval: unknown, journal?: object) {
        writeJournals.push(journal);
      }
    },
    EditJournal: class {
      constructor() { journals.push(this); }
    },
    EditHistoryTool: class {
      constructor(journal: object, name: string) { historyTools.push({ journal, name }); }
    },
    ShellExecuteTool: Tool,
    GrepTool: Tool,
    RagSearchTool: class {
      constructor(retriever: { search: typeof ragSearch }) { ragSearch = retriever.search; }
    },
    WebSearchTool: class {
      async executeStructured() { return { status: "error", output: "Fixture web failure" }; }
    },
    formatLLMUsage: () => "",
    discoverRepoConventions: (root: string) => {
      assert.equal(root, "/repository/subdir");
      discoveries++;
      return { verificationPlan: [{ name: "build", command: "pnpm run build" }, { name: "test", command: "pnpm run test" }] };
    },
  };
  const dependencies: Record<string, unknown> = {
    ora: () => spinner,
    chalk: color,
    "node:readline/promises": { createInterface: () => { prompts++; throw new Error("Unexpected interactive prompt"); } },
    child_process: {
      execSync: (cmd: string, opts?: { cwd?: string }) => {
        gitCalls.push({ cmd, args: [], cwd: opts?.cwd });
        return "";
      },
      execFileSync: (cmd: string, args: string[], opts?: { cwd?: string }) => {
        gitCalls.push({ cmd, args, cwd: opts?.cwd });
        return "";
      },
    },
    fs: {
      existsSync: () => false,
    },
    path,
    "@vortex/engine": engine,
    "@vortex/db": { openDatabase: async () => { initialized++; } },
    "@vortex/git": {
      isGitRepo: () => overrides?.isGitRepo ?? false,
      getGitRoot: () => overrides?.gitRoot ?? "/repository",
      getGithubRepoInfo: () => ({ owner: "acme", repo: "vortex" }),
    },
    "@vortex/retrieval": { VectorStore: Tool, LocalEmbedder: Tool, BM25Index: Tool },
    "../utils/gitignore": {},
    "@vortex/github": {
      createGithubClient: () => ({
        fetchIssue: async () => ({ title: "Fix bug", body: "Broken" }),
        fetchIssueComments: async () => [],
      }),
    },
    "./solve": {
      solveCommand: async (prompt: string, options: any) => {
        solveCalls.push({ prompt, options });
      },
    },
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
    console: {
      log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
      warn() {},
      error: (message: string) => errors.push(message),
    },
  });
  return {
    exports, fakeProcess, errors, logs, runs, indexerRoots, retrievalCalls, journals, writeJournals, historyTools, gitCalls, solveCalls,
    searchThroughTool: (query: string) => {
      assert.ok(ragSearch);
      return ragSearch(query, { topK: 20 });
    },
    counts: () => ({ initialized, discoveries, prompts }),
  };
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
    assert.equal(harness.runs[0]!.options.verifyCommand, verify === true ? "pnpm run build && pnpm run test" : typeof verify === "string" ? verify : undefined);
    assert.deepEqual(harness.counts(), { initialized: 1, discoveries: verify === true ? 1 : 0, prompts: 0 });
  }
});

test("solve shares its repository index between initial retrieval and rag_search", async () => {
  const harness = loadSolve("solve");
  await harness.exports.solveCommand("Find the entry point", { autoApprove: true });
  assert.deepEqual(harness.errors, []);
  await harness.searchThroughTool("Find the helper");
  assert.deepEqual(harness.indexerRoots, ["/repository/subdir"]);
  assert.deepEqual(harness.retrievalCalls, [["Find the entry point", 15], ["Find the helper", 20]]);
});

test("solve reports structured outcome, forwards maxSteps, scopes git diff, and sets nonzero exit on incomplete or error", async () => {
  const complete = loadSolve("solve", { isGitRepo: true, gitRoot: "/repository" });
  await complete.exports.solveCommand("Fix bug", { autoApprove: true, maxSteps: 12 });
  assert.equal(complete.fakeProcess.exitCode, undefined);
  assert.equal(complete.runs[0]!.options.maxSteps, 12);
  assert.equal(complete.runs[0]!.options.initialState.evidence.filesRead.length, 0);
  assert.equal(complete.gitCalls[0]?.cwd, "/repository");
  assert.ok(complete.logs.some(line => line.includes("Task complete") && line.includes("2 iterations") && line.includes("1 files modified")));

  const incomplete = loadSolve("solve", {
    isGitRepo: true,
    gitRoot: "/repository",
    runResult: {
      agentName: "Vortex",
      findings: [],
      summary: "Timed out",
      runOutcome: {
        status: "INCOMPLETE",
        reason: "Required verification failed.",
        iterations: 3,
        state: {
          evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "MEDIUM" },
          plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
          execution: { filesModified: [], commandsRun: [], lastError: "failed", consecutiveFailures: 1 },
          verification: { contractItems: [], passed: [], failed: ["pnpm test"] },
          verdict: "INCOMPLETE",
        },
      },
    },
  });
  await incomplete.exports.solveCommand("Fix bug", { autoApprove: true });
  assert.equal(incomplete.fakeProcess.exitCode, 1);
  assert.ok(incomplete.logs.some(line => line.includes("Task incomplete") && line.includes("Required verification failed.")));

  const thrown = loadSolve("solve", { throwOnRun: new Error("Provider failed") });
  await thrown.exports.solveCommand("Fix bug", { autoApprove: true });
  assert.equal(thrown.fakeProcess.exitCode, 1);
});

test("solve-issue resolves repository root for retrieval", async () => {
  const harness = loadSolve("solve-issue", { isGitRepo: true, gitRoot: "/repository" });
  await harness.exports.solveIssueCommand({ id: 7, autoApprove: true });
  assert.deepEqual(harness.indexerRoots, ["/repository"]);
  assert.equal(harness.solveCalls.length, 1);
});

test("solve shares each run's journal only with that run's file and history tools", async () => {
  const harness = loadSolve("solve");
  await harness.exports.solveCommand("First run", { autoApprove: true });
  await harness.exports.solveCommand("Second run", { autoApprove: true });
  assert.deepEqual(harness.errors, []);
  assert.equal(harness.journals.length, 2);
  assert.notEqual(harness.journals[0], harness.journals[1]);
  for (const [i, journal] of harness.journals.entries()) {
    assert.equal(harness.writeJournals[i * 2], journal);
    assert.equal(harness.writeJournals[i * 2 + 1], journal);
    assert.ok(harness.historyTools.slice(i * 2, i * 2 + 2).every(tool => tool.journal === journal));
  }
  assert.deepEqual(harness.historyTools.map(tool => tool.name),
    ["undo_last_edit", "rollback_edits", "undo_last_edit", "rollback_edits"]);
});

test("solve keeps web search errors out of agent evidence", async () => {
  const harness = loadSolve("solve", { tavily: true });
  await harness.exports.solveCommand("Find public API documentation", { autoApprove: true });
  assert.deepEqual(harness.errors, []);
  assert.ok(harness.runs.length > 0);
  assert.equal(harness.runs[0]!.input.contextChunks.length, 0);
});
