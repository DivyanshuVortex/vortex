import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDatabase } from "@vortex/db";
import { BM25Index, LocalEmbedder, VectorStore, type Chunk } from "@vortex/retrieval";
import { EditJournal } from "./edit-journal";
import { EditHistoryTool } from "./edit-history-tool";
import { FileEditTool } from "./file-edit-tool";
import { FileWriteTool } from "./file-write-tool";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "vortex-journal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const journal = new EditJournal(root);
  return {
    root,
    writer: new FileWriteTool(root, undefined, undefined, undefined, undefined, journal),
    editor: new FileEditTool(root, undefined, undefined, undefined, undefined, journal),
    undo: new EditHistoryTool(journal, "undo_last_edit"),
    rollback: new EditHistoryTool(journal, "rollback_edits"),
  };
}

test("file tools share a journal and undo in reverse order", async t => {
  const { root, writer, editor, undo, rollback } = fixture(t);
  const existing = join(root, "existing.ts");
  const created = join(root, "nested", "created.ts");
  const original = Buffer.from([0xff, 0x00, 0x0d, 0x0a]);
  writeFileSync(existing, original);

  assert.equal((await writer.executeStructured({ path: "existing.ts", content: "first" })).status, "ok");
  assert.equal((await writer.executeStructured({ path: "nested/created.ts", content: "created" })).status, "ok");
  assert.equal((await editor.executeStructured({ path: "existing.ts", target: "first", replacement: "second" })).status, "ok");

  assert.equal((await undo.executeStructured({})).status, "ok");
  assert.equal(readFileSync(existing, "utf8"), "first");
  assert.equal(readFileSync(created, "utf8"), "created");
  assert.equal((await rollback.executeStructured({})).status, "ok");
  assert.deepEqual(readFileSync(existing), original);
  assert.equal(existsSync(created), false);
  assert.equal(existsSync(join(root, ".vortex_backup")), false);
  assert.match(await undo.execute({}), /No recorded edits/);
});

test("rollback reports partial progress and stops at an external edit without overwriting it", async t => {
  const { root, writer, rollback } = fixture(t);
  const file = join(root, "changed.ts");
  writeFileSync(file, "original");
  await writer.execute({ path: "changed.ts", content: "agent content" });
  await writer.execute({ path: "later.ts", content: "later" });
  writeFileSync(file, "external content");

  const result = await rollback.executeStructured({});
  assert.equal(result.status, "error");
  assert.match(result.output, /later\.ts/);
  assert.match(result.output, /changed\.ts.*changed/i);
  assert.equal(readFileSync(file, "utf8"), "external content");
  assert.equal(existsSync(join(root, "later.ts")), false);

  writeFileSync(file, "agent content");
  assert.equal((await rollback.executeStructured({})).status, "ok");
  assert.equal(readFileSync(file, "utf8"), "original");
});

test("undo does not follow replacement symlinks or cross run boundaries", async t => {
  const { root, writer, undo } = fixture(t);
  const target = join(root, "target.ts");
  writeFileSync(target, "untouched");
  await writer.execute({ path: "new.ts", content: "agent content" });
  const otherRun = new EditHistoryTool(new EditJournal(root), "rollback_edits");
  assert.match(await otherRun.execute({}), /No recorded edits/);

  rmSync(join(root, "new.ts"));
  symlinkSync(target, join(root, "new.ts"));
  assert.equal((await undo.executeStructured({})).status, "error");
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("denied rollback and failed edits leave the undo history unchanged", async t => {
  const { root } = fixture(t);
  const journal = new EditJournal(root);
  const writer = new FileWriteTool(root, undefined, undefined, undefined, undefined, journal);
  const editor = new FileEditTool(root, undefined, undefined, undefined, undefined, journal);
  const denied = new EditHistoryTool(journal, "rollback_edits", async () => false);
  const allowed = new EditHistoryTool(journal, "undo_last_edit");
  await writer.execute({ path: "a.ts", content: "created" });
  assert.equal((await editor.executeStructured({ path: "a.ts", target: "missing", replacement: "replacement" })).status, "error");
  assert.equal((await denied.executeStructured({})).status, "error");
  assert.equal(readFileSync(join(root, "a.ts"), "utf8"), "created");
  assert.equal((await allowed.executeStructured({})).status, "ok");
  assert.equal(existsSync(join(root, "a.ts")), false);
});

test("rollback restores stored chunks and drops chunks for deleted files", async t => {
  const { root } = fixture(t);
  const db = await openDatabase(root);
  t.after(() => db.$disconnect());
  const store = new VectorStore(3, db);
  const embedder = new LocalEmbedder();
  t.mock.method(embedder, "embedChunks", async (chunks: Chunk[]) => chunks.map(() => [1, 0, 0]));
  const bm25 = new BM25Index();
  const journal = new EditJournal(root);
  const writer = new FileWriteTool(root, store, embedder, bm25, undefined, journal);
  const rollback = new EditHistoryTool(journal, "rollback_edits", undefined, store, embedder, bm25);
  writeFileSync(join(root, "original.ts"), "export function originalSymbol() {}");
  await writer.execute({ path: "original.ts", content: "export function replacementSymbol() {}" });
  await writer.execute({ path: "created.ts", content: "export function createdSymbol() {}" });
  assert.deepEqual(new Set((await store.loadAllChunks()).map(chunk => chunk.name)),
    new Set(["replacementSymbol", "createdSymbol"]));
  const marker = join(root, ".vortex-index-generation.json");
  writeFileSync(marker, "{}");

  assert.equal((await rollback.executeStructured({})).status, "ok");
  assert.deepEqual((await store.loadAllChunks()).map(chunk => chunk.name), ["originalSymbol"]);
  assert.equal(existsSync(marker), false);
  assert.equal(bm25.documentCount, 1);
});
