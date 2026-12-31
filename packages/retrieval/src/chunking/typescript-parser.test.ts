import assert from "node:assert/strict";
import { test } from "node:test";
import { TypeScriptParser } from "./parsers/typescript-parser";

test("TypeScriptParser marks exported arrow and function expressions as isExported", () => {
  const parser = new TypeScriptParser();
  const source = `
export const exportedArrow = (x: number) => x + 1;
export const exportedFnExpr = function(x: number) { return x * 2; };
const localArrow = (x: number) => x - 1;
`;

  const chunks = parser.parse("sample.ts", source);
  const byName = new Map(chunks.map((c) => [c.name, c]));

  assert.equal(byName.get("exportedArrow")?.isExported, true);
  assert.equal(byName.get("exportedFnExpr")?.isExported, true);
  assert.equal(byName.get("localArrow")?.isExported, false);
});
