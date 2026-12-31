# Vortex

Vortex is a local-first CLI and code intelligence engine that indexes a repository, answers codebase questions, reviews pull requests and local diffs, analyzes GitHub issues, and runs an autonomous coding agent in your terminal.

## Quick start

### Installation

Install the CLI globally:

```bash
npm install -g @vortex-ai/cli
```

### Configuration

Vortex needs at least one LLM provider key (`GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`). You can also store a Tavily key for `web_search` and a GitHub token for private repositories or higher API rate limits.

```bash
vortex config set gemini "your_gemini_key_here"
vortex config set groq "your_groq_key_here"
vortex config set openrouter "your_openrouter_key_here"
vortex config set tavily "your_tavily_key_here"
vortex config list
```

Configuration values load in this order:

1. `process.env`
2. `~/.vortexenv` (created with mode `0600` by `vortex config set`)
3. `--env-file <path>` passed on the command line

Vortex does not auto-load arbitrary `.env` files from the current working directory.

Optional environment variables:

- `VORTEX_MODEL_PRIORITY`: Comma-separated model list overriding the default Gemini, Groq, and OpenRouter fallback order.
- `VORTEX_DISABLE_CACHE=true`: Disables the project LLM response cache.
- `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`: Credentials and repository overrides for `review`, `issue`, and `solve-issue`.

### First commands

`vortex init` requires Node.js and write access to the repository. It uses Git to list tracked files when inside a repository and walks the directory directly otherwise. Embeddings run locally with `Xenova/all-MiniLM-L6-v2` (accelerated via `onnxruntime-node`), which downloads and caches the model on first run if it is not already cached. Indexing requires no LLM API key.

Tree-sitter parsers and HNSW vector indexing are optional native add-ons whose source builds can require Python and a C++ toolchain. When those add-ons are absent, Vortex parses JavaScript and TypeScript with the TypeScript compiler API, parses other languages with the sliding-window fallback parser, and runs exact cosine similarity search over embeddings stored in SQLite.

```bash
# 1. Build local chunks, embeddings, BM25, and dependency edges
vortex init

# 2. Search the repository and get a grounded explanation
vortex search -q "How does authorization work?" --expand-query

# 3. Review local uncommitted changes or a GitHub pull request
vortex review
vortex review --pr 42

# 4. Run the autonomous coding agent with verification
vortex solve "Refactor the auth middleware to validate JWTs" --verify
```

At the end of `search`, `review`, `solve`, and `solve-issue`, Vortex prints LLM call counts, cache hits, and input and output token totals.

## Commands

Global option:

- `--env-file <path>`: Load environment variables from a specific file without overriding `process.env` or `~/.vortexenv`.

Command reference:

- `vortex init [--reindex]`: Indexes tracked or scanned files into SQLite, BM25, and optional HNSW, then adds Vortex index paths to `.gitignore`.
- `vortex search -q <text> [-l <number>] [--expand-query] [--no-cache]`: Runs hybrid retrieval and answers using retrieved code chunks and recalled project memory. Default limit is `20`.
- `vortex review [--pr <number>] [--no-cache]`: Reviews a pull request when `--pr` is set, or `git diff HEAD` otherwise. Recalls project memory, runs security and architecture analysis, grounds file citations, and synthesizes a final report.
- `vortex issue --id <number> [--no-cache]`: Fetches a GitHub issue and its comments, retrieves relevant code with hybrid search, and prints an implementation analysis.
- `vortex graph [--file <path>] [--detailed]`: Outputs a Mermaid dependency graph for the repository or a single file.
- `vortex solve <prompt> [--auto-approve] [--max-steps <number>] [--new-project <folder>] [--verify [command]]`: Plans and executes code edits with workspace tools. Default `--max-steps` is `30`. Passing `--verify` without a command auto-discovers build, type-check, lint, and test scripts from `package.json`.
- `vortex solve-issue --id <number> [--auto-approve] [--max-steps <number>] [--verify [command]]`: Fetches a GitHub issue, gathers hybrid context, and delegates the fix to `solve`.
- `vortex config set <provider> <value>` and `vortex config list`: Manages keys in `~/.vortexenv` for `gemini`, `groq`, `openrouter`, and `tavily`.
- `vortex cache stats` and `vortex cache clear`: Inspects or clears the project-scoped LLM response cache.

### Search and query expansion

`vortex search` passes the original query (plus up to 4 LLM-generated variants when `--expand-query` is set) through `Indexer.plannedHybridSearch`. Candidate sets are merged by stable chunk ID keeping each chunk's highest score, reranked once against the original query with `Xenova/ms-marco-MiniLM-L-6-v2`, and filtered to at most `3` chunks per file within a `12,000`-token budget. Long chunks are sampled from the start, middle, and end before cross-encoder scoring so declarations and closing logic remain visible.

## Architecture

Vortex separates code indexing, retrieval, context assembly, LLM/tool execution, and agent loops across five pipeline stages.

```mermaid
flowchart TD
    CLI[Vortex CLI] --> Indexer[Engine Indexer]
    CLI --> Context[Context and Memory]
    CLI --> Review[ReviewOrchestrator]
    CLI --> Agent["AutonomousAgent and BaseAgent"]

    subgraph Chunking and Indexing
        Indexer --> Scanner[Scanner and Classifier]
        Scanner --> Parsers["TS, Tree-sitter, and Fallback Parsers"]
        Parsers --> Embedder[Local MiniLM Embedder]
        Embedder --> Store[SQLite and Optional HNSW]
        Parsers --> BM25[BM25 Index]
    end

    subgraph Retrieval
        Retriever[HybridRetriever] --> Store
        Retriever --> BM25
        Retriever --> Graph[GraphRetriever]
        Retriever --> Reranker[Cross-Encoder Reranker]
    end

    subgraph Engine and Tools
        Agent --> Tools["File, Grep, Shell, RAG, Web, and Undo Tools"]
        Tools --> Indexer
        Agent --> LLM[Model Router and Project Cache]
        Review --> LLM
    end

    Review --> Grounding[Citation Grounding]
    Grounding --> Synth[SynthesizerAgent]
```

### 1. Chunking pipeline (`packages/retrieval/src/chunking`, `packages/engine/src/indexer.ts`)

`Indexer.indexRepository` discovers files via Git tracked listings or `scanFiles`, applying `.gitignore`, `.vortexignore`, and built-in exclusions consistently on both paths. `classifyFile` assigns a category and `shouldEmbed` policy: source, test, config, and documentation chunks are embedded, while lockfiles remain `metadata-only` and stay keyword-searchable with `embedding: null`. AST parsers cover TypeScript and JavaScript via the TypeScript compiler API and Python, Go, Rust, Java, C, and C++ via `tree-sitter`, with a sliding-window fallback parser for other files. Dependency edges in `ChunkDependency` are resolved in bounded batches after all chunks and stale-file deletions are committed.

### 2. Retrieval pipeline (`packages/retrieval/src/indexing`, `packages/retrieval/src/search`)

`HybridRetriever` combines vector similarity (HNSW or exact SQLite scan) and `BM25Index` keyword search, fuses them with weighted Reciprocal Rank Fusion and exact-symbol definition boosting (`fuseRankedResults`), expands dependency neighbors with `GraphRetriever`, and reranks candidates with `CrossEncoderReranker` (tokenizing query and chunk as a pair, falling back to fused ranking if unavailable). All CLI entry points (`search`, `issue`, `review`, `solve`, `solve-issue`, and `rag_search`) query the same project-scoped `Indexer` and automatically recover missing derived index files when needed.

### 3. Context augmentation (`packages/engine/src/context`)

`MemoryService` stores and recalls review summaries, architectural decisions, and known bugs in the project's SQLite database. `formatContextEvidence` serializes repository code, web excerpts, and recalled memory into a uniform structured evidence block shared across `search`, `issue`, planning, `AutonomousAgent`, and `review`. `groundReviewFindings` verifies cited file paths for both security and architecture findings against the repository root before synthesis, marking unresolved paths with `[UNVERIFIED FILE]`.

### 4. Engine and tools (`packages/engine/src/llm`, `packages/engine/src/tools`)

- **Model router and cache**: `generateWithRetry` routes across Gemini, Groq, and OpenRouter with exponential backoff, per-project `LLMCacheManager` entries in `.vortex.db`, and `AbortSignal` cancellation that stops in-flight requests, retry delays, and provider fallbacks. `generateStructured` validates JSON output against Zod schemas with automatic repair retries.
- **Workspace tools**: `read_file`, `write_file`, `replace_in_file`, `grep_search`, `shell_execute`, `rag_search`, `web_search` (Tavily Search API with Bearer auth and 15-second timeout), `undo_last_edit`, and `rollback_edits`. File writes, edits, and rollbacks sync updated chunks incrementally to SQLite, BM25, and HNSW, with a pending-file recovery marker for interrupted syncs.

### 5. Agent loop (`packages/engine/src/agents`)

`BaseAgent` runs a state-machine loop that clones `initialState`, runs consecutive read tools concurrently (up to 4) with mutating tools as sequential barriers, and tracks `AgentRunOutcome` (`status`, `reason`, `iterations`, `state`). Runs terminate cleanly without extra LLM calls on standalone `FINAL_ANSWER` (outside code blocks and tool arguments), explicit `INCOMPLETE`, deadline expiry, 3 consecutive failing tool batches, or turn-budget exhaustion. When `--verify` is enabled, `runProcess` runs the verification command inside the repository root under the run's remaining deadline. XML parsing preserves leading indentation on multiline `target`, `replacement`, and `content` arguments and reports mismatched or unclosed XML tags directly to the agent.

For PR reviews, `ReviewOrchestrator` executes batched security and architecture structured extraction, grounds cited files, and runs `SynthesizerAgent` via `generateStructured` with `SynthesisOutputSchema` (keeping specialist findings visible if synthesis fails).

## Local index files

`vortex init` creates local files in the repository root and adds them to `.gitignore`:

- `.vortex.db`: SQLite database storing code chunks, embeddings, dependency edges, project memory, review history, and the project LLM cache.
- `.vortex-bm25.json`: Serialized BM25 keyword search index.
- `.vortex-hnsw.bin`: Optional HNSW approximate nearest-neighbor vector index.
- `.vortex-hnsw.map.json`: Label-to-chunk-ID mapping for `.vortex-hnsw.bin`.
- `.vortex-index-generation.json`: Generation counter used to detect stale or interrupted derived indexes.

## Safety boundaries

- **Workspace containment**: `WorkspaceAccess` restricts reads, writes, edits, and grep paths to the resolved repository root and blocks symlink escapes, `.env` files, and `.vortexenv`.
- **Bounded subprocesses**: `runProcess` enforces a 120-second default timeout, a 1 MiB combined output cap, process-tree termination on timeout or abort, and strips API keys (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `TAVILY_API_KEY`) unless explicitly allowed.
- **Interactive approvals**: `solve` and `solve-issue` prompt before overwriting files, undoing edits, or running shell commands unless `--auto-approve` is passed. Non-TTY runs without `--auto-approve` exit with code `1`.
- **Read-before-edit and verification gates**: Existing files must be read in the current run (verified by on-disk SHA-1 hash) before editing, and completion routes through `--verify` when requested.
- **In-memory edit journal**: Each `solve` run tracks `write_file` and `replace_in_file` changes in RAM (`EditJournal`). `undo_last_edit` and `rollback_edits` reverse edits in order and stop if a file changed outside the journal. Shell edits are outside the journal, and the journal is discarded when the run exits.

## Monorepo packages

- `packages/cli` (`@vortex-ai/cli`): Command-line entry points and terminal output formatting.
- `packages/engine` (`@vortex/engine`): Indexer, LLM router, structured output, cache, memory, grounding, tools, and agents.
- `packages/retrieval` (`@vortex/retrieval`): File discovery, AST/fallback chunkers, embedder, SQLite/HNSW store, BM25, graph retrieval, ranking, reranking, and offline benchmarks. See [packages/retrieval/README.md](packages/retrieval/README.md).
- `packages/db` (`@vortex/db`): Prisma schema and per-project SQLite database opening and generation tracking.
- `packages/git` (`@vortex/git`): Offline local Git operations (repo root, tracked files, diffs, remote parsing).
- `packages/github` (`@vortex/github`): GitHub REST API client for issues, pull requests, diffs, and comments.
- `packages/shared` (`@vortex/shared`): Shared types, prompt templates, cosine similarity, and URL helpers.
- `packages/harness` (`@vortex/harness`): Sandboxed evaluation runner and metrics collector (`stepsTaken`, `tokensUsed`, `llmCalls`, `cacheHits`, `unobservedEditAttempts`).

## Development

```bash
git clone https://github.com/DivyanshuVortex/vortex.git
cd vortex
pnpm install
pnpm build
pnpm check-types
pnpm lint
pnpm test
```

For live end-to-end CLI testing with the three-agent T3 Code bridge, see [docs/bridge-testing.md](docs/bridge-testing.md).

## License

MIT
