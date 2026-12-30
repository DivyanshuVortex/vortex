import * as fs from "fs";
import * as path from "path";

export class WorkspaceAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceAccessError";
  }
}

export class WorkspaceAccess {
  private readonly root: string;
  private readonly canonicalRoot: string;

  constructor(root: string = process.cwd()) {
    this.root = path.resolve(root);
    this.canonicalRoot = fs.realpathSync(this.root);
  }

  private assertContained(root: string, target: string): void {
    const relative = path.relative(root, target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new WorkspaceAccessError("Path is outside the workspace directory.");
    }
  }

  resolveRead(filePath: string): string {
    const target = path.resolve(this.root, filePath);
    this.assertContained(this.root, target);
    const canonical = fs.realpathSync(target);
    this.assertContained(this.canonicalRoot, canonical);
    return canonical;
  }

  resolveWrite(filePath: string): string {
    const target = path.resolve(this.root, filePath);
    this.assertContained(this.root, target);
    const segments = path.relative(this.root, target).split(path.sep).filter(Boolean);
    let current = this.root;
    for (let i = 0; i <= segments.length; i++) {
      if (i > 0) current = path.join(current, segments[i - 1]!);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw new WorkspaceAccessError("Cannot write through a symbolic link.");
      }
      this.assertContained(this.canonicalRoot, fs.realpathSync(current));
      if (i < segments.length && !stat.isDirectory()) {
        throw new WorkspaceAccessError("Write ancestor is not a directory.");
      }
    }
    return target;
  }
}
