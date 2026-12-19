import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ShiftLedger } from "../src/ledger.js";
import { NightShiftOrchestrator } from "../src/shift.js";
import type { Finding, NightCrewConfig } from "../src/types.js";
import { verifyWorktreeFix } from "../src/verifier.js";
import { cleanupStaleWorktrees, createFixWorktree } from "../src/worktree.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "nc-orch-"));
  dirs.push(dir);
  mkdirSync(join(dir, "target", "src"), { recursive: true });
  writeFileSync(join(dir, "target", "src", "a.ts"), "export const a = 1;\n", "utf8");
  writeFileSync(join(dir, "target", "src", "b.ts"), "export const b = 2;\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Night Crew Test"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
  return dir;
}

const sampleFindings: Finding[] = [
  {
    id: "eslint-src-a-ts",
    source: "eslint",
    filePath: "src/a.ts",
    severity: "critical",
    summary: "1 issue in src/a.ts",
    details: [{ ruleId: "eqeqeq", line: 1, message: "Use ===", severity: "critical" }],
  },
  {
    id: "eslint-src-b-ts",
    source: "eslint",
    filePath: "src/b.ts",
    severity: "major",
    summary: "1 issue in src/b.ts",
    details: [{ ruleId: "no-var", line: 1, message: "No var", severity: "major" }],
  },
];

function makeConfig(repoDir: string, runDir: string): NightCrewConfig {
  return {
    repoRoot: repoDir,
    targetDir: join(repoDir, "target"),
    runDir,
    tirionBin: "tirion",
    tirionTimeoutSec: 30,
    ollamaBaseUrl: "http://127.0.0.1:11434/v1",
    ollamaModel: "qwen3:4b",
    sonarBaseUrl: "https://sonarcloud.io",
    openGithubPr: false,
    maxTasksPerShift: 5,
    durationHours: 0,
    pollIntervalSec: 1,
    alsoConsole: false,
  };
}

describe("NightShiftOrchestrator (Omega SqliteWorkflowRunStore + crash resume)", () => {
  it("rolls back honestly when verification fails and commits when verification passes", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    const config = makeConfig(repoDir, runDir);

    const orch = new NightShiftOrchestrator(
      config,
      {
        scanLocal: async () => sampleFindings,
        fetchSonar: async () => [],
        runTirion: async ({ worktreePath, finding }) => {
          writeFileSync(
            join(worktreePath, "target", finding.filePath),
            `// updated\nexport const ok = true;\n`,
            "utf8",
          );
          return {
            exitCode: 0,
            timedOut: false,
            durationMs: 100,
            sessionId: "sess_1",
            transcriptPath: join(runDir, "t.jsonl"),
            stderrExcerpt: "",
          };
        },
        verifyFix: async ({ fixedFilePath }) => ({
          passed: fixedFilePath === "src/a.ts",
          checks: [
            {
              name: "test",
              command: "npm test",
              passed: fixedFilePath === "src/a.ts",
              exitCode: fixedFilePath === "src/a.ts" ? 0 : 1,
              outputExcerpt: fixedFilePath === "src/a.ts" ? "ok" : "failed",
              durationMs: 15,
            },
          ],
          sonarGateStatus: "OFFLINE_SKIPPED",
        }),
      },
      { useReporterModel: false },
    );

    const res = await orch.run("start");
    expect(res.shift.status).toBe("completed");
    expect(res.tasks.find((t) => t.filePath === "src/a.ts")?.state).toBe("completed");
    expect(res.tasks.find((t) => t.filePath === "src/b.ts")?.state).toBe("failed_rolled_back");
    expect(existsSync(res.markdownReportPath)).toBe(true);
    expect(existsSync(res.htmlReportPath)).toBe(true);

    const status = orch.getStatus();
    expect(status.shift?.id).toBe(res.shift.id);
    const regen = await orch.regenerateReport();
    expect(existsSync(regen.markdownPath)).toBe(true);
  });

  it("resumes cleanly after an abrupt crash (SIGKILL state), cleans stale worktrees, and never repeats completed tasks", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    const config = makeConfig(repoDir, runDir);

    // Simulate state left on disk by SIGKILL right after task 1 completed and while task 2 was fixing
    const ledger = new ShiftLedger(join(runDir, "night-crew-ledger.db"));
    ledger.createShift("shift-crashed", config.targetDir);
    ledger.upsertPlannedTasks("shift-crashed", [
      {
        id: "task-eslint-src-a-ts",
        findingId: sampleFindings[0]!.id,
        filePath: "src/a.ts",
        branchName: "night-crew/fix-eslint-src-a-ts",
        priorityScore: 55,
        rationale: "CRITICAL",
        finding: sampleFindings[0]!,
      },
      {
        id: "task-eslint-src-b-ts",
        findingId: sampleFindings[1]!.id,
        filePath: "src/b.ts",
        branchName: "night-crew/fix-eslint-src-b-ts",
        priorityScore: 40,
        rationale: "MAJOR",
        finding: sampleFindings[1]!,
      },
    ]);
    ledger.transitionTask("task-eslint-src-a-ts", "fixing", { incrementAttempt: true });
    ledger.transitionTask("task-eslint-src-a-ts", "completed", { commitSha: "aaaaaaa", diffSummary: "1 file" });
    ledger.transitionTask("task-eslint-src-b-ts", "fixing", { incrementAttempt: true });
    ledger.close();

    // Leave a stale git worktree behind from the killed process
    await createFixWorktree(repoDir, join(runDir, "worktrees"), "task-eslint-src-b-ts", "night-crew/fix-eslint-src-b-ts");

    const executedFiles: string[] = [];
    const orch = new NightShiftOrchestrator(
      config,
      {
        scanLocal: async () => sampleFindings,
        fetchSonar: async () => [],
        runTirion: async ({ worktreePath, finding }) => {
          executedFiles.push(finding.filePath);
          writeFileSync(
            join(worktreePath, "target", finding.filePath),
            `// recovered after crash\nexport const b = 42;\n`,
            "utf8",
          );
          return {
            exitCode: 0,
            timedOut: false,
            durationMs: 80,
            sessionId: "sess_resumed",
            transcriptPath: join(runDir, "t2.jsonl"),
            stderrExcerpt: "",
          };
        },
        verifyFix: async () => ({
          passed: true,
          checks: [{ name: "test", command: "npm test", passed: true, exitCode: 0, outputExcerpt: "ok", durationMs: 10 }],
          sonarGateStatus: "OFFLINE_SKIPPED",
        }),
      },
      { useReporterModel: false },
    );

    const res = await orch.run("resume");
    expect(res.shift.id).toBe("shift-crashed");
    expect(res.shift.resumedCount).toBe(1);
    expect(res.shift.status).toBe("completed");
    expect(executedFiles).toEqual(["src/b.ts"]); // src/a.ts was NOT repeated!

    const logText = readFileSync(res.logFilePath, "utf8");
    expect(logText).toContain("Cleaned 1 stale git worktree(s)");
    expect(logText).toContain("RESUMED from checkpoint: shift=shift-crashed completed=1 skipped=[task-eslint-src-a-ts]");
    expect(await cleanupStaleWorktrees(repoDir, join(runDir, "worktrees"))).toBe(0);
  });

  it("verifies a real target/ worktree with test, typecheck, and lint checks", async () => {
    const result = await verifyWorktreeFix({
      worktreePath: process.cwd(),
      targetRelPath: "target",
      fixedFilePath: "src/currency.ts",
      sonar: {},
    });
    // Baseline currency.ts passes test + typecheck, fails lint (expected before fix)
    expect(result.checks.find((c) => c.name === "test")?.passed).toBe(true);
    expect(result.checks.find((c) => c.name === "typecheck")?.passed).toBe(true);
    expect(result.checks.find((c) => c.name === "lint")?.passed).toBe(false);
    expect(result.passed).toBe(false);
  });
});
