import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs", "esm"],
  external: [
    "@prisma/client",
    "@xenova/transformers",
    "typescript",
    "tree-sitter",
    "tree-sitter-python",
    "tree-sitter-go",
    "tree-sitter-rust",
    "tree-sitter-java",
    "tree-sitter-c",
    "tree-sitter-cpp",
    "hnswlib-node",
  ],
  esbuildOptions(options, context) {
    if (context.format === "esm") {
      options.banner = {
        js: 'import { createRequire as __vortexCreateRequire } from "module"; const require = __vortexCreateRequire(import.meta.url);',
      };
    }
  },
});
