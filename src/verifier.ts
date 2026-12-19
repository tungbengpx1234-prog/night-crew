import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { fetchSonarQualityGate, type SonarClientOptions } from "./sonar.js";
import type { CheckCommandResult, VerificationResult } from "./types.js";

const execFileAsync = promisify(execFile);

async function runCheck(
  name: string,
  command: string,
  args: string[],
  cwd: string,
): Promise<CheckCommandResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
    });
    const combined = `${stdout}\n${stderr}`.trim();
    return {
      name,
      command: `${command} ${args.join(" ")}`,
      passed: true,
      exitCode: 0,
      outputExcerpt: combined.slice(-500),
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const execErr = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    const combined = `${execErr.stdout ?? ""}\n${execErr.stderr ?? ""}\n${execErr.message ?? ""}`.trim();
    return {
      name,
      command: `${command} ${args.join(" ")}`,
      passed: false,
      exitCode: typeof execErr.code === "number" ? execErr.code : 1,
      outputExcerpt: combined.slice(-500),
      durationMs: Date.now() - start,
    };
  }
}

/**
 * Verify a candidate fix inside an isolated worktree:
 * 1. npm test
 * 2. npm run typecheck
 * 3. eslint on the fixed file (must have 0 errors)
 * 4. SonarQube Quality Gate check (when SONAR_PROJECT_KEY is configured)
 */
export async function verifyWorktreeFix(options: {
  worktreePath: string;
  targetRelPath: string;
  fixedFilePath: string;
  sonar: SonarClientOptions;
}): Promise<VerificationResult> {
  const targetCwd =
    options.targetRelPath === "."
      ? options.worktreePath
      : join(options.worktreePath, options.targetRelPath);

  const checks: CheckCommandResult[] = [];
  checks.push(await runCheck("test", "npm", ["test"], targetCwd));
  checks.push(await runCheck("typecheck", "npm", ["run", "typecheck"], targetCwd));
  checks.push(await runCheck("lint", "npx", ["eslint", options.fixedFilePath], targetCwd));

  const sonarGateStatus = await fetchSonarQualityGate(options.sonar);
  const allChecksPassed = checks.every((c) => c.passed) && sonarGateStatus !== "ERROR";

  return {
    passed: allChecksPassed,
    checks,
    sonarGateStatus,
  };
}
