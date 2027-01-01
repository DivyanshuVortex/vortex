import ora from "ora";
import * as readline from "node:readline/promises";
import { execFileSync, execSync } from "child_process";
import chalk from "chalk";
import * as fs from "fs";
import * as path from "path";
import {
  AutonomousAgent,
  FileReadTool,
  FileWriteTool,
  FileEditTool,
  EditJournal,
  EditHistoryTool,
  ShellExecuteTool,
  GrepTool,
  RagSearchTool,
  WebSearchTool,
  ApprovalCallback,
  AgentContextChunk,
  IntelligenceAgent,
  Indexer,
  readTaskEvidence,
  selectTaskEvidence,
  formatLLMUsage,
  discoverRepoConventions
} from "@vortex/engine";
import { openDatabase } from "@vortex/db";
import { getGitRoot, isGitRepo } from "@vortex/git";
import { ensureVortexGitignore } from "../utils/gitignore";

export async function solveCommand(prompt: string, options: { autoApprove?: boolean; maxSteps?: number; contextChunks?: AgentContextChunk[]; newProject?: string; verify?: string | boolean } = {}) {
  if (!options.autoApprove && !process.stdin.isTTY) {
    console.error("Approval required: use an interactive terminal or pass --auto-approve to solve.");
    process.exitCode = 1;
    return;
  }

  let cwd = process.cwd();

  if (options.newProject) {
    const projectPath = path.resolve(cwd, options.newProject);
    if (!fs.existsSync(projectPath)) {
      fs.mkdirSync(projectPath, { recursive: true });
      console.log(chalk.green(`\nCreated new project folder: ${projectPath}`));
    }
    cwd = projectPath;
    process.chdir(cwd);

    if (!fs.existsSync(path.join(cwd, ".git"))) {
      try {
        execSync("git init", { cwd, stdio: "ignore" });
        console.log(chalk.green(`Initialized empty Git repository in ${cwd}`));
      } catch (e) {
        console.error(chalk.red("Failed to initialize git repository."));
      }
    }
    if (ensureVortexGitignore(cwd)) {
      console.log(chalk.gray("Updated .gitignore with Vortex files"));
    }
  }

  let rootPath = cwd;

  if (isGitRepo(cwd)) {
    rootPath = getGitRoot(cwd);
  }

  console.log(`\n  ${chalk.cyan('◆')} Vortex  ·  solve\n`);

  await openDatabase(rootPath);

  const spinner = ora("Reading codebase...").start();

  try {
    const indexer = new Indexer(rootPath);
    const agent = new AutonomousAgent(undefined, rootPath);

    const directEvidence = readTaskEvidence(rootPath, prompt);
    let retrieved = [...(options.contextChunks ?? [])];
    if (retrieved.length === 0) {
      try {
        const relevantContext = await indexer.hybridSearch(prompt, 15);
        retrieved = relevantContext.map(res => ({
          file: res.chunk.file,
          symbolPath: res.chunk.symbolPath || "anonymous",
          content: res.chunk.content,
          kind: res.chunk.kind || "unknown",
          startLine: res.chunk.startLine,
          endLine: res.chunk.endLine,
        }));
      } catch (e) {
        console.warn(chalk.yellow("⚠️ Could not search vector store. Did you run 'vortex init'?"));
      }
    }

    const intelligenceAgent = new IntelligenceAgent(undefined, rootPath);
    const webSearchTool = process.env.TAVILY_API_KEY?.trim() ? new WebSearchTool() : undefined;
    if (webSearchTool) {
      spinner.text = "Checking whether external documentation is needed...";
      const webQueries = await intelligenceAgent.extractWebSearchQueries(prompt);
      for (const query of webQueries) {
        const result = await webSearchTool.executeStructured({ query });
        if (result.status === "error") {
          console.warn(chalk.yellow(result.output));
          break;
        }
        if (!result.output.startsWith("Search sources")) continue;
        retrieved.push({
          file: "Web Search Result",
          symbolPath: query,
          content: result.output,
          kind: "web_search",
        });
      }
    }

    spinner.text = "Planning approach...";
    const planningEvidence = selectTaskEvidence(rootPath, prompt, directEvidence, retrieved);
    const executionPlanStr = await intelligenceAgent.generateExecutionPlan(prompt, planningEvidence);
    
    let planSummary = "task";
    let stepCount = 0;
    let executionPlan = "";
    let planSteps: string[] = [];
    let filesToRead: string[] = [];
    let outcomeChecks: string[] = [];
    try {
      const parsedPlan = JSON.parse(executionPlanStr);
      planSummary = parsedPlan.summary || planSummary;
      if (Array.isArray(parsedPlan.steps)) {
        stepCount = parsedPlan.steps.length;
        planSteps = parsedPlan.steps.map((s: any, i: number) => {
          if (typeof s === "string") return `${i + 1}. ${s}`;
          return `${i + 1}. [${(s.action || "MODIFY").toUpperCase()}] ${s.file || "General"}`;
        });
        executionPlan = parsedPlan.steps.map((s: any, i: number) => {
          if (typeof s === "string") return `${i + 1}. ${s}`;
          const desc = s.description ? s.description.replace(/\n/g, "\n   ") : "";
          return `${i + 1}. [${(s.action || "MODIFY").toUpperCase()}] ${s.file || "General"}\n   ${desc}`;
        }).join("\n\n");
      } else {
        executionPlan = executionPlanStr;
      }
      if (Array.isArray(parsedPlan.filesToRead)) {
        filesToRead = parsedPlan.filesToRead.filter((file: unknown) => typeof file === "string").slice(0, 12);
      }
      if (Array.isArray(parsedPlan.outcomeChecks)) {
        outcomeChecks = [...new Set<string>(parsedPlan.outcomeChecks.flatMap((check: unknown) =>
          typeof check === "string" && check.trim() ? [check.trim().slice(0, 400)] : []
        ))].slice(0, 6);
      }
    } catch {
      executionPlan = executionPlanStr;
    }

    const readTool = new FileReadTool(rootPath);
    const plannedEvidence = readTaskEvidence(rootPath, prompt, filesToRead);
    const executionEvidence = selectTaskEvidence(rootPath, prompt, [...directEvidence, ...plannedEvidence], retrieved);

    spinner.stopAndPersist({ symbol: chalk.green('✔'), text: `Plan ready  ·  ${planSummary}  (${stepCount} steps)\n` });

    console.log(`\n${chalk.cyan.dim("─── Execution Plan ───")}`);
    console.log(chalk.gray(executionPlan));
    if (outcomeChecks.length) {
      console.log(chalk.gray("\nOutcome checks\n" + outcomeChecks.map(check => `- ${check}`).join("\n")));
    }
    console.log(`${chalk.cyan.dim("──────────────────────")}\n`);

    if (!options.autoApprove) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await rl.question(`  Proceed? (Y/n/edit) › `);
        if (answer.toLowerCase() === 'n') {
          console.log(chalk.red('\n  ✖ Task aborted by user.\n'));
          return;
        } else if (answer.toLowerCase() === 'edit') {
          const edits = await rl.question(`  Enter instructions › `);
          if (edits.trim()) {
            executionPlan += `\n\n### User Modifications\n${edits.trim()}`;
          }
        }
      } finally {
        rl.close();
      }
    }

    const enrichedPrompt = `Original Task:\n${prompt}\n\nExecution Plan generated by Architect:\n${executionPlan}`;

    console.log(`\n  ${chalk.cyan('◆')} Vortex  ·  solving\n`);
    spinner.start("Initializing agent...");

    const approvalCallback: ApprovalCallback = async (action: string, description: string): Promise<boolean> => {
      if (options.autoApprove) return true;

      const currentText = spinner.text;
      spinner.stop();

      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let question = "";
      if (action === "shell_execute") {
        question = `\n${chalk.yellow('⚠️ Agent wants to execute command:')}\n> ${description}\nAllow? (y/N) `;
      } else if (action === "write_file") {
        question = `\n${chalk.yellow('⚠️ Agent wants to overwrite file:')} ${description}\nAllow? (y/N) `;
      } else {
        question = `\n${chalk.yellow('⚠️ Agent wants to perform action:')} ${action} on ${description}\nAllow? (y/N) `;
      }

      const answer = await rl.question(question);
      rl.close();

      spinner.start(currentText);
      return answer.toLowerCase() === "y" || answer.toLowerCase() === "yes";
    };


    const syncFiles = indexer.syncWorkspaceFiles.bind(indexer);
    const journal = new EditJournal(rootPath);
    agent.registerTools([
      readTool,
      new FileWriteTool(rootPath, undefined, undefined, undefined, approvalCallback, journal, syncFiles),
      new FileEditTool(rootPath, undefined, undefined, undefined, approvalCallback, journal, syncFiles),
      new EditHistoryTool(journal, "undo_last_edit", approvalCallback, undefined, undefined, undefined, syncFiles),
      new EditHistoryTool(journal, "rollback_edits", approvalCallback, undefined, undefined, undefined, syncFiles),
      new ShellExecuteTool(rootPath, approvalCallback),
      new GrepTool(rootPath),
      new RagSearchTool({ search: (query, config, signal) => indexer.hybridSearch(query, config?.topK, signal) }),
      ...(webSearchTool ? [webSearchTool] : []),
    ]);

    const initialState = {
      evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: 'LOW' as any },
      plan: { steps: planSteps, currentStepIndex: 0, completedSteps: [] },
      execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
      verification: { contractItems: outcomeChecks, passed: [], failed: [] },
      verdict: 'IN_PROGRESS' as any
    };

    let verifyCmd = typeof options.verify === "string" ? options.verify : undefined;
    if (options.verify === true) {
      const plan = discoverRepoConventions(cwd).verificationPlan;
      verifyCmd = plan.map(({ command }) => command).join(" && ") || undefined;
      if (!verifyCmd) {
        console.warn(chalk.yellow("No repository verification commands found. Pass --verify with an explicit command."));
      }
    }

    const result = await agent.run(
      {
        diff: enrichedPrompt,
        contextChunks: executionEvidence,
      },
      {
        initialState,
        maxSteps: options.maxSteps,
        verifyCommand: verifyCmd,
        onToolCall: (toolName, args) => {
          if (toolName === "write_file") {
            spinner.text = `Writing ${args.path}...`;
          } else if (toolName === "read_file") {
            spinner.text = `Inspecting ${args.path}...`;
          } else if (toolName === "shell_execute") {
            spinner.text = `Running verification...`;
          } else {
            spinner.text = `Using ${toolName}...`;
          }
        },
        onToolResult: (toolName, toolResult) => {
          if (toolName === "undo_last_edit" || toolName === "rollback_edits") {
            spinner.stop();
            console.log(toolResult);
            spinner.start("Thinking...");
          }
          if ((toolName === "write_file" || toolName === "replace_in_file") && toolResult.startsWith("Success")) {
            spinner.stop();
            try {
              let filePath = "";
              const matchWrite = toolResult.match(/Wrote to (.*?) successfully/);
              const matchReplace = toolResult.match(/target block in (.*?) successfully/);
              
              if (matchWrite && matchWrite[1]) filePath = matchWrite[1].trim();
              else if (matchReplace && matchReplace[1]) filePath = matchReplace[1].trim();

              if (filePath) {
                let additions = '0';
                let deletions = '0';
                const diffOut = execFileSync("git", ["diff", "--numstat", "--", filePath], { cwd: rootPath, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
                
                if (diffOut) {
                  const diffParts = diffOut.split(/\s+/);
                  additions = diffParts[0] || '0';
                  deletions = diffParts[1] || '0';
                } else {
                  try {
                    const fullPath = path.resolve(rootPath, filePath);
                    const content = fs.readFileSync(fullPath, "utf-8");
                    additions = content.split('\n').length.toString();
                  } catch (e) {}
                }
                
                const actionText = toolName === "replace_in_file" ? "Editing" : "Writing";
                console.log(`  ${chalk.cyan('●')} ${actionText} ${filePath}`);
                console.log(`    ${chalk.green(`+ ${additions} lines`)}  ·  ${chalk.red(`- ${deletions} lines`)}\n`);
              }
            } catch (e) {
            }
            spinner.start("Thinking...");
          }
        }
      }
    );

    const iterationCount = result.runOutcome?.iterations ?? 1;
    let filesChangedCount = result.runOutcome?.state.execution.filesModified.length ?? 0;
    try {
      const statOut = execSync(`git diff --shortstat`, { cwd: rootPath, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
      const filesMatch = statOut.match(/(\d+) file/);
      if (filesMatch && filesMatch[1]) {
        filesChangedCount = Math.max(filesChangedCount, parseInt(filesMatch[1], 10));
      }
    } catch (e) {}

    spinner.stop();
    const isIncomplete = result.runOutcome?.status === 'INCOMPLETE';

    if (isIncomplete) {
      process.exitCode = 1;
      const reason = result.runOutcome?.reason || 'stopped or failed';
      console.log(`\n  ${chalk.red('✖')} Task incomplete  ·  ${reason}  ·  ${iterationCount} iterations`);
    } else {
      console.log(`\n  ────────────────────────────────────────`);
      console.log(`  ${chalk.green('✔')} Task complete  ·  ${filesChangedCount} files modified  ·  ${iterationCount} iterations`);
      console.log(`  ────────────────────────────────────────\n`);
    }

    if (result.summary) {
      console.log(`  ${result.summary.trim()}\n`);
    }

    console.log(`  ${chalk.gray(formatLLMUsage())}\n`);

  } catch (err: any) {
    process.exitCode = 1;
    spinner.fail("Agent encountered an error");
    console.error(err.message);
  }
}
