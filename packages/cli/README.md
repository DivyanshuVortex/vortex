# `@vortex-ai/cli`

Command-line interface for Vortex: local hybrid code search, PR and diff review, GitHub issue analysis, dependency graphing, and an autonomous coding agent.

## Installation

```bash
npm install -g @vortex-ai/cli
```

Requires Node.js `>=18`.

## Configuration

Store API keys in `~/.vortexenv` (file mode `0600`) using `vortex config`:

```bash
vortex config set gemini "your_gemini_key_here"
vortex config set groq "your_groq_key_here"
vortex config set openrouter "your_openrouter_key_here"
vortex config set tavily "your_tavily_key_here"
vortex config list
```

At least one LLM provider key (`GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`) is required for `search`, `review`, `issue`, `solve`, and `solve-issue`. `TAVILY_API_KEY` enables `web_search` during `solve`. `GITHUB_TOKEN` is recommended for GitHub API commands.

Environment variables resolve in this order:

1. `process.env`
2. `~/.vortexenv`
3. `--env-file <path>`

`vortex` does not auto-load `.env` files from the working directory.

## Commands

Global option:

- `--env-file <path>`: Load variables from a specific env file.

Available commands:

- `vortex init [--reindex]`
  Indexes the repository into `.vortex.db`, `.vortex-bm25.json`, and optional `.vortex-hnsw.*` files, and adds those paths to `.gitignore`. Indexing runs MiniLM embeddings locally and needs no LLM API key.
- `vortex search -q <query> [-l <number>] [--expand-query] [--no-cache]`
  Runs hybrid search (vector, BM25, dependency graph, and cross-encoder reranking) and answers with retrieved code chunks and recalled project memory.
- `vortex review [--pr <number>] [--no-cache]`
  Reviews a GitHub PR (`--pr`) or uncommitted local changes (`git diff HEAD`). Grounds file citations in both security and architecture findings before synthesizing the final report.
- `vortex issue --id <number> [--no-cache]`
  Fetches a GitHub issue and comments, retrieves relevant code with hybrid search, and prints a fix plan.
- `vortex graph [--file <path>] [--detailed]`
  Prints a Mermaid dependency graph for the repository or a single file.
- `vortex solve <prompt> [--auto-approve] [--max-steps <number>] [--new-project <folder>] [--verify [command]]`
  Plans and executes code edits using local workspace tools (`read_file`, `write_file`, `replace_in_file`, `grep_search`, `shell_execute`, `rag_search`, `web_search`, `undo_last_edit`, `rollback_edits`). Default `--max-steps` is `30`. Passing `--verify` without a command runs auto-discovered `package.json` verification scripts (`build`, `check-types`, `typecheck`, `lint`, `test`). Exits with code `1` if the run ends `INCOMPLETE` or errors.
- `vortex solve-issue --id <number> [--auto-approve] [--max-steps <number>] [--verify [command]]`
  Fetches a GitHub issue, gathers hybrid context from the repository index, and runs `solve`.
- `vortex config set <provider> <value>` and `vortex config list`
  Sets or lists masked keys in `~/.vortexenv` (`gemini`, `groq`, `openrouter`, and `tavily`).
- `vortex cache stats` and `vortex cache clear`
  Shows or clears the current repository's LLM cache stored in `.vortex.db`.

## Local index files

`vortex init` creates and gitignores these files in the repository root:

- `.vortex.db`: Chunks, embeddings, dependency edges, project memory, review history, and LLM cache.
- `.vortex-bm25.json`: Keyword search index.
- `.vortex-hnsw.bin` and `.vortex-hnsw.map.json`: Optional native HNSW vector index and label map.
- `.vortex-index-generation.json`: Index generation marker used to detect stale or interrupted updates.

## Safety notes

- File and grep tools enforce repository-root containment and block access to `.env` and `.vortexenv` secrets.
- Shell commands run with a 120-second default timeout, a 1 MiB output limit, and API keys stripped from the child environment.
- Existing files must be read in the current `solve` run before they can be edited.
- Non-TTY `solve` and `solve-issue` invocations without `--auto-approve` exit with code `1` rather than hanging on approval prompts.

For architecture and development details, see the [root README](../../README.md).
