import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentContextChunk } from "../agents/types";
import { WorkspaceAccess } from "../tools/workspace-access";
import { dedupeContextChunks } from "./evidence";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 6;
const EXCERPT_LINES = 70;

function taskTerms(task: string): Set<string> {
  return new Set(task.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu));
}

export function readTaskEvidence(root: string, task: string, suggestedFiles?: readonly string[]): AgentContextChunk[] {
  const candidates = suggestedFiles ?? [...task.matchAll(/`([^`\r\n]+)`|"([^"\r\n]+)"|(?:^|[\s(\[])((?:[\w.@+-]*\/)+[\w.@+-]+|[\w@+-]+(?:\.[\w@+-]+)+)(?=$|[\s.,:!?;)\]])/gm)]
    .map(match => match[1] ?? match[2] ?? match[3]!.replace(/\.+$/, ""));
  const access = new WorkspaceAccess(root);
  const canonicalRoot = fs.realpathSync(root);
  const terms = taskTerms(task);
  const seen = new Set<string>();
  const evidence: AgentContextChunk[] = [];

  for (const candidate of new Set(candidates)) {
    if (evidence.length === MAX_FILES) break;
    try {
      const resolved = access.resolveRead(candidate);
      const file = path.relative(canonicalRoot, resolved).split(path.sep).join("/");
      const alias = path.relative(root, path.resolve(root, candidate)).split(path.sep).join("/");
      if ([file, alias].some(name => name.split("/").some(part =>
        part === ".git" || part === "node_modules" || part.startsWith(".vortex") ||
        (part.startsWith(".env") && part !== ".env.example")
      ))) continue;
      if (seen.has(file)) continue;
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      const content = fs.readFileSync(resolved, "utf8");
      if (content.includes("\0")) continue;
      const lines = content.split("\n");
      const match = lines.findIndex(line => {
        const symbol = /\b(?:function|class|interface|type|const|def|fn|func|struct)\s+([\w$]+)/.exec(line)?.[1];
        return symbol !== undefined && terms.has(symbol);
      });
      const start = Math.min(Math.max(0, match - 12), Math.max(0, lines.length - EXCERPT_LINES));
      const end = Math.min(lines.length, start + EXCERPT_LINES);
      evidence.push({
        file,
        symbolPath: "file",
        kind: "workspace_excerpt",
        content: lines.slice(start, end).join("\n"),
        startLine: start + 1,
        endLine: end,
      });
      seen.add(file);
    } catch {
      continue;
    }
  }
  return evidence;
}

export function selectTaskEvidence(
  root: string,
  task: string,
  direct: readonly AgentContextChunk[],
  retrieved: readonly AgentContextChunk[]
): AgentContextChunk[] {
  const terms = taskTerms(task);
  const matchesSymbol = (chunk: AgentContextChunk) => {
    const symbol = chunk.symbolPath.split(/[^\p{L}\p{N}_$]+/u).at(-1);
    return chunk.kind !== "web_search" && symbol !== undefined && terms.has(symbol);
  };
  const sorted = [...retrieved].sort((a, b) => Number(matchesSymbol(b)) - Number(matchesSymbol(a)));
  return dedupeContextChunks([...direct, ...sorted], root);
}
