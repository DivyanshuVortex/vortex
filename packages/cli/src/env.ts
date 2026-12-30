import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as dotenv from "dotenv";

export interface LoadEnvOptions {
  envFile?: string;
  homeDir?: string;
  cwd?: string;
  targetEnv?: NodeJS.ProcessEnv;
}

function applyEnvFile(filePath: string, targetEnv: NodeJS.ProcessEnv): void {
  const parsed = dotenv.parse(fs.readFileSync(filePath, "utf-8"));
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "NODE_ENV") continue;
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
    }
  }
}

export function loadEnvConfig(options: LoadEnvOptions = {}): void {
  const targetEnv = options.targetEnv ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();

  const vortexEnvPath = path.resolve(homeDir, ".vortexenv");
  if (fs.existsSync(vortexEnvPath)) {
    applyEnvFile(vortexEnvPath, targetEnv);
  }

  if (options.envFile) {
    const resolvedEnvFile = path.resolve(cwd, options.envFile);
    if (!fs.existsSync(resolvedEnvFile)) {
      throw new Error(`Env file not found: ${resolvedEnvFile}`);
    }
    applyEnvFile(resolvedEnvFile, targetEnv);
  }
}
