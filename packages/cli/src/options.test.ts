import test from "node:test";
import assert from "node:assert/strict";
import { InvalidArgumentError } from "commander";
import { parsePositiveInt } from "./options";

test("parsePositiveInt parses valid positive integers", () => {
  assert.equal(parsePositiveInt("1"), 1);
  assert.equal(parsePositiveInt("20"), 20);
  assert.equal(parsePositiveInt("30"), 30);
  assert.equal(parsePositiveInt("42"), 42);
});

test("parsePositiveInt rejects invalid numbers with InvalidArgumentError", () => {
  const invalidInputs = ["0", "-1", "1.5", "abc", "12abc", "", " ", "99999999999999999999"];
  for (const input of invalidInputs) {
    assert.throws(
      () => parsePositiveInt(input),
      (err: unknown) => err instanceof InvalidArgumentError,
      `Expected InvalidArgumentError for input "${input}"`,
    );
  }
});
