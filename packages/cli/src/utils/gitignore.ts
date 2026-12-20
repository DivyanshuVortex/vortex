import * as fs from "fs";
import * as path from "path";

const VORTEX_IGNORES = [
  ".vortex.db",
  ".vortex-bm25.json",
  ".vortex-hnsw.bin",
  ".vortex-hnsw.map.json",
  ".vortex-index-generation.json",
  ".vortex_backup/",
];

export function ensureVortexGitignore(root: string): boolean {
  const gitignorePath = path.join(root, ".gitignore");
  let content = fs.existsSync(gitignorePath)
    ? fs.readFileSync(gitignorePath, "utf8")
    : "";
  const existingEntries = new Set(content.split(/\r?\n/).map(line => line.trim()));
  let changed = false;

  for (const entry of VORTEX_IGNORES) {
    if (existingEntries.has(entry)) continue;
    if (content.length > 0 && !content.endsWith("\n")) content += "\n";
    content += `${entry}\n`;
    existingEntries.add(entry);
    changed = true;
  }

  if (changed) fs.writeFileSync(gitignorePath, content, "utf8");
  return changed;
}
