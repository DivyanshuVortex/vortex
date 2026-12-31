import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { WorkspaceAccess } from "./workspace-access";
import { invalidateWorkspaceIndex } from "./file-index-sync";

interface EditEntry {
  file: string;
  before: Buffer | undefined;
  afterHash: string;
}

const OVERWRITE_EXISTING = fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;

function hash(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function readFile(file: string): Buffer | undefined {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error("Expected a regular file.");
    return fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function overwriteFile(file: string, content: Buffer): void {
  const fd = fs.openSync(file, OVERWRITE_EXISTING);
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
}

export class EditJournal {
  readonly root: string;
  private readonly access: WorkspaceAccess;
  private readonly entries: EditEntry[] = [];

  constructor(root: string) {
    this.root = path.resolve(root);
    this.access = new WorkspaceAccess(this.root);
  }

  writeFile(file: string, content: string): void {
    const absolutePath = this.access.resolveWrite(file);
    const before = readFile(absolutePath);
    const after = Buffer.from(content, "utf8");
    if (before?.equals(after)) return;

    if (before === undefined) fs.writeFileSync(absolutePath, after, { flag: "wx" });
    else overwriteFile(absolutePath, after);
    this.entries.push({ file: absolutePath, before, afterHash: hash(after) });
  }

  async undo(
    all: boolean,
    approve: (files: string[]) => Promise<boolean>,
    signal?: AbortSignal,
    trackPendingFiles = false,
  ): Promise<{ restored: string[]; error?: string; previousGeneration?: number }> {
    const restored: string[] = [];
    if (signal?.aborted) return { restored, error: "Undo aborted." };

    const last = this.entries.at(-1);
    if (!last) return { restored };
    const previousCount = this.entries.length;
    const first = all ? 0 : previousCount - 1;
    const files = [...new Set(this.entries.slice(first).map(entry => path.relative(this.root, entry.file)))];
    if (!(await approve(files))) return { restored, error: "User denied undoing edits." };
    if (signal?.aborted) return { restored, error: "Undo aborted." };
    if (this.entries.length !== previousCount || this.entries.at(-1) !== last) {
      return { restored, error: "Edit history changed while approval was pending. Retry undo." };
    }

    let previousGeneration: number | undefined;
    while (this.entries.length > first) {
      const entry = this.entries.at(-1)!;
      const relative = path.relative(this.root, entry.file);
      try {
        const target = this.access.resolveWrite(entry.file);
        const current = readFile(target);
        if (current === undefined || hash(current) !== entry.afterHash) {
          return { restored, previousGeneration, error: `${relative} changed outside the journal. Undo stopped.` };
        }

        const generation = invalidateWorkspaceIndex(this.root, trackPendingFiles ? target : undefined);
        if (restored.length === 0) previousGeneration = generation;
        if (entry.before === undefined) fs.unlinkSync(target);
        else overwriteFile(target, entry.before);
        this.entries.pop();
        restored.push(target);
      } catch (error) {
        return { restored, previousGeneration, error: `Could not undo ${relative}: ${(error as Error).message}` };
      }
    }
    return { restored, previousGeneration };
  }
}
