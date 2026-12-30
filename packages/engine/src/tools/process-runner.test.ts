import { test } from "node:test";
import * as assert from "node:assert/strict";
import { runProcess } from "./process-runner";

const node = (code: string) => ({ executable: process.execPath, args: ["-e", code], cwd: process.cwd() });

test("captures output and nonzero exit codes", async () => {
  const result = await runProcess(node('process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 7'));
  assert.deepEqual(result, { exitCode: 7, stdout: "out", stderr: "err", timedOut: false, cancelled: false, truncated: false });
});

test("passes literal arguments without a shell", async () => {
  const value = "a b $HOME ; literal";
  const result = await runProcess({ ...node("process.stdout.write(process.argv[1])"), args: ["-e", "process.stdout.write(process.argv[1])", value] });
  assert.equal(result.stdout, value);
});

test("bounds combined output bytes", async () => {
  const result = await runProcess({ ...node('process.stdout.write("x".repeat(20000)); process.stderr.write("y".repeat(20000))'), maxOutputBytes: 100 });
  assert.equal(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr), 100);
  assert.equal(result.truncated, true);
});

test("terminates on timeout and cancellation", async () => {
  const request = node("setInterval(() => {}, 1000)");
  assert.equal((await runProcess({ ...request, timeoutMs: 100 })).timedOut, true);
  const controller = new AbortController();
  const running = runProcess({ ...request, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  assert.equal((await running).cancelled, true);
  assert.equal((await runProcess({ ...request, signal: controller.signal })).cancelled, true);
});

test("strips secrets unless explicitly allowed", async (t) => {
  const original = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "test-value";
  t.after(() => { if (original === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = original; });
  const request = node('process.stdout.write(process.env.GEMINI_API_KEY ?? "absent")');
  assert.equal((await runProcess(request)).stdout, "absent");
  assert.equal((await runProcess({ ...request, allowedEnvKeys: ["GEMINI_API_KEY"] })).stdout, "test-value");
});

test("rejects spawn failures and invalid limits", async () => {
  await assert.rejects(runProcess({ executable: "/nonexistent-vortex-process", args: [], cwd: process.cwd() }));
  await assert.rejects(runProcess({ ...node(""), maxOutputBytes: -1 }), RangeError);
  await assert.rejects(runProcess({ ...node(""), timeoutMs: 0 }), RangeError);
});

test("keeps decoded multibyte output within the byte cap", async () => {
  const result = await runProcess({ ...node('process.stdout.write("日本語")'), maxOutputBytes: 4 });
  assert.ok(Buffer.byteLength(result.stdout) <= 4);
  assert.equal(result.truncated, true);
});
