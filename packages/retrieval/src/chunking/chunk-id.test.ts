import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createChunkId } from "./chunk-identity";

describe("chunk IDs", () => {
  it("distinguishes identical symbols at different source locations", () => {
    const first = createChunkId("/repo/file.ts", "run", "hash", 10);
    const second = createChunkId("/repo/file.ts", "run", "hash", 20);

    assert.notEqual(first, second);
  });
});
