import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WorkspaceAccess, WorkspaceAccessError } from "./workspace-access";

test("workspace containment and symbolic link policies", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-access-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "repo");
  const outside = path.join(base, "repo-secrets");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, "file"), "content");
  fs.writeFileSync(path.join(outside, "file"), "private");
  const access = new WorkspaceAccess(root);
  assert.equal(access.resolveRead("file"), path.join(root, "file"));
  assert.equal(access.resolveWrite("new/nested/file"), path.join(root, "new/nested/file"));
  for (const target of ["../repo-secrets/file", path.join(outside, "file")]) {
    assert.throws(() => access.resolveRead(target), WorkspaceAccessError);
    assert.throws(() => access.resolveWrite(target), WorkspaceAccessError);
  }
  fs.symlinkSync(path.join(root, "file"), path.join(root, "internal"));
  assert.equal(access.resolveRead("internal"), path.join(root, "file"));
  assert.throws(() => access.resolveWrite("internal"), WorkspaceAccessError);
  fs.symlinkSync(outside, path.join(root, "external"));
  assert.throws(() => access.resolveRead("external/file"), WorkspaceAccessError);
  assert.throws(() => access.resolveWrite("external/new/file"), WorkspaceAccessError);
  fs.symlinkSync(path.join(root, "missing"), path.join(root, "dangling"));
  assert.throws(() => access.resolveWrite("dangling/file"), WorkspaceAccessError);
  fs.mkdirSync(path.join(root, "directory"));
  fs.symlinkSync(path.join(root, "directory"), path.join(root, "directory-link"));
  assert.throws(() => access.resolveWrite("directory-link/new/file"), WorkspaceAccessError);
  assert.throws(() => access.resolveWrite("file/child"), WorkspaceAccessError);
});
