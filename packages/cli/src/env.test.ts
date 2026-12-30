import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadEnvConfig } from "./env";

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-cli-env-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("loadEnvConfig enforces precedence: process.env > ~/.vortexenv > --env-file", () => {
  withTempDir((dir) => {
    const homeDir = path.join(dir, "home");
    const cwd = path.join(dir, "cwd");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    fs.writeFileSync(
      path.join(homeDir, ".vortexenv"),
      [
        "GEMINI_API_KEY=from-vortexenv",
        "GROQ_API_KEY=from-vortexenv",
        "NODE_ENV=production",
      ].join("\n"),
    );

    const customEnvPath = path.join(cwd, "custom.env");
    fs.writeFileSync(
      customEnvPath,
      [
        "GEMINI_API_KEY=from-env-file",
        "GROQ_API_KEY=from-env-file",
        "OPENROUTER_API_KEY=from-env-file",
        "NODE_ENV=staging",
      ].join("\n"),
    );

    const targetEnv: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "from-process-env",
    };

    loadEnvConfig({
      envFile: "custom.env",
      homeDir,
      cwd,
      targetEnv,
    });

    assert.equal(targetEnv.GEMINI_API_KEY, "from-process-env");
    assert.equal(targetEnv.GROQ_API_KEY, "from-vortexenv");
    assert.equal(targetEnv.OPENROUTER_API_KEY, "from-env-file");
    assert.equal(targetEnv.NODE_ENV, undefined);
  });
});

test("loadEnvConfig does not auto-load cwd/.env when --env-file is omitted", () => {
  withTempDir((dir) => {
    const homeDir = path.join(dir, "home");
    const cwd = path.join(dir, "cwd");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    fs.writeFileSync(path.join(cwd, ".env"), "OPENROUTER_API_KEY=from-cwd-dotenv\n");

    const targetEnv: NodeJS.ProcessEnv = {};
    loadEnvConfig({ homeDir, cwd, targetEnv });

    assert.equal(targetEnv.OPENROUTER_API_KEY, undefined);
  });
});

test("loadEnvConfig preserves empty string in targetEnv and throws for missing --env-file", () => {
  withTempDir((dir) => {
    const homeDir = path.join(dir, "home");
    const cwd = path.join(dir, "cwd");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    fs.writeFileSync(path.join(homeDir, ".vortexenv"), "GEMINI_API_KEY=from-vortexenv\n");

    const targetEnv: NodeJS.ProcessEnv = { GEMINI_API_KEY: "" };
    loadEnvConfig({ homeDir, cwd, targetEnv });
    assert.equal(targetEnv.GEMINI_API_KEY, "");

    assert.throws(
      () => loadEnvConfig({ envFile: "missing.env", homeDir, cwd, targetEnv }),
      /Env file not found:/,
    );
  });
});
