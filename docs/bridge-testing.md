# How to test Vortex with the three-agent AI bridge

This guide shows you how to connect Vortex to an external AI agent over the local file bridge, run tiered CLI tasks in T3 Code without remote API calls, and audit Vortex with an independent critic agent.

## How the bridge works

When you pass `--bridge [dir]` (or set `VORTEX_BRIDGE_DIR`) to the CLI, `preAction` in `packages/cli/src/index.ts` enables manual mode and registers `defaultBridgeLLMRelay` from `packages/engine/src/llm/manual-relay.ts`. Inside `packages/engine/src/llm/llm.ts`, `generateWithRetry` skips remote model retries and response caching, and routes every prompt through `runManualLLMRelay`.

For each LLM turn, `defaultBridgeLLMRelay` performs these steps:

1. Creates the bridge directory (default `/tmp/vortex-ai-bridge`) if it does not exist.
2. Writes a JSON payload to `.<id>.req.json.tmp` and renames it atomically to `<id>.req.json`.
3. Watches the bridge directory with `fs.watch` and a `150ms` fallback poll until `<id>.res.txt` exists and contains non-whitespace text.
4. Returns the trimmed contents of `<id>.res.txt` to the caller (`IntelligenceAgent`, `BaseAgent`, or `SynthesizerAgent`).

Each `<id>.req.json` file matches `ManualLLMRequest`:

```json
{
	"id": "1798743360601-175436-3",
	"sequence": 3,
	"label": "Vortex",
	"systemPrompt": "You are Vortex...",
	"prompt": "## Available Tools...",
	"createdAt": "2026-12-31T18:27:02.884Z"
}
```

`systemPrompt` appears only when the caller passes `GenerateOptions.systemPrompt` (such as `BaseAgent` and `SynthesizerAgent`). Passing `--manual-llm` without `--bridge` uses `defaultManualLLMRelay` to prompt on `stdin` until you enter a line containing `END_AI_RESPONSE`.

## Set up the three-agent workflow in T3 Code

Run three agents with strict boundaries so each test exposes real Vortex weaknesses:

1. **Agent 1 (CLI runner):** Owns the target repository, runs `vortex` commands with `--bridge`, checks `git diff` and project builds afterward, and collects prompt telemetry (`systemPrompt` length, chunk count, observation compaction, and `AgentState.plan`).
2. **Agent 2 (Bridge responder):** Watches the bridge directory for unanswered `*.req.json` files and writes each matching `*.res.txt` reply using only the prompt sent by Vortex.
3. **Agent 3 (Independent solver and harsh critic):** Starts only after Agent 1 and Agent 2 finish. Agent 3 solves the exact same task directly in a clean checkout of the target repository without Vortex, compares its own result against Vortex's output, and writes a blunt audit of what Vortex missed or broke.

To keep tests honest, Agent 2 must not read files directly in the target repository. If a file was missed by retrieval or `filesToRead`, Agent 2 must issue `read_file`, `grep_search`, or `rag_search` tool calls through `<id>.res.txt` so Vortex retrieves the file itself.

## Task difficulty levels (E, M, H)

Pick tasks by scope so you test UI work, multi-file debugging, and large refactors separately:

| Level | Scope | Target files | Status | Example task |
| :--- | :--- | :--- | :--- | :--- |
| **E (Easy)** | UI, copy, or theme changes | 2 to 4 files | Active | Translate the front page to Hindi and update theme tokens, navbar, footer, and button styles. |
| **M (Medium)** | Real bugs or performance fixes requiring deep tracing | 4 to 6 files | Active | Fix a stale auth/cache bug or N+1 query spanning route handlers, hooks, state context, and UI. |
| **H (Hard)** | Cross-cutting architecture or feature work | 9 to 15 files | Ignored for now | Add a full end-to-end feature across DB schema, server routes, client state, and multiple pages. |

## Run a bridged solve task

First, build Vortex so `packages/cli/dist/index.mjs` matches your latest source changes:

```bash
pnpm --filter @vortex-ai/cli... build
```

### Step 1: Index the target repository and clear the bridge directory

Run these commands in the target repository as the CLI runner agent:

```bash
rm -rf /tmp/vortex-ai-bridge
mkdir -p /tmp/vortex-ai-bridge
node /home/divyanshu/OSS/p/vortex/packages/cli/dist/index.mjs init
```

### Step 2: Start the bridge responder watcher

In the bridge responder agent, run a zero-CPU watcher that wakes as soon as a `.req.json` file arrives without a matching `.res.txt`:

```bash
node -e '
const fs = require("node:fs");
const path = require("node:path");
const dir = "/tmp/vortex-ai-bridge";
function check() {
  const files = fs.readdirSync(dir).filter(f => f.endsWith(".req.json") && !f.startsWith(".")).sort();
  for (const f of files) {
    const id = f.slice(0, -".req.json".length);
    if (!fs.existsSync(path.join(dir, id + ".res.txt"))) {
      console.log("NEW_BRIDGE_REQUEST " + path.join(dir, f));
      process.exit(0);
    }
  }
}
check();
fs.watch(dir, () => check());
setInterval(check, 500);
'
```

### Step 3: Execute CLI tasks against the target repository

As the CLI runner agent, run any supported command (`solve`, `solve-issue`, `review`, or `search`) with `--bridge`:

```bash
node /home/divyanshu/OSS/p/vortex/packages/cli/dist/index.mjs \
  --bridge /tmp/vortex-ai-bridge \
  solve "Convert the front_page in hindi and redesign it with yellow and black color" \
  --auto-approve \
  --verify "npm --prefix Client run build"
```

### Step 4: Answer each request in `<id>.res.txt`

When the watcher reports a new `<id>.req.json`, the bridge responder inspects `label`, `systemPrompt`, and `prompt`, writes `<id>.res.txt` using the format expected for that stage, and restarts the watcher until the CLI command exits.

| Stage (`label`) | Input to inspect | Expected response format in `<id>.res.txt` |
| :--- | :--- | :--- |
| `IntelligenceAgent` (query extraction) | `Task (JSON)` line at end of `prompt` | JSON array of zero to two doc search strings, such as `[]` |
| `IntelligenceAgent` (planner) | `# Task` and `Retrieved evidence (JSON)` | JSON object with `summary`, `filesToRead`, and `steps` |
| `Vortex` (working turn) | `USER TASK`, `OBSERVATIONS`, `CURRENT AGENT STATE` | `<state_update>` plus `<tool_call>` XML blocks (wrap edits in `<![CDATA[...]]>`) |
| `Vortex` (terminal turn) | Verification output and `CURRENT AGENT STATE` | `<state_update><verdict>COMPLETE</verdict></state_update>` plus standalone `FINAL_ANSWER` |
| `ReviewOrchestrator` or `SynthesizerAgent` | Diff, specialist findings, and context evidence | Valid JSON matching the schema in `prompt` |

After the CLI exits, Agent 1 records `git diff` in the target repository, runs the project build or runtime checks, collects `.req.json` sizes and `CURRENT AGENT STATE` progression across turns, and reverts Vortex's edits in the target repository so Agent 3 starts from a clean baseline.

### Step 5: Run Agent 3 (independent solve and raw Vortex critique)

Activate Agent 3 after Agent 1 and Agent 2 finish. Give Agent 3:

- The exact task prompt given to Vortex.
- Vortex's final `git diff`, build output, and all `*.req.json` / `*.res.txt` files from the bridge directory.
- A clean checkout (or branch) of the target repository with Vortex's changes reverted.

Agent 3 must perform these steps:

1. **Solve the task directly without Vortex:** Inspect the codebase, implement the fix or UI change itself, and run the project build or tests.
2. **Compare both solutions:** Diff Vortex's patch against Agent 3's direct patch. Flag every file Vortex missed, every unnecessary or broken edit, and every regression or unverified edge case.
3. **Audit Vortex without sugar-coating:** Inspect the captured `*.req.json` and `*.res.txt` logs and report concrete flaws in Vortex itself, mapped to exact files in `packages/retrieval`, `packages/engine`, `packages/cli`, and `packages/shared`. Check these failure areas explicitly:
   - Did RAG miss the primary target files or waste slots on duplicate chunks?
   - Did `systemPrompt`, tool contracts, or observations waste tokens or confuse the model?
   - Did `AgentState.plan` catch skipped steps, or did `FINAL_ANSWER` pass despite incomplete work?
   - Did Vortex's edit tools, prompts, or verification gate introduce bugs that a direct solve avoided?
4. **Propose exact Vortex fixes:** List concrete code changes in Vortex ranked by impact, then revert Agent 3's own edits in the target repository.

## Remove the bridge workaround when finished

Keep the bridge code active only while running bridge tests. When the user asks to remove the bridge workaround after testing completes, delete the temporary relay and leave permanent Vortex pipeline fixes intact:

1. Remove `packages/engine/src/llm/manual-relay.ts` and its re-export in `packages/engine/src/index.ts`.
2. Remove the `isManualLLMMode` and `runManualLLMRelay` branches from `packages/engine/src/llm/llm.ts`.
3. Remove the `--manual-llm` and `--bridge` options and `preAction` relay registration from `packages/cli/src/index.ts`.
4. Clear old build chunks and rebuild so no stale bridge code remains in `dist/`:

```bash
rm -rf packages/*/dist
pnpm --filter @vortex-ai/cli... build
```

5. Verify `pnpm -r check-types` and `pnpm -r test` pass, and confirm `grep -rnE 'manual-relay|bridge|manual-llm|MANUAL_LLM|BRIDGE_DIR' packages/*/src packages/*/dist` returns no matches.
