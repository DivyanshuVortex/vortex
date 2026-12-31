# Vortex - Developer Intelligence & PR Review Engine

![npm version](https://img.shields.io/npm/v/vortex-cli)
![Node.js Version](https://img.shields.io/node/v/vortex-cli)
![License](https://img.shields.io/badge/license-MIT-blue.svg)

**Vortex** is an autonomous, AI-powered developer assistant and CLI tool that combines semantic code search, Git integration, and LLM-based intelligence. It provides contextual code reviews, deeply technical issue analysis, interactive semantic search, and an autonomous coding agent to help you solve tasks right in your terminal.

---

## Quick Start

### Installation

Install Vortex globally via npm:
```bash
npm install -g @vortex-ai/cli
```

### Configuration

Vortex requires an API key for its LLM engine (e.g., Google Gemini or Groq). You can easily configure your keys globally using the `config` command:

```bash
# Add your Gemini API key
vortex config set gemini "your_gemini_key_here"

# Add your Groq API key
vortex config set groq "your_groq_key_here"

# Add your OpenRouter API key (fallback provider)
vortex config set openrouter "your_openrouter_key_here"

# View your active configuration
vortex config list
```

You can also pass inline environment variables or an explicit `--env-file <path>` (configuration precedence: `process.env` > `~/.vortexenv` > `--env-file`; arbitrary `cwd/.env` files are not auto-loaded). Any single configured provider (`GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`) is sufficient.

### Your First Commands

`vortex init` needs Node.js and write access to the project directory. It uses Git to list tracked files when available and can scan a directory directly. Embeddings run locally and need internet access on the first run unless the MiniLM model is already cached. No LLM API key is needed for indexing.

Tree-sitter parsers and HNSW vector search are optional native add-ons. Installing them from source can require Python and a C++ build toolchain. Without them, Vortex still uses the TypeScript parser for JS and TS, a fallback parser for other supported languages, and exact vector search over embeddings stored in SQLite.

```bash
# 1. Initialize the local vector and BM25 indexes for your repository
vortex init

# 2. Ask the autonomous agent to solve a task
vortex solve "Refactor the authentication middleware to use JWT"

# 3. Perform a multi-agent review on a pull request
vortex review --pr 42
```

After a query completes Vortex prints the number of LLM calls and the input and output token totals. Cached responses are shown as cache hits and do not count as new provider calls.

---

## Core Features

- **`vortex solve <prompt>`**: Autonomous AI agent that explores your codebase, writes code, and executes terminal commands to solve your task.
  - `--auto-approve`: Skip interactive prompts for file writes and shell commands.
  - `--max-steps <number>`: Maximum number of agent loop iterations (default: 30).
  - `--new-project <folder>`: Create a new project folder and initialize git before solving.
  - `--verify [command]`: Run a verification command (or auto-discovered repo test/typecheck scripts when `--verify` is passed without a command) before completing. Omitting `--verify` skips automatic builds.
  - `--env-file <path>`: Load additional environment variables from a specific `.env` file without overriding existing shell variables.
- **`vortex solve-issue --id <id>`**: Seamlessly connects GitHub issues with the Autonomous Agent. Fetches the issue, runs RAG to find relevant local code, and automatically writes the fix.
  - Accepts `--auto-approve`, `--max-steps`, and `--verify` flags just like the solve command.
- **`vortex review --pr <id>`**: Multi-agent PR review analyzing security, architecture, and logic.
- **`vortex search -q <query>`**: Semantic, natural language code search backed by AI explanations.
- **`vortex issue --id <id>`**: Analyzes GitHub issues and proposes step-by-step local code fixes.
- **`vortex graph`**: Automatically generates Mermaid dependency graphs of your files or entire project.

### Search options

```bash
# Search with the default result limit
vortex search -q "How does authorization work?"

# Expand a broad query into focused subqueries
vortex search -q "How does authorization work?" --expand-query

# Control the number of final chunks returned
vortex search -q "Where are tokens validated?" --limit 10
```

Search uses the original query and can add focused subqueries. Results are merged by stable chunk ID. The retrieval pipeline combines vector search BM25 graph expansion and cross-encoder reranking.

For example a broad query such as `How does authorization work?` can be expanded into focused searches such as:

```text
How does authorization work?
Where are access tokens validated?
Which middleware checks user permissions?
How are unauthorized requests handled?
```

Vortex searches each query then keeps the highest scoring result for each chunk. Long code chunks are also sampled from the beginning the middle and the end before reranking. This keeps declarations and closing logic visible to the cross-encoder.

*Note: The CLI is deeply optimized for performance. We recently pruned obsolete commands to focus purely on autonomous intelligence.*


*Note: Most read-only analysis commands automatically cache LLM requests to speed up subsequent runs and save API costs.*

---

## Real-world Examples

**Scenario 1: Refactoring Code Autonomously**
```bash
vortex solve "Refactor the authentication middleware to use JWT instead of sessions, making sure it aligns with the existing User model"
```

**Scenario 2: Pre-Merge Security & Architecture Review**
```bash
vortex review --pr 104
# Output: ReviewOrchestrator analyzes security and architecture patterns, and the Synthesizer produces a unified verdict and diff recommendations.
```

**Scenario 3: Fully Autonomously Solving a GitHub Issue**
```bash
vortex solve-issue --id 45
# Output: Fetches Issue #45, grabs local RAG context, and hands it directly to the ReAct agent which actively writes the code to fix the bug.
```

---

## Architecture Overview

Vortex runs on a sophisticated **Multi-Agent Cognitive Architecture** backed by **Hybrid RAG** (Retrieval-Augmented Generation).

### Multi-Agent System
Instead of passing code blindly to an LLM, Vortex structures analysis around specialized stages:
- **Review Orchestrator (`ReviewOrchestrator`)**: Runs batched security vulnerability and architectural consistency analysis against your repo's existing patterns.
- **Synthesizer Agent (`SynthesizerAgent`)**: Combines findings into an actionable, unified review report and merge verdict.
- **Autonomous Agent (`AutonomousAgent` / `BaseAgent`)**: An iterative state-machine loop that can execute file system tools, read code, search the web for missing library schemas, and run terminal commands to solve tasks.

### Memory & Retrieval
Vortex utilizes a multi-layered memory architecture to maintain context without exceeding token limits or sacrificing privacy.

1. **Persistent Agentic Memory (`MemoryService`)**: Acts as episodic memory. Stores review history, architectural decisions, and known bugs in a local SQLite database for cross-PR consistency.
2. **Hybrid RAG Indexing (`HybridRetriever`)**: Uses AST-aware chunking powered by `tree-sitter` for TS, Python, Go, Rust, Java, C, and C++. It combines on-device Xenova Transformer embeddings with sparse BM25 search, HNSW vector search, weighted Reciprocal Rank Fusion (RRF), and exact-symbol definition boosting. Graph expansion uses normalized chunk dependency IDs, and cross-encoder reranking selects diverse context within a 12,000-token budget. See [packages/retrieval/README.md](packages/retrieval/README.md) for the Recall@K & MRR evaluation harness and offline benchmark metrics.

The default retrieval profile uses 50 vector candidates, 50 BM25 candidates, 25 graph candidates, and a reranking pool of 50 chunks. Final context keeps at most 3 chunks per file.

### Local index files

`vortex init` creates local index data in the project directory:

- `.vortex.db` stores chunks and embeddings
- `.vortex-bm25.json` stores the BM25 index
- `.vortex-hnsw.bin` stores the HNSW vector index
- `.vortex-hnsw.map.json` maps HNSW labels to chunk IDs
- `.vortex-index-generation.json` records the derived index generation

These paths are added to `.gitignore` by `vortex init`. A generation mismatch triggers a synchronous index rebuild before search results are returned.

```mermaid
graph TD
    User((User / Developer)) -->|CLI Commands| CLI[Vortex CLI Interface]
    CLI -->|Task & State Context| Engine[Intelligence Engine Core]
    
    subgraph Multi-Agent Cognitive Architecture
        Engine -->|Delegates to| Orchestrator[ReAct Base Agent / Review Orchestrator]
        Orchestrator <-->|Zero-Shot Analysis| Sec[Security Vulnerability Agent]
        Orchestrator <-->|Pattern Recognition| Arch[Architectural Consistency Agent]
        Orchestrator <-->|Context Aggregation| Synth[Synthesizer / Response Generation Agent]
    end
    
    subgraph Hybrid RAG Pipeline
        Engine -->|Semantic Queries| Retriever[Hybrid Semantic Retriever]
        Retriever -->|Dense Embeddings| VectorStore[(Prisma SQLite Vector DB)]
        Retriever -->|Sparse Lexical| BM25[(BM25 Keyword Index)]
        Retriever -->|Structural Parse| Chunking[AST-Aware Semantic Chunker]
        Retriever -->|On-Device Inference| Embedder[Local Xenova Transformers]
    end
    
    Engine <-->|Few-Shot Prompts / Tool Calling| AI((Google Gemini API / Groq LLMs))
    Orchestrator -->|Autonomous Execution| FileSystem[Local File System & Git Operations]
```

---

## Security & Safety Boundaries

Running autonomous agents on your local machine requires strict safety rails. Vortex includes:
- **Workspace Containment (`WorkspaceAccess`)**: File read, write, and edit tools enforce strict repository-root containment and reject symlink escapes.
- **Bounded Process Execution (`ProcessRunner`)**: Subprocesses run with a 120-second default timeout, a 1 MiB output limit, process-tree cancellation, and stripped provider API keys (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `GITHUB_TOKEN`, `TAVILY_API_KEY`) by default.
- **Interactive Diff Approvals**: `solve` pauses for confirmation before running terminal commands or overwriting files unless `--auto-approve` is passed (non-TTY runs without `--auto-approve` exit instead of hanging).
- **Read-Before-Edit & Verification Gates**: Existing files must be read in the current run (matching on-disk SHA-1 hash) before editing, and `FINAL_ANSWER` is routed through `--verify` when verification is enabled.
- **Review Citation Grounding**: `ReviewOrchestrator` flags findings whose cited files do not exist in the workspace (`[UNVERIFIED FILE]`) and fails explicitly if a review stage errors.
- **In-memory undo**: During a `vortex solve` run, `undo_last_edit` reverses the last file tool change and `rollback_edits` reverses all recorded changes. Rollback stops at a file changed outside the journal. History is discarded when the run ends, and shell changes are outside the journal.

---

## Performance & Privacy

Vortex is engineered for speed and cost-efficiency, keeping the heavy lifting local to your machine:
- **Zero-Cost Indexing**: Generating embeddings for your repository runs entirely on-device via Xenova Transformers (accelerated 3x-5x via native `onnxruntime-node`), meaning **no API costs** and **complete privacy**.
- **Token Efficiency**: By intelligently chunking code (AST-aware using multi-language `tree-sitter`) and only sending the most relevant segments to the LLM via Cross-Encoder Reranking, Vortex uses significantly fewer tokens.
- **Usage Visibility**: Search, solve, and review commands report LLM call counts and token usage at the end of each run.

---

## Contributing

Contributions are welcome via pull requests.

### Development Setup
```bash
git clone https://github.com/DivyanshuVortex/vortex.git
cd vortex
pnpm install
pnpm build
pnpm check-types
pnpm lint
pnpm test
```

## License

This project is licensed under the MIT License.
