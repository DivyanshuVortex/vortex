#!/usr/bin/env node

import { Command } from "commander";
import pkg from "../package.json";
import { loadEnvConfig } from "./env";
import { parsePositiveInt } from "./options";
import { cacheCommand } from "./commands/cache";

const program = new Command();

program
  .name("vortex")
  .description("Developer Intelligence & PR Review Engine")
  .version(pkg.version)
  .option("--env-file <path>", "Load environment variables from a specific .env file");

program.hook("preAction", async (thisCommand, actionCommand) => {
  try {
    loadEnvConfig({ envFile: thisCommand.opts().envFile });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (actionCommand.opts().cache === false) {
    process.env.VORTEX_DISABLE_CACHE = "true";
  }

  const cmdName = actionCommand.name();
  if (["solve", "solve-issue", "review", "search"].includes(cmdName)) {
    const { default: ora } = await import("ora");
    const { default: chalk } = await import("chalk");

    console.log(`\n  ${chalk.cyan("◆")} Vortex\n`);
    const spinner = ora("Looking for model...").start();

    if (process.env.GEMINI_API_KEY || process.env.OPENROUTER_API_KEY || process.env.GROQ_API_KEY) {
      const priorityString = process.env.VORTEX_MODEL_PRIORITY;
      const { DEFAULT_MODEL_PRIORITY, Indexer, LLMCacheManager } = await import("@vortex/engine");
      let models = priorityString
        ? priorityString.split(",").map((s) => s.trim()).filter(Boolean)
        : DEFAULT_MODEL_PRIORITY;
      const newProject = actionCommand.opts().newProject;
      const workingModel = newProject ? null : await LLMCacheManager.getWorkingModel(new Indexer().workspaceRoot);
      if (workingModel && models.includes(workingModel)) {
        models = [workingModel, ...models.filter((m: string) => m !== workingModel)];
      }
      const topModel = models[0] || "gemini";
      spinner.succeed(`Model router active  ·  priority: ${topModel}\n`);
    } else {
      spinner.fail(chalk.red("No model configured"));
      console.log(`\n  Run:  ${chalk.cyan('vortex config set gemini "your_key_here"')}\n`);
      process.exit(1);
    }
  }
});

program
  .command("init")
  .description("Initialize repository intelligence, embeddings, and PR history")
  .option("--reindex", "Rebuild repository embeddings while preserving historical PR intelligence")
  .action(async (options) => {
    const { initCommand } = await import("./commands/init.js");
    return initCommand(options);
  });

program
  .command("search")
  .description("Search the indexed codebase semantically and get an AI explanation")
  .requiredOption("-q, --query <text>", "Search query")
  .option("-l, --limit <number>", "Number of results to consider", parsePositiveInt, 20)
  .option("--expand-query", "Expand the search query using the LLM for better recall")
  .option("--no-cache", "Disable LLM response caching")
  .action(async (options) => {
    const { searchCommand } = await import("./commands/search.js");
    return searchCommand(options);
  });

program
  .command("review")
  .description("Review your changes using repository intelligence and historical PR patterns")
  .option("--pr <number>", "Pull request number", parsePositiveInt)
  .option("--no-cache", "Disable LLM response caching")
  .action(async (options) => {
    const { reviewCommand } = await import("./commands/review.js");
    return reviewCommand(options);
  });

program
  .command("issue")
  .description("Analyze a GitHub issue, locate relevant codebase files, and propose a fix")
  .requiredOption("--id <number>", "Issue number", parsePositiveInt)
  .option("--no-cache", "Disable LLM response caching")
  .action(async (options) => {
    const { issueCommand } = await import("./commands/issue.js");
    return issueCommand(options);
  });

program
  .command("graph")
  .description("Generate a Mermaid JS dependency graph of the project or a specific file")
  .option("--file <path>", "Filter graph to only include dependencies for a specific file")
  .option("--detailed", "Include individual functions and classes in the graph instead of just files")
  .action(async (options) => {
    const { graphCommand } = await import("./commands/graph.js");
    return graphCommand(options);
  });

program
  .command("solve")
  .description("Autonomously solve a task by writing code and executing commands")
  .argument("<prompt>", "The task you want the autonomous agent to solve")
  .option("--auto-approve", "Skip interactive prompts for file writes and shell commands")
  .option("--max-steps <number>", "Maximum number of agent loop iterations", parsePositiveInt, 30)
  .option("--new-project <folder>", "Create a new project folder and initialize git before solving")
  .option("--verify [command]", "Run a verification command after completion (e.g., 'npm run check-types'). Agent will self-correct on failure.")
  .action(async (prompt, options) => {
    const { solveCommand } = await import("./commands/solve.js");
    return solveCommand(prompt, options);
  });

program
  .command("solve-issue")
  .description("Autonomously solve a GitHub issue using local RAG context")
  .requiredOption("--id <number>", "Issue number", parsePositiveInt)
  .option("--auto-approve", "Skip interactive prompts for file writes and shell commands")
  .option("--max-steps <number>", "Maximum number of agent loop iterations", parsePositiveInt, 30)
  .option("--verify [command]", "Run a verification command after completion. Agent will self-correct on failure.")
  .action(async (options) => {
    const { solveIssueCommand } = await import("./commands/solve-issue.js");
    return solveIssueCommand(options);
  });

const configCmd = new Command("config").description("Manage global configuration");
configCmd
  .command("set <provider> <value>")
  .description("Set a configuration value")
  .action(async (provider, value) => {
    const { configSet } = await import("./commands/config.js");
    return configSet(provider, value);
  });
configCmd
  .command("list")
  .description("List all configuration values")
  .action(async () => {
    const { configList } = await import("./commands/config.js");
    return configList();
  });
program.addCommand(configCmd);

program.addCommand(cacheCommand);

void program.parseAsync(process.argv);
