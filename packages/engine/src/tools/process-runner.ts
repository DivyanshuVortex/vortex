import { spawn } from "child_process";
import { StringDecoder } from "string_decoder";

export interface ProcessRequest {
  executable: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  allowedEnvKeys?: string[];
  excludeEnvKeys?: string[];
  shell?: boolean;
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
}

const sensitiveEnvKeys = new Set([
  "GEMINI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "GITHUB_TOKEN",
  "TAVILY_API_KEY", "AWS_SECRET_ACCESS_KEY",
]);

export function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  const timeoutMs = request.timeoutMs ?? 120000;
  const maxOutputBytes = request.maxOutputBytes ?? 1048576;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    return Promise.reject(new RangeError("timeoutMs must be a positive timer integer."));
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    return Promise.reject(new RangeError("maxOutputBytes must be a nonnegative integer."));
  }
  const result: ProcessResult = {
    exitCode: null, stdout: "", stderr: "", timedOut: false, cancelled: false, truncated: false,
  };
  if (request.signal?.aborted) return Promise.resolve({ ...result, cancelled: true });
  const allowed = new Set(request.allowedEnvKeys ?? []);
  const excluded = new Set(request.excludeEnvKeys ?? []);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !excluded.has(key) &&
    (allowed.has(key) || !(sensitiveEnvKeys.has(key.toUpperCase()) || /(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|ACCESS_KEY)/i.test(key))),
  ));
  return new Promise((resolve, reject) => {
    const child = spawn(request.executable, request.args, {
      cwd: request.cwd, env, shell: request.shell ?? false,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    const collect = (chunks: Buffer[], chunk: Buffer) => {
      const remaining = maxOutputBytes - bytes;
      if (chunk.length > remaining) result.truncated = true;
      const retained = chunk.subarray(0, Math.max(0, remaining));
      if (retained.length) chunks.push(Buffer.from(retained));
      bytes += retained.length;
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    const terminate = () => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else child.kill("SIGKILL");
    };
    const abort = () => { result.cancelled = true; terminate(); };
    const timer = setTimeout(() => { result.timedOut = true; terminate(); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
    };
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) abort();
    child.once("error", (error) => { cleanup(); reject(error); });
    child.once("close", (code) => {
      cleanup();
      const decode = (chunks: Buffer[]) => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString("utf8");
        if (Buffer.byteLength(text) > buffer.length) result.truncated = true;
        return new StringDecoder("utf8").write(Buffer.from(text).subarray(0, buffer.length));
      };
      const stdoutText = decode(stdout);
      const stderrText = decode(stderr);
      resolve({ ...result, exitCode: code, stdout: stdoutText, stderr: stderrText });
    });
  });
}
