import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BaseAgent, ExtractedToolCall } from "./base-agent";
import { AgentInput, AgentOutput } from "./types";
import { AgentTool, ToolExecutionResult } from "../tools/tool-types";
import { FileReadTool } from "../tools/file-read-tool";

class TestAgent extends BaseAgent {
  readonly name = "TestAgent";
  readonly systemPrompt = "Test system prompt";
  public promptsReceived: string[] = [];
  private responses: string[];

  constructor(responses: string[] = [], apiKey: string | undefined = "test-gemini-key") {
    super(apiKey);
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
});
