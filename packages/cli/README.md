# Vortex - Developer Intelligence & PR Review Engine

![npm version](https://img.shields.io/npm/v/@vortex-ai/cli)
![Node.js Version](https://img.shields.io/node/v/@vortex-ai/cli)
![License](https://img.shields.io/badge/license-MIT-blue.svg)

**Vortex** is an autonomous, AI-powered developer assistant and CLI tool that combines semantic code search, Git integration, and LLM-based intelligence. It provides contextual code reviews, deeply technical issue analysis, interactive semantic search, and an autonomous coding agent to help you solve tasks right in your terminal.

---

## Quick Start

### Installation

Install Vortex globally via npm:
```bash
npm i -g @vortex-ai/cli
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

You can also pass inline environment variables or an explicit `--env-file <path>` (precedence: `process.env` > `~/.vortexenv` > `--env-file`). Any single configured provider (`GEMINI_API_KEY`, `GROQ_API_KEY`, or `OPENROUTER_API_KEY`) is sufficient.

### Your First Commands

```bash
# 1. Initialize the local vector and BM25 indexes for your repository
vortex init

# 2. Ask the autonomous agent to solve a task
vortex solve "Refactor the authentication middleware to use JWT"

# 3. Perform a multi-agent review on a pull request
vortex review --pr 42
```

---

## Core Features

- **`vortex solve <prompt>`**: Autonomous AI agent that explores your codebase, writes code, and executes terminal commands to solve your task.
- **`vortex solve-issue --id <id>`**: Seamlessly connects GitHub issues with the Autonomous Agent. Fetches the issue, runs RAG to find relevant local code, and automatically writes the fix.
- **`vortex review --pr <id>`**: Multi-agent PR review analyzing security, architecture, and logic.
- **`vortex search -q <query>`**: Semantic, natural language code search backed by AI explanations.
- **`vortex issue --id <id>`**: Analyzes GitHub issues and proposes step-by-step local code fixes.
- **`vortex graph`**: Automatically generates Mermaid dependency graphs of your files or entire project.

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
2. **Hybrid RAG Indexing (`HybridRetriever`)**: Uses AST-aware chunking, on-device Xenova Transformer dense vector embeddings, and sparse lexical BM25 indexing. Cross-encoder reranking ensures only the most relevant context is fed to the LLM.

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
- **Bounded Process Execution (`ProcessRunner`)**: Subprocesses run with a 120-second default timeout, a 1 MiB output limit, and stripped provider API keys by default.
- **Interactive Diff Approvals**: `solve` pauses for confirmation before running terminal commands or overwriting files unless `--auto-approve` is passed (non-TTY runs without `--auto-approve` exit cleanly instead of hanging).
- **Read-Before-Edit & Verification Gates**: Existing files must be read in the current run before editing, and `FINAL_ANSWER` is routed through `--verify` when verification is enabled.
- **In-memory undo**: During a `vortex solve` run, the agent can use `undo_last_edit` or `rollback_edits` under the existing approval mode. The journal covers `write_file` and `replace_in_file` and is discarded when the run ends.

---

## Performance & Privacy

Vortex is engineered for speed and cost-efficiency, keeping the heavy lifting local to your machine:
- **Zero-Cost Indexing**: Generating embeddings for your repository runs entirely on-device via Xenova Transformers, meaning **no API costs** and **complete privacy**.
- **Token Efficiency**: By intelligently chunking code (AST-aware) and only sending the most relevant segments to the LLM, Vortex uses significantly fewer tokens.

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
