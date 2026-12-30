import * as fs from "node:fs";
import { WorkspaceAccess } from "../tools/workspace-access";

export function groundReviewFindings<T extends { file?: string; description: string }>(
  findings: readonly T[],
  rootDir: string
): {
  findings: Array<T & { ungrounded?: boolean }>;
  ungroundedFiles: string[];
  groundedCount: number;
  ungroundedCount: number;
} {
  const ungroundedFiles = new Set<string>();
  let groundedCount = 0;
  let ungroundedCount = 0;
  const annotated = findings.map((finding) => {
    if (finding.file === undefined || finding.file === "N/A") return { ...finding };
    try {
      const target = new WorkspaceAccess(rootDir).resolveRead(finding.file);
      if (!fs.statSync(target).isFile()) throw new Error("Not a file");
      groundedCount++;
      return { ...finding, ungrounded: false };
    } catch {
      ungroundedCount++;
      ungroundedFiles.add(finding.file);
      return {
        ...finding,
        ungrounded: true,
        description: finding.description.startsWith("[UNVERIFIED FILE]")
          ? finding.description
          : `[UNVERIFIED FILE] ${finding.description}`,
      };
    }
  });
  return { findings: annotated, ungroundedFiles: [...ungroundedFiles], groundedCount, ungroundedCount };
}
