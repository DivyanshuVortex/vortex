import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  EMBEDDING_VERSION,
  hasCurrentEmbedding,
  parseStoredEmbedding,
  serializeEmbedding,
} from "./embedding-format";

describe("stored embeddings", () => {
  it("round trips the current version and rejects an old version", () => {
    const vector = [0.1, -0.2, 0.3];
    const stored = serializeEmbedding(vector);

    assert.deepEqual(parseStoredEmbedding(stored), vector);
    assert.equal(hasCurrentEmbedding(stored), true);
    assert.equal(
      hasCurrentEmbedding(JSON.stringify({ version: "old", vector })),
      false,
    );
  });

  it("reads legacy array embeddings so old databases remain searchable", () => {
    const legacy = JSON.stringify([1, 2, 3]);

    assert.deepEqual(parseStoredEmbedding(legacy), [1, 2, 3]);
    assert.equal(hasCurrentEmbedding(legacy), false);
    assert.equal(EMBEDDING_VERSION.length > 0, true);
  });
});
