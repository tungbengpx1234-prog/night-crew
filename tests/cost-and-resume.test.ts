import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runFixAndVerifyWorkflow } from "../src/agents.js";
import { CostGuard, estimateGpt54MiniUsd, parseTirionUsageFromJsonl } from "../src/cost.js";
import { ShiftLogger } from "../src/logger.js";
import { parsePrNumberFromUrl } from "../src/pr.js";
import { fetchSonarFileIssueCount, fetchSonarFindings, fetchSonarPrStatus } from "../src/sonar.js";
import type { Finding, NightCrewConfig, PlannedTask } from "../src/types.js";

const tmpDirs: string[] = [];

function makeTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "nc-cost-resume-"));
  tmpDirs.push(dir);
  mkdirSync(join(dir, "target", "src"), { recursive: true });
  writeFileSync(join(dir, "target", "src", "sample.ts"), "export const x = isNaN(1);\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("CostGuard and Tirion usage parser", () => {
  it("computes exact gpt-5.4-mini pricing and enforces persistent hard cap", () => {
    const usd = estimateGpt54MiniUsd(100_000, 80_000, 2_000);
    // 20k uncached * 0.75/1M = 0.015; 80k cached * 0.075/1M = 0.006; 2k out * 4.5/1M = 0.009 -> 0.030
    expect(usd).toBeCloseTo(0.03, 5);

    const dir = mkdtempSync(join(tmpdir(), "nc-cost-"));
    tmpDirs.push(dir);

    const transcript = join(dir, "sample.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "session_usage",
        data: {
          cost: {
            input_tokens: 50_000,
            cached_input_tokens: 40_000,
            output_tokens: 1_000,
            estimated_usd_micros: 0,
          },
        },
      }) + "\n",
      "utf8",
    );
    const parsed = parseTirionUsageFromJsonl(transcript);
    expect(parsed.inputTokens).toBe(50_000);
    expect(parsed.costUsd).toBeGreaterThan(0.01);

    const guard1 = new CostGuard(dir, 0.1);
    expect(guard1.canSpend(0.05)).toBe(true);
    guard1.recordUsage({
      taskId: "t1",
      phase: "fix",
      inputTokens: 50_000,
      cachedInputTokens: 40_000,
      outputTokens: 1_000,
      costUsd: 0.07,
    });
    expect(guard1.canSpend(0.05)).toBe(false);

    // Reload from disk (simulates crash/restart) and confirm cap is preserved
    const guard2 = new CostGuard(dir, 0.1);
    expect(guard2.getSummary().totalCostUsd).toBeCloseTo(0.07, 5);
    expect(guard2.canSpend(0.05)).toBe(false);
    expect(guard2.remainingBudgetUsd()).toBeCloseTo(0.03, 5);
  });
});

describe("SonarQube per-issue & live PR status API", () => {
  it("supports per-issue granularity, file issue counts, and PR verdict polling", async () => {
    const mockFetch: typeof fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/api/project_pull_requests/list")) {
        return new Response(
          JSON.stringify({
            pullRequests: [{ key: "42", commit: { sha: "abc1234" }, status: { qualityGateStatus: "OK" } }],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/api/qualitygates/project_status") && u.includes("pullRequest=42")) {
        return new Response(JSON.stringify({ projectStatus: { status: "OK" } }), { status: 200 });
      }
      if (u.includes("/api/issues/search") && u.includes("pullRequest=42")) {
        return new Response(JSON.stringify({ total: 0, issues: [] }), { status: 200 });
      }
      if (u.includes("/api/issues/search") && u.includes("target%2Fsrc%2Fsample.ts")) {
        return new Response(JSON.stringify({ total: 3, issues: [] }), { status: 200 });
      }
      if (u.includes("/api/issues/search")) {
        return new Response(
          JSON.stringify({
            total: 2,
            issues: [
              {
                key: "K1",
                rule: "typescript:S7773",
                severity: "MINOR",
                component: "org_proj:target/src/sample.ts",
                line: 10,
                message: "Prefer Number.isNaN",
              },
              {
                key: "K2",
                rule: "typescript:S128",
                severity: "BLOCKER",
                component: "org_proj:target/src/sample.ts",
                line: 25,
                message: "End switch case",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const issues = await fetchSonarFindings({
      projectKey: "org_proj",
      granularity: "issue",
      fetchImpl: mockFetch,
    });
    expect(issues).toHaveLength(2);
    expect(issues[0]?.id).toContain("l10-s7773");
    expect(issues[1]?.severity).toBe("blocker");

    const count = await fetchSonarFileIssueCount(
      { projectKey: "org_proj", fetchImpl: mockFetch },
      "target/src/sample.ts",
    );
    expect(count).toBe(3);

    const verdict = await fetchSonarPrStatus({ projectKey: "org_proj", fetchImpl: mockFetch }, 42);
    expect(verdict.status).toBe("OK");
    expect(verdict.newIssues).toBe(0);
    expect(parsePrNumberFromUrl("https://github.com/a/b/pull/42")).toBe(42);
  });
});

describe("True Omega step-level crash-resume + live PR Sonar gate", () => {
  it("replays completed Fixer step from Omega journal on resume without re-invoking Tirion", async () => {
    const repoDir = makeTempGitRepo();
    const runDir = join(repoDir, "runs");
    const omegaDbPath = join(runDir, "omega-workflows.db");
    const logger = new ShiftLogger(join(runDir, "night-shift.log"), false);

    const finding: Finding = {
      id: "sonar-target-src-sample-ts-l1-s7773",
      source: "sonarqube",
      filePath: "src/sample.ts",
      severity: "minor",
      summary: "Prefer Number.isNaN",
      details: [{ ruleId: "typescript:S7773", line: 1, message: "Prefer Number.isNaN", severity: "minor" }],
    };
    const task: PlannedTask = {
      id: "task-sonar-sample-l1",
      findingId: finding.id,
      filePath: finding.filePath,
      branchName: "night-crew/fix-sample-l1",
      priorityScore: 50,
      rationale: "MINOR via sonarqube",
      finding,
    };
    const config: NightCrewConfig = {
      repoRoot: repoDir,
      targetDir: join(repoDir, "target"),
      runDir,
      tirionBin: "tirion",
      tirionTimeoutSec: 60,
      maxRepairRounds: 1,
      ollamaBaseUrl: "http://127.0.0.1:11434/v1",
      ollamaModel: "qwen3:4b",
      sonarProjectKey: "org_proj",
      sonarBaseUrl: "https://sonarcloud.io",
      openGithubPr: true,
      sonarPrGate: true,
      mergeVerifiedPr: true,
      maxBudgetUsd: 1.4,
      maxTasksPerShift: 5,
      durationHours: 0,
      pollIntervalSec: 1,
    };

    let tirionCalls = 0;
    let verifierCalls = 0;
    let mergedPrNum: number | null = null;

    // Run 1: Fixer succeeds, then simulated crash inside Verifier before completion
    const crashOutcome = await runFixAndVerifyWorkflow({
      config,
      shiftId: "shift-step-resume",
      task,
      attempt: 1,
      omegaDbPath,
      logger,
      deps: {
        runTirion: async ({ worktreePath, transcriptPath }) => {
          tirionCalls += 1;
          writeFileSync(join(worktreePath, "target", "src", "sample.ts"), "export const x = Number.isNaN(1);\n", "utf8");
          return { exitCode: 0, timedOut: false, durationMs: 50, sessionId: "s1", transcriptPath, stderrExcerpt: "" };
        },
        verifyFix: async () => {
          verifierCalls += 1;
          throw new Error("Simulated SIGKILL crash mid-verifier");
        },
      },
    });

    expect(crashOutcome.status).toBe("failed_rolled_back");
    expect(tirionCalls).toBe(1);
    expect(verifierCalls).toBe(1);

    // Note: in a real SIGKILL, finally{} does not run so the worktree remains on disk.
    // Re-create the worktree state as it would be after an abrupt SIGKILL so resume replays Verifier directly.
    execFileSync("git", ["worktree", "add", "-B", task.branchName, join(runDir, "worktrees", task.id), "HEAD"], {
      cwd: repoDir,
    });
    writeFileSync(
      join(runDir, "worktrees", task.id, "target", "src", "sample.ts"),
      "export const x = Number.isNaN(1);\n",
      "utf8",
    );

    // Run 2 (Resume with same shiftId + omegaDbPath): Omega journal MUST replay Fixer without calling runTirion!
    const resumed = await runFixAndVerifyWorkflow({
      config,
      shiftId: "shift-step-resume",
      task,
      attempt: 2,
      omegaDbPath,
      logger,
      deps: {
        runTirion: async () => {
          tirionCalls += 1;
          throw new Error("runTirion MUST NOT be called again after Omega Fixer checkpoint!");
        },
        verifyFix: async () => {
          verifierCalls += 1;
          return {
            passed: true,
            checks: [{ name: "test", command: "npm test", passed: true, exitCode: 0, outputExcerpt: "ok", durationMs: 10 }],
            sonarGateStatus: "OK",
          };
        },
        fetchSonarIssueCount: async () => 1,
        publishFix: async ({ commitSha, patchPath }) => ({
          mode: "github-pr",
          branchName: task.branchName,
          prUrl: "https://github.com/tungbengpx1234-prog/night-crew/pull/99",
          prNumber: 99,
          commitSha,
          reusedExisting: false,
          patchPath,
        }),
        waitForPr: async () => ({
          ciConclusion: "success",
          sonarVerdict: { status: "OK", newIssues: 0, issueSummaries: [], commitSha: "abc1234" },
        }),
        mergePr: async (_root, prNum) => {
          mergedPrNum = prNum;
        },
      },
    });

    expect(tirionCalls).toBe(1); // ZERO duplicate Tirion calls on resume!
    expect(verifierCalls).toBe(2);
    expect(resumed.status).toBe("completed");
    expect(resumed.sonarGateStatus).toBe("OK");
    expect(mergedPrNum).toBe(99);
  });
});
