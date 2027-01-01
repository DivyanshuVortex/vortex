import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BaseAgent, ExtractedToolCall } from "./base-agent";
import { AgentInput, AgentOutput } from "./types";
import { AgentTool, ToolExecutionResult } from "../tools/tool-types";
import { FileReadTool } from "../tools/file-read-tool";
import { FileEditTool } from "../tools/file-edit-tool";

class TestAgent extends BaseAgent {
  readonly name = "TestAgent";
  readonly systemPrompt = "Test system prompt";
  public promptsReceived: string[] = [];
  private responses: string[];

  constructor(responses: string[] = [], apiKey: string | undefined = "test-gemini-key", rootDir?: string) {
    super(apiKey, rootDir);
    this.responses = [...responses];
  }

  protected buildPrompt(input: AgentInput): string {
    return `TASK: ${input.diff}`;
  }

  protected parseOutput(rawResponse: string): AgentOutput {
    return {
      agentName: this.name,
      findings: [],
      summary: rawResponse,
    };
  }

  protected override async generateWithRetry(prompt: string): Promise<string> {
    this.promptsReceived.push(prompt);
    const next = this.responses.shift();
    if (next === undefined) {
      return "FINAL_ANSWER: done";
    }
    return next;
  }

  public decodeXmlForTest(value: string): string {
    return this.decodeXmlContent(value);
  }

  public extractToolCallsForTest(response: string): ExtractedToolCall[] {
    return this.extractToolCalls(response);
  }
}

test("decodeXmlContent decodes entities in a single pass without double-unescaping", () => {
  const agent = new TestAgent();
  assert.equal(agent.decodeXmlForTest("&amp;lt;div&amp;gt;"), "&lt;div&gt;");
  assert.equal(agent.decodeXmlForTest("&lt;T&gt;&quot;hi&quot;&apos;ok&apos;&amp;"), `<T>"hi"'ok'&`);
  assert.equal(agent.decodeXmlForTest("  <![CDATA[const x = a < b && c > d;]]>  "), "const x = a < b && c > d;");
});

test("extractToolCalls parses XML safely with JSX, HTML, and TypeScript generics", () => {
  const agent = new TestAgent();
  const xmlResponse = `
<tool_call>
  <name>write_file</name>
  <path>src/App.tsx</path>
  <content>
export function Box<T>(props: { item: T }) {
  return <View><Text>Hello</Text><Badge /></View>;
}
  </content>
</tool_call>`;

  const calls = agent.extractToolCallsForTest(xmlResponse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "write_file");
  assert.deepEqual(Object.keys(calls[0]!.args).sort(), ["content", "path"]);
  assert.equal(calls[0]!.args.path, "src/App.tsx");
  assert.ok(calls[0]!.args.content!.includes("Box<T>"));
  assert.ok(calls[0]!.args.content!.includes("<View><Text>Hello</Text><Badge /></View>"));
});

test("extractToolCalls parses arg_key/arg_value XML without leaking nested HTML tags", () => {
  const agent = new TestAgent();
  const xmlResponse = `
<tool_call>replace_in_file
  <arg_key>path</arg_key>
  <arg_value>src/index.tsx</arg_value>
  <arg_key>target</arg_key>
  <arg_value><div>old</div></arg_value>
  <arg_key>replacement</arg_key>
  <arg_value><div><span>new</span></div></arg_value>
</tool_call>`;

  const calls = agent.extractToolCallsForTest(xmlResponse);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "replace_in_file");
  assert.deepEqual(calls[0]!.args, {
    path: "src/index.tsx",
    target: "<div>old</div>",
    replacement: "<div><span>new</span></div>",
  });
});

test("extractToolCalls supports structured JSON tool envelopes", () => {
  const agent = new TestAgent();
  const jsonResponse = `Sure, let me read that file:
\`\`\`json
{
  "tool_calls": [
    { "name": "read_file", "args": { "path": "a.ts", "startLine": 10, "endLine": 25 } },
    { "tool_call": { "name": "grep_search", "args": { "pattern": "foo" } } }
  ]
}
\`\`\``;

  const calls = agent.extractToolCallsForTest(jsonResponse);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    name: "read_file",
    args: { path: "a.ts", startLine: "10", endLine: "25" },
  });
  assert.deepEqual(calls[1], {
    name: "grep_search",
    args: { pattern: "foo" },
  });
});

test("FileReadTool supports 1-based line ranges, truncation metadata, and reading files containing error text", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const lines = Array.from({ length: 120 }, (_, i) =>
    i === 4 ? "const error = 'this is normal code that failed validation';" : `line ${i + 1}`
  );
  fs.writeFileSync(path.join(dir, "sample.ts"), lines.join("\n"));

  const readTool = new FileReadTool(dir);
  assert.equal(readTool.effect, "read");

  const fullDefault = await readTool.executeStructured({ path: "sample.ts" });
  assert.equal(fullDefault.status, "ok");
  assert.equal(fullDefault.truncated, true);
  assert.ok(fullDefault.output.includes("lines 1-100 of 120, truncated"));

  const range = await readTool.executeStructured({ path: "sample.ts", startLine: "101", endLine: "120" });
  assert.equal(range.status, "ok");
  assert.equal(range.truncated, false);
  assert.ok(range.output.includes("101: line 101"));
  assert.ok(range.output.includes("120: line 120"));

  const invalid = await readTool.executeStructured({ path: "sample.ts", startLine: "10", endLine: "5" });
  assert.equal(invalid.status, "error");
});

test("reading files containing 'error' or 'failed' does not increment consecutiveFailures", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-agent-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "errors.ts"), "export const failed = 'error';\n");

  const agent = new TestAgent([
    `{"tool_call":{"name":"read_file","args":{"path":"errors.ts"}}}`,
    `{"tool_call":{"name":"read_file","args":{"path":"errors.ts"}}}`,
    `{"tool_call":{"name":"read_file","args":{"path":"errors.ts"}}}`,
    `<state_update><verdict>COMPLETE</verdict></state_update>FINAL_ANSWER: all good`,
  ]);
  agent.registerTools([new FileReadTool(dir)]);

  const result = await agent.run({ diff: "inspect errors.ts", contextChunks: [] });
  assert.ok(result.summary.includes("FINAL_ANSWER: all good"));
  const lastPrompt = agent.promptsReceived[agent.promptsReceived.length - 1]!;
  assert.ok(!lastPrompt.includes("failed 3 consecutive times"));
});

test("consecutive read tools run concurrently (max 4) while mutate tools act as sequential barriers", async () => {
  let activeReads = 0;
  let maxConcurrentReads = 0;
  const events: string[] = [];

  const slowReadTool: AgentTool = {
    name: "slow_read",
    description: "read",
    effect: "read",
    async execute(args) {
      return (await this.executeStructured!(args)).output;
    },
    async executeStructured(args): Promise<ToolExecutionResult> {
      activeReads++;
      maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
      events.push(`start:${args.id}`);
      await new Promise((r) => setTimeout(r, 25));
      events.push(`end:${args.id}`);
      activeReads--;
      return { status: "ok", output: `read-${args.id}` };
    },
  };

  const mutateTool: AgentTool = {
    name: "do_mutate",
    description: "mutate",
    effect: "mutate",
    async execute(args) {
      return (await this.executeStructured!(args)).output;
    },
    async executeStructured(args): Promise<ToolExecutionResult> {
      assert.equal(activeReads, 0);
      events.push(`mutate:${args.id}`);
      return { status: "ok", output: `mutated-${args.id}` };
    },
  };

  const batch = JSON.stringify({
    tool_calls: [
      { name: "slow_read", args: { id: "1" } },
      { name: "slow_read", args: { id: "2" } },
      { name: "slow_read", args: { id: "3" } },
      { name: "slow_read", args: { id: "4" } },
      { name: "slow_read", args: { id: "5" } },
      { name: "do_mutate", args: { id: "m1" } },
      { name: "slow_read", args: { id: "6" } },
    ],
  });

  const agent = new TestAgent([batch, `<state_update><verdict>COMPLETE</verdict></state_update>FINAL_ANSWER: done`]);
  agent.registerTools([slowReadTool, mutateTool]);

  const observedResults: string[] = [];
  await agent.run(
    { diff: "test concurrency", contextChunks: [] },
    {
      onToolResult: (_name, res) => observedResults.push(res),
    }
  );

  assert.ok(maxConcurrentReads >= 2 && maxConcurrentReads <= 4, `Expected concurrency in 2..4, got ${maxConcurrentReads}`);
  assert.deepEqual(observedResults, ["read-1", "read-2", "read-3", "read-4", "read-5", "mutated-m1", "read-6"]);
  const mutateIdx = events.indexOf("mutate:m1");
  assert.ok(events.indexOf("end:5") < mutateIdx);
  assert.ok(mutateIdx < events.indexOf("start:6"));
});

test("reactLoop bounds observation history and enforces run deadline", async () => {
  const bigReadTool: AgentTool = {
    name: "big_read",
    description: "big",
    effect: "read",
    async execute(args) {
      return (await this.executeStructured!(args)).output;
    },
    async executeStructured(args): Promise<ToolExecutionResult> {
      return { status: "ok", output: `${args.tag}:${"x".repeat(400)}` };
    },
  };

  const agent = new TestAgent([
    `{"tool_call":{"name":"big_read","args":{"tag":"TURN1"}}}`,
    `{"tool_call":{"name":"big_read","args":{"tag":"TURN2"}}}`,
    `{"tool_call":{"name":"big_read","args":{"tag":"TURN3"}}}`,
    `FINAL_ANSWER: compacted`,
  ]);
  agent.registerTools([bigReadTool]);

  await agent.run({ diff: "UNIQUE_INITIAL_TASK", contextChunks: [] }, { maxHistoryChars: 600 });
  const finalPrompt = agent.promptsReceived[agent.promptsReceived.length - 1]!;
  assert.ok(finalPrompt.includes("UNIQUE_INITIAL_TASK"));
  assert.ok(finalPrompt.includes("Earlier observations compacted"));
  assert.ok(finalPrompt.includes("TURN3:"));
  assert.ok(!finalPrompt.includes("TURN1:"));

  const slowAgent = new TestAgent([`{"tool_call":{"name":"big_read","args":{"tag":"T1"}}}`]);
  slowAgent.registerTools([
    {
      ...bigReadTool,
      async executeStructured() {
        await new Promise((r) => setTimeout(r, 30));
        return { status: "ok", output: "ok" };
      },
    },
  ]);
  const deadlineOut = await slowAgent.run({ diff: "deadline test", contextChunks: [] }, { deadlineMs: 10 });
  assert.ok(deadlineOut.summary.includes("exceeded deadline"));
});

test("the run deadline aborts an in-flight model call", async () => {
  class WaitingAgent extends TestAgent {
    protected override async generateWithRetry(
      _prompt: string,
      _retries?: number,
      signal?: AbortSignal,
    ): Promise<string> {
      assert.ok(signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
  }
  const agent = new WaitingAgent();
  agent.registerTools([{ name: "noop", description: "noop", async execute() { return "ok"; } }]);
  const result = await agent.run({ diff: "deadline fixture", contextChunks: [] }, { deadlineMs: 10 });
  assert.match(result.summary, /exceeded deadline.*INCOMPLETE/);
});

test("BaseAgent constructor accepts GROQ_API_KEY without GEMINI_API_KEY", () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevGroq = process.env.GROQ_API_KEY;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;

  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    process.env.GROQ_API_KEY = "test-groq-key";
    const agent = new TestAgent([], "");
    assert.ok(agent);

    delete process.env.GROQ_API_KEY;
    assert.throws(() => new TestAgent([], ""), /No LLM API key is set/);
  } finally {
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    else delete process.env.GEMINI_API_KEY;
    if (prevGroq !== undefined) process.env.GROQ_API_KEY = prevGroq;
    else delete process.env.GROQ_API_KEY;
    if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
    else delete process.env.OPENROUTER_API_KEY;
  }
});

for (const name of ["file_edit", "replace_in_file", "file_write", "write_file"]) {
  test(`${name} requires actual reads and refreshes evidence after edits`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-evidence-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "sample.ts");
    fs.writeFileSync(file, "original");
    const call = (tool: string, filePath = "sample.ts") => JSON.stringify({ name: tool, args: { path: filePath } });
    const agent = new TestAgent([
      `<state_update><evidence_added><file>sample.ts</file></evidence_added></state_update>${call(name)}`,
      call("read_file"), call(name, "./sample.ts"), call(name), "FINAL_ANSWER: done",
    ]);
    let edits = 0;
    agent.registerTools([new FileReadTool(dir), {
      name, description: "edit", effect: "mutate", workspaceRoot: dir,
      async execute() {
        fs.writeFileSync(file, `edit ${++edits}`);
        return "ok";
      },
    }]);
    const results: string[] = [];
    await agent.run({ diff: "edit file", contextChunks: [] }, {
      onToolResult: (_name, result) => results.push(result),
    });
    assert.equal(results[0], "Error: Read-before-edit policy requires reading 'sample.ts' before modifying it.");
    assert.equal(edits, 2);
    assert.equal(agent.unobservedEditAttempts, 1);
    await agent.run({ diff: "new run", contextChunks: [] });
    assert.equal(agent.unobservedEditAttempts, 0);
  });
}

test("external changes invalidate read evidence", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.ts");
  fs.writeFileSync(file, "original");
  const agent = new TestAgent([
    JSON.stringify({ name: "read_file", args: { path: "sample.ts" } }),
    JSON.stringify({ name: "file_edit", args: { path: "sample.ts" } }),
    "FINAL_ANSWER: done",
  ]);
  agent.registerTools([new FileReadTool(dir), {
    name: "file_edit", description: "edit", workspaceRoot: dir,
    async execute() { assert.fail("Stale edit must not execute"); },
  }]);
  await agent.run({ diff: "edit", contextChunks: [] }, {
    onToolResult: (name) => { if (name === "read_file") fs.writeFileSync(file, "external change"); },
  });
  assert.equal(agent.unobservedEditAttempts, 1);
  assert.equal(fs.readFileSync(file, "utf8"), "external change");
});

test("new files need no read and inline System text survives response parsing", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-new-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agent = new TestAgent([
    JSON.stringify({ name: "file_write", args: { path: "new.ts", content: "const value = [System];" } }),
    "FINAL_ANSWER: done",
  ]);
  agent.registerTools([{
    name: "file_write", description: "write", workspaceRoot: dir,
    async execute(args) {
      fs.writeFileSync(path.join(dir, args.path!), args.content!);
      return "ok";
    },
  }]);
  await agent.run({ diff: "create", contextChunks: [] });
  assert.equal(fs.readFileSync(path.join(dir, "new.ts"), "utf8"), "const value = [System];");
  assert.equal(agent.unobservedEditAttempts, 0);
});

test("FINAL_ANSWER cannot bypass failed verification or the iteration limit", async () => {
  const agent = new TestAgent(["FINAL_ANSWER: done", "FINAL_ANSWER: still done"]);
  agent.registerTools([{ name: "noop", description: "noop", async execute() { return "ok"; } }]);
  const result = await agent.run({ diff: "verify", contextChunks: [] }, {
    verifyCommand: 'node -e "process.exit(1)"', maxSteps: 2,
  });
  assert.match(result.summary, /Required verification did not pass/);
  assert.match(result.summary, /INCOMPLETE/);
  assert.match(agent.promptsReceived[1]!, /Verification FAILED/);
});

test("FINAL_ANSWER returns after successful verification", async () => {
  const agent = new TestAgent(["FINAL_ANSWER: verified"]);
  agent.registerTools([{ name: "noop", description: "noop", async execute() { return "ok"; } }]);
  const result = await agent.run({ diff: "verify", contextChunks: [] }, {
    verifyCommand: 'node -e "process.exit(0)"', maxSteps: 1,
  });
  assert.equal(result.summary, "FINAL_ANSWER: verified");
  assert.equal(result.runOutcome?.status, "COMPLETE");
  assert.equal(result.runOutcome?.iterations, 1);
  assert.equal(agent.promptsReceived.length, 1);
});

test("FINAL_ANSWER inside code blocks or mixed with tool calls does not short-circuit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-final-"));
  const prevCwd = process.cwd();
  try {
    fs.writeFileSync(path.join(dir, "target.txt"), "initial");
    const agent = new TestAgent([
      "Here is an example:\n```md\nFINAL_ANSWER: not done yet\n```",
      `<tool_call><name>read_file</name><path>target.txt</path></tool_call>\nFINAL_ANSWER: premature`,
      `<state_update><verdict>COMPLETE</verdict></state_update>`,
    ]);
    let toolExecutions = 0;
    agent.registerTools([
      new FileReadTool(dir),
      {
        name: "write_file",
        description: "write",
        effect: "mutate",
        workspaceRoot: dir,
        async execute() { return "ok"; },
      },
    ]);
    const origRead = FileReadTool.prototype.executeStructured;
    const result = await agent.run(
      { diff: "read then finish", contextChunks: [] },
      {
        onToolCall: () => { toolExecutions++; },
      }
    );
    void origRead;
    assert.equal(toolExecutions, 1);
    assert.equal(result.runOutcome?.status, "COMPLETE");
    assert.equal(result.runOutcome?.iterations, 2);
    assert.equal(agent.promptsReceived.length, 2);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal incomplete outcomes stop immediately without extra model calls and clone initialState", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-terminal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const initialState = {
    evidence: { filesRead: ["preloaded.ts"], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "LOW" as const },
    plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
    execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
    verification: { contractItems: [], passed: [], failed: [] },
    verdict: "IN_PROGRESS" as const,
  };

  // 1. Explicit INCOMPLETE stops immediately without extra model call
  const explicitAgent = new TestAgent(["<state_update><verdict>INCOMPLETE</verdict></state_update>\nBlocked on missing spec."]);
  explicitAgent.registerTools([{ name: "noop", description: "noop", async execute() { return "ok"; } }]);
  const explicitRes = await explicitAgent.run({ diff: "blocked", contextChunks: [] }, { initialState });
  assert.equal(explicitRes.runOutcome?.status, "INCOMPLETE");
  assert.equal(explicitRes.runOutcome?.iterations, 1);
  assert.equal(explicitAgent.promptsReceived.length, 1);
  assert.deepEqual(initialState.evidence.filesRead, ["preloaded.ts"]);
  assert.equal(initialState.verdict, "IN_PROGRESS");

  // 2. Three consecutive failing tool batches stop immediately without extra model call
  const failingAgent = new TestAgent([
    JSON.stringify({ name: "fail_tool", args: {} }),
    JSON.stringify({ name: "fail_tool", args: {} }),
    JSON.stringify({ name: "fail_tool", args: {} }),
  ]);
  failingAgent.registerTools([{
    name: "fail_tool",
    description: "fails",
    effect: "mutate",
    async executeStructured() { return { status: "error", output: "Error: boom" }; },
    async execute() { return "Error: boom"; },
  }]);
  const failRes = await failingAgent.run({ diff: "fail 3 times", contextChunks: [] });
  assert.equal(failRes.runOutcome?.status, "INCOMPLETE");
  assert.match(failRes.runOutcome?.reason ?? "", /3 consecutive/);
  assert.equal(failRes.runOutcome?.iterations, 3);
  assert.equal(failingAgent.promptsReceived.length, 3);

  // 3. Exhausted turn budget stops without extra model call
  const maxTurnAgent = new TestAgent([
    JSON.stringify({ name: "noop", args: {} }),
    JSON.stringify({ name: "noop", args: {} }),
  ]);
  maxTurnAgent.registerTools([{ name: "noop", description: "noop", effect: "read", async execute() { return "ok"; } }]);
  const maxRes = await maxTurnAgent.run({ diff: "exhaust turns", contextChunks: [] }, { maxSteps: 2 });
  assert.equal(maxRes.runOutcome?.status, "INCOMPLETE");
  assert.equal(maxRes.runOutcome?.iterations, 2);
  assert.equal(maxTurnAgent.promptsReceived.length, 2);
});

test("records filesModified and commandsRun while keeping filesRead derived from observed reads", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-exec-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");

  const agent = new TestAgent([
    JSON.stringify({ name: "read_file", args: { path: "app.ts" } }),
    JSON.stringify({ name: "replace_in_file", args: { path: "app.ts", target: "x = 1", replacement: "x = 2" } }),
    JSON.stringify({ name: "shell_execute", args: { command: "echo hi" } }),
    "FINAL_ANSWER: updated",
  ]);
  agent.registerTools([
    new FileReadTool(dir),
    {
      name: "replace_in_file",
      description: "edit",
      effect: "mutate",
      workspaceRoot: dir,
      async execute() { return "ok"; },
      async executeStructured() {
        fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 2;\n");
        return { status: "ok", output: "Success: edited" };
      },
    },
    {
      name: "shell_execute",
      description: "shell",
      effect: "mutate",
      workspaceRoot: dir,
      async execute() { return "hi"; },
      async executeStructured() { return { status: "ok", output: "STDOUT:\nhi" }; },
    },
  ]);

  const res = await agent.run({ diff: "update app", contextChunks: [] });
  assert.equal(res.runOutcome?.status, "COMPLETE");
  assert.deepEqual(res.runOutcome?.state.evidence.filesRead, ["app.ts"]);
  assert.deepEqual(res.runOutcome?.state.execution.filesModified, ["app.ts"]);
  assert.deepEqual(res.runOutcome?.state.execution.commandsRun, ["echo hi"]);
});

test("verification runs in agent rootDir, supports fail-then-repair, fails on last turn, and aborts on deadline", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-verify-cwd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "flag.txt"), "bad");

  class ScopedAgent extends BaseAgent {
    readonly name = "ScopedAgent";
    readonly systemPrompt = "test";
    public promptsReceived: string[] = [];
    private responses: string[];
    constructor(responses: string[], rootDir: string) {
      super("test-gemini-key", rootDir);
      this.responses = [...responses];
    }
    protected buildPrompt(input: AgentInput): string { return input.diff; }
    protected parseOutput(rawResponse: string): AgentOutput {
      return { agentName: this.name, findings: [], summary: rawResponse };
    }
    protected override async generateWithRetry(prompt: string): Promise<string> {
      this.promptsReceived.push(prompt);
      return this.responses.shift() ?? "FINAL_ANSWER: done";
    }
  }

  // 1. Runs in rootDir and repairs after verification failure
  const repairAgent = new ScopedAgent([
    "FINAL_ANSWER: try 1",
    JSON.stringify({ name: "fix_flag", args: {} }),
    "FINAL_ANSWER: fixed",
  ], dir);
  repairAgent.registerTools([{
    name: "fix_flag",
    description: "fix",
    effect: "mutate",
    workspaceRoot: dir,
    async execute() {
      fs.writeFileSync(path.join(dir, "flag.txt"), "good");
      return "ok";
    },
  }]);
  const verifyCmd = `node -e "const fs=require('fs'); process.exit(fs.readFileSync('flag.txt','utf8')==='good'?0:1)"`;
  const repaired = await repairAgent.run({ diff: "repair", contextChunks: [] }, { verifyCommand: verifyCmd, maxSteps: 4 });
  assert.equal(repaired.runOutcome?.status, "COMPLETE");
  assert.equal(repaired.runOutcome?.iterations, 3);
  assert.match(repairAgent.promptsReceived[1]!, /Verification FAILED/);

  // 2. Long-running verifyCommand is aborted by deadlineMs
  const slowVerifyAgent = new ScopedAgent(["FINAL_ANSWER: try slow verify"], dir);
  slowVerifyAgent.registerTools([{ name: "noop", description: "noop", async execute() { return "ok"; } }]);
  const start = Date.now();
  const timedOut = await slowVerifyAgent.run(
    { diff: "slow verify", contextChunks: [] },
    { verifyCommand: `node -e "setInterval(() => {}, 1000)"`, deadlineMs: 120, maxSteps: 2 }
  );
  assert.ok(Date.now() - start < 2000);
  assert.equal(timedOut.runOutcome?.status, "INCOMPLETE");
  assert.match(timedOut.summary, /exceeded deadline.*INCOMPLETE/);
});

test("parseXmlToolBlock reports mismatched or unclosed tags clearly and excludes raw tool XML from incomplete summaries", async () => {
  const mismatchedXml = `<state_update><confidence>HIGH</confidence></state_update>
<tool_call>
  <name>replace_in_file</name>
  <path>src/Home.tsx</path>
  <target><![CDATA[  const a = 1;]]></replacement>
  <replacement><![CDATA[  const a = 2;]]></replacement>
</tool_call>`;

  const agent = new TestAgent([
    mismatchedXml,
    `<tool_call><name>replace_in_file</name><path>src/Home.tsx</path><target>unclosed`,
    mismatchedXml,
  ]);
  const observedToolErrors: string[] = [];
  agent.registerTools([{
    name: "replace_in_file",
    description: "edit",
    effect: "mutate",
    async execute() { assert.fail("Malformed tool call must not execute tool"); },
  }]);

  const res = await agent.run(
    { diff: "edit Home.tsx", contextChunks: [] },
    { onToolResult: (_name, output) => observedToolErrors.push(output) }
  );

  assert.equal(res.runOutcome?.status, "INCOMPLETE");
  assert.equal(observedToolErrors.length, 3);
  assert.match(observedToolErrors[0]!, /Malformed XML.*<target>.*<\/target>.*<\/replacement>/);
  assert.match(observedToolErrors[1]!, /Malformed XML.*unclosed <tool_call>/);
  assert.ok(!res.summary.includes("<name>replace_in_file</name>"));
  assert.ok(!res.summary.includes("const a = 1;"));
});

test("extractToolCalls preserves leading indentation in target and replacement without CDATA", () => {
  const agent = new TestAgent();
  const xml = `<tool_call>
  <name>replace_in_file</name>
  <path>src/app.ts</path>
  <target>
    const x = 1;
    const y = 2;
  </target>
  <replacement>
    const x = 10;
      const y = 20;
  </replacement>
</tool_call>`;

  const calls = agent.extractToolCallsForTest(xml);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.args.target, "    const x = 1;\n    const y = 2;");
  assert.equal(calls[0]!.args.replacement, "    const x = 10;\n      const y = 20;");
});

test("reactLoop compacts earlier read_file observations after a successful file mutation", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-compact-reads-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/a.ts"), "export const oldA = 'OLD_CONTENT_MARKER';\n");
  fs.writeFileSync(path.join(dir, "src/b.ts"), "export const keepB = 'KEEP_B_MARKER';\n");

  const agent = new TestAgent([
    `<tool_call><name>read_file</name><path>src/a.ts</path></tool_call><tool_call><name>read_file</name><path>src/b.ts</path></tool_call>`,
    `<tool_call><name>replace_in_file</name><path>src/a.ts</path><target>OLD_CONTENT_MARKER</target><replacement>NEW_CONTENT_MARKER</replacement></tool_call>`,
    "FINAL_ANSWER: done",
  ], "test-gemini-key", dir);
  agent.registerTools([
    new FileReadTool(dir),
    new FileEditTool(dir, undefined, undefined, undefined, async () => true),
  ]);

  const res = await agent.run({ diff: "update a.ts", contextChunks: [] });
  assert.equal(res.runOutcome?.status, "COMPLETE");
  assert.equal(agent.promptsReceived.length, 3);

  const turn3Prompt = agent.promptsReceived[2]!;
  assert.ok(!turn3Prompt.includes("OLD_CONTENT_MARKER"));
  assert.match(turn3Prompt, /\[Compacted stale read_file output for src\/a\.ts after edit\]/);
  assert.ok(turn3Prompt.includes("KEEP_B_MARKER"));
  assert.deepEqual(res.runOutcome?.state.evidence.filesRead, ["src/a.ts", "src/b.ts"]);
});

test("BaseAgent tracks completed plan steps and nudges once if explicit plan steps remain uncompleted on FINAL_ANSWER", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-plan-steps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "src/b.ts"), "export const b = 1;\n");

  const agent = new TestAgent([
    `<tool_call><name>read_file</name><path>src/a.ts</path></tool_call><tool_call><name>read_file</name><path>src/b.ts</path></tool_call>`,
    `<tool_call><name>replace_in_file</name><path>src/a.ts</path><target>a = 1</target><replacement>a = 2</replacement></tool_call>`,
    `FINAL_ANSWER: finished a only`,
    `<state_update><step_completed>2. [MODIFY] src/b.ts</step_completed></state_update><tool_call><name>replace_in_file</name><path>src/b.ts</path><target>b = 1</target><replacement>b = 2</replacement></tool_call>`,
    `FINAL_ANSWER: completed both steps`,
  ], "test-gemini-key", dir);
  agent.registerTools([
    new FileReadTool(dir),
    new FileEditTool(dir, undefined, undefined, undefined, async () => true),
  ]);

  const res = await agent.run(
    { diff: "update a and b", contextChunks: [] },
    {
      maxSteps: 6,
      initialState: {
        evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "LOW" },
        plan: { steps: ["1. [MODIFY] src/a.ts", "2. [MODIFY] src/b.ts"], currentStepIndex: 0, completedSteps: [] },
        execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
        verification: { contractItems: [], passed: [], failed: [] },
        verdict: "IN_PROGRESS",
      },
    }
  );

  assert.equal(res.runOutcome?.status, "COMPLETE");
  assert.equal(res.runOutcome?.iterations, 5);
  assert.match(agent.promptsReceived[3]!, /uncompleted.*2\. \[MODIFY\] src\/b\.ts/i);
  assert.deepEqual(res.runOutcome?.state.plan.completedSteps, [
    "1. [MODIFY] src/a.ts",
    "2. [MODIFY] src/b.ts",
  ]);
  assert.equal(res.runOutcome?.state.plan.currentStepIndex, 2);
});

test("a passing build cannot replace observed task outcome evidence", async () => {
  const agent = new TestAgent([
    "FINAL_ANSWER: Build passed.",
    "<state_update><outcome_check><index>1</index><status>PASS</status><evidence>The message changed.</evidence></outcome_check></state_update>\nFINAL_ANSWER: Done.",
  ]);
  agent.registerTools([{ name: "noop", description: "noop", async execute() { return "ok"; } }]);
  const result = await agent.run({ diff: "Update the success message", contextChunks: [] }, {
    maxSteps: 2,
    verifyCommand: 'node -e "process.exit(0)"',
    initialState: {
      evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "LOW" },
      plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
      execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
      verification: { contractItems: ["The success message changed"], passed: [], failed: [] },
      verdict: "IN_PROGRESS",
    },
  });
  assert.equal(result.runOutcome?.status, "INCOMPLETE");
  assert.match(result.runOutcome?.reason ?? "", /success message changed/);
  assert.deepEqual(result.runOutcome?.state.verification.passed, []);
});

test("completion uses terminal outcome reports after inspecting the result", async () => {
  const agent = new TestAgent([
    "I will send FINAL_ANSWER after inspection.",
    "<tool_call><name>inspect</name></tool_call>",
    "<state_update><outcome_check><index>1</index><status>PASS</status><evidence>inspect returned Saved.</evidence></outcome_check></state_update>\nFINAL_ANSWER: Success message updated.",
  ]);
  agent.registerTools([{ name: "inspect", description: "Read the message", effect: "read", async execute() { return "Saved."; } }]);
  const result = await agent.run({ diff: "Update the success message", contextChunks: [] }, {
    maxSteps: 3,
    verifyCommand: 'node -e "process.exit(0)"',
    initialState: {
      evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "LOW" },
      plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
      execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
      verification: { contractItems: ["The success message changed"], passed: [], failed: [] },
      verdict: "IN_PROGRESS",
    },
  });
  assert.equal(result.runOutcome?.status, "COMPLETE");
  assert.equal(result.runOutcome?.iterations, 3);
  assert.deepEqual(result.runOutcome?.state.verification.outcomes, [
    { index: 1, status: "PASS", evidence: "inspect returned Saved." },
  ]);
  assert.equal(result.runOutcome?.state.verification.passed.length, 1);
});
