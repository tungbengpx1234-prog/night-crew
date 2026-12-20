import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeVerificationFailure,
  loadFailureNotes,
  recordFailureNote,
} from "../src/feedback.js";
import { NightShiftOrchestrator } from "../src/shift.js";
import { stripTrailingSlashes } from "../src/sonar.js";
import { buildTirionFixPrompt } from "../src/tirion.js";
import type { Finding, NightCrewConfig, TaskRecord } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const dir = tempDir("nc-repair-");
  mkdirSync(join(dir, "target", "src"), { recursive: true });
  writeFileSync(join(dir, "target", "src", "a.ts"), "var a = 1;\nconst unused = 2;\nexport { a };\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Night Crew Test"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir });
  return dir;
}

const findingA: Finding = {
  id: "eslint-src-a-ts",
  source: "eslint",
  filePath: "src/a.ts",
  severity: "major",
  summary: "2 issues in src/a.ts",
  details: [
    { ruleId: "no-var", line: 1, message: "Unexpected var", severity: "major" },
    { ruleId: "@typescript-eslint/no-unused-vars", line: 2, message: "'unused' is defined but never used", severity: "major" },
  ],
};

function makeConfig(repoDir: string, runDir: string): NightCrewConfig {
  return {
    repoRoot: repoDir,
    targetDir: join(repoDir, "target"),
    runDir,
    tirionBin: "tirion",
    tirionTimeoutSec: 30,
    ollamaBaseUrl: "http://127.0.0.1:11434/v1",
    ollamaModel: "night-crew-qwen3",
    sonarBaseUrl: "https://sonarcloud.io",
    openGithubPr: false,
    maxTasksPerShift: 5,
    durationHours: 0,
    pollIntervalSec: 1,
    alsoConsole: false,
  };
}

const lintFail = {
  passed: false,
  checks: [
    { name: "test", command: "npm test", passed: true, exitCode: 0, outputExcerpt: "ok", durationMs: 1 },
    {
      name: "lint",
      command: "npx eslint src/a.ts",
      passed: false,
      exitCode: 1,
      outputExcerpt: "2:7  error  'unused' is defined but never used  @typescript-eslint/no-unused-vars",
      durationMs: 1,
    },
  ],
  sonarGateStatus: "OFFLINE_SKIPPED" as const,
};
const allPass = {
  passed: true,
  checks: [{ name: "lint", command: "npx eslint", passed: true, exitCode: 0, outputExcerpt: "", durationMs: 1 }],
  sonarGateStatus: "OK" as const,
};

describe("Verifier -> Tirion feedback loop", () => {
  it("repairs a near-miss fix by handing the failing lint output back to Tirion", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    const prompts: Array<{ repairFeedback?: string }> = [];
    let verifications = 0;
    const orch = new NightShiftOrchestrator(
      makeConfig(repoDir, runDir),
      {
        scanLocal: async () => [findingA],
        fetchSonar: async () => [],
        runTirion: async ({ worktreePath, finding, repairFeedback }) => {
          prompts.push({ repairFeedback });
          const content = repairFeedback ? "const a = 1;\nexport { a };\n" : "const a = 1;\nconst unused = 2;\nexport { a };\n";
          writeFileSync(join(worktreePath, "target", finding.filePath), content, "utf8");
          return { exitCode: 0, timedOut: false, durationMs: 5, sessionId: "s", transcriptPath: "t", stderrExcerpt: "" };
        },
        verifyFix: async () => {
          verifications += 1;
          return verifications === 1 ? lintFail : allPass;
        },
      },
      { useReporterModel: false },
    );
    const res = await orch.run("start");
    expect(res.tasks[0]?.state).toBe("completed");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.repairFeedback).toBeUndefined();
    expect(prompts[1]?.repairFeedback).toContain("no-unused-vars");
    const log = readFileSync(res.logFilePath, "utf8");
    expect(log).toContain("Repair round 1/2");
    expect(log).toContain("passed verification after 1 Tirion repair round(s)");
    expect(existsSync(join(runDir, "feedback"))).toBe(false);
  });

  it("rolls back after the repair budget is spent and remembers the failure for the next retry", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    let calls = 0;
    const orch = new NightShiftOrchestrator(
      { ...makeConfig(repoDir, runDir), maxRepairRounds: 1 },
      {
        scanLocal: async () => [findingA],
        fetchSonar: async () => [],
        runTirion: async ({ worktreePath, finding }) => {
          calls += 1;
          writeFileSync(join(worktreePath, "target", finding.filePath), "const a = 1;\nconst unused = 2;\nexport { a };\n", "utf8");
          return { exitCode: 0, timedOut: false, durationMs: 5, sessionId: "s", transcriptPath: "t", stderrExcerpt: "" };
        },
        verifyFix: async () => lintFail,
      },
      { useReporterModel: false },
    );
    const res = await orch.run("start");
    expect(calls).toBe(2);
    expect(res.tasks[0]?.state).toBe("failed_rolled_back");
    expect(res.tasks[0]?.errorMessage).toContain("after 1 Tirion repair round(s)");
    expect(loadFailureNotes(runDir, findingA.id)).toContain("never used");
  });

  it("stops repairing when Tirion fails during a repair round", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    let calls = 0;
    const orch = new NightShiftOrchestrator(
      makeConfig(repoDir, runDir),
      {
        scanLocal: async () => [findingA],
        fetchSonar: async () => [],
        runTirion: async ({ worktreePath, finding, repairFeedback }) => {
          calls += 1;
          if (!repairFeedback) {
            writeFileSync(join(worktreePath, "target", finding.filePath), "const a = 1;\nconst unused = 2;\nexport { a };\n", "utf8");
          }
          return {
            exitCode: repairFeedback ? 1 : 0,
            timedOut: false,
            durationMs: 5,
            sessionId: "s",
            transcriptPath: "t",
            stderrExcerpt: "boom",
          };
        },
        verifyFix: async () => lintFail,
      },
      { useReporterModel: false },
    );
    const res = await orch.run("start");
    expect(calls).toBe(2);
    expect(res.tasks[0]?.state).toBe("failed_rolled_back");
  });
});

describe("Feedback memory helpers", () => {
  it("keeps only the latest three notes and survives corrupt files", () => {
    const runDir = tempDir("nc-fb-");
    expect(loadFailureNotes(runDir, "x/y")).toBeUndefined();
    for (const n of [1, 2, 3, 4]) recordFailureNote(runDir, "x/y", `note ${n}`);
    const notes = loadFailureNotes(runDir, "x/y") ?? "";
    expect(notes).not.toContain("note 1");
    expect(notes).toContain("note 4");
    writeFileSync(join(runDir, "feedback", "bad.json"), "{not json", "utf8");
    expect(loadFailureNotes(runDir, "bad")).toBeUndefined();
    recordFailureNote(runDir, "bad", "fresh");
    expect(loadFailureNotes(runDir, "bad")).toContain("fresh");
    writeFileSync(join(runDir, "feedback", "empty.json"), "[]", "utf8");
    expect(loadFailureNotes(runDir, "empty")).toBeUndefined();
  });

  it("describes Sonar gate failures and unknown failures", () => {
    expect(describeVerificationFailure({ passed: false, checks: [], sonarGateStatus: "ERROR" })).toContain("Quality Gate");
    expect(describeVerificationFailure({ passed: false, checks: [], sonarGateStatus: "OK" })).toContain("unknown");
  });

  it("adds prior failure notes and repair feedback to the Tirion prompt", () => {
    const prompt = buildTirionFixPrompt("target", findingA, "var a = 1;\n", {
      priorFailureNotes: "Rejected attempt 1: unused",
      repairFeedback: "[lint] 'unused' is defined but never used",
    });
    expect(prompt).toContain("Do not repeat these mistakes");
    expect(prompt).toContain("REPAIR ROUND");
    expect(buildTirionFixPrompt("target", findingA)).not.toContain("REPAIR ROUND");
  });

  it("strips trailing slashes without regex backtracking", () => {
    expect(stripTrailingSlashes("https://sonarcloud.io///")).toBe("https://sonarcloud.io");
    expect(stripTrailingSlashes("https://sonarcloud.io")).toBe("https://sonarcloud.io");
    expect(stripTrailingSlashes("///")).toBe("");
  });
});

describe("SonarQube finding scoping", () => {
  const sonarSrc: Finding = { ...findingA, id: "sonar-src-sonar-ts", source: "sonarqube", filePath: "src/sonar.ts" };
  const sonarTarget: Finding = { ...findingA, id: "sonar-target-src-a-ts", source: "sonarqube", filePath: "target/src/a.ts" };

  it("drops Sonar issues outside the target and rewrites paths relative to it", async () => {
    const { scopeSonarFindingsToTarget, mergeFindingsByFile } = await import("../src/agents.js");
    expect(scopeSonarFindingsToTarget([sonarSrc, sonarTarget], "target").map((f) => f.filePath)).toEqual(["src/a.ts"]);
    expect(scopeSonarFindingsToTarget([sonarSrc], ".")).toHaveLength(1);
    expect(scopeSonarFindingsToTarget([sonarSrc], "")).toHaveLength(1);
    const merged = mergeFindingsByFile([
      { ...sonarTarget, filePath: "src/a.ts" },
      findingA,
      { ...findingA, filePath: "src/b.ts" },
    ]);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.details).toHaveLength(2);
    expect(merged[0]?.summary).toContain("sonarqube + eslint");
  });
});

describe("Morning report handover", () => {
  const base = {
    id: "t",
    shiftId: "s",
    findingId: "f",
    branchName: "b",
    priorityScore: 1,
    rationale: "r",
    attempts: 1,
    findingJson: "{}",
    diffSummary: null,
    prUrl: null,
    commitSha: null,
    errorMessage: null,
    startedAt: null,
    updatedAt: "2026-12-20T00:00:00.000Z",
    completedAt: null,
  };
  const tasks: TaskRecord[] = [
    { ...base, id: "a", filePath: "src/a.ts", state: "failed_rolled_back", errorMessage: "lint | exit 1" },
    { ...base, id: "a-r2", filePath: "src/a.ts", state: "completed", commitSha: "abcdef1234" },
    { ...base, id: "b", filePath: "src/b.ts", state: "failed_rolled_back", errorMessage: "lint | exit 1" },
    { ...base, id: "e", filePath: "src/e.ts", state: "failed_rolled_back" },
    { ...base, id: "c", filePath: "src/c.ts", state: "pr_opened", prUrl: "https://example.com/pr/1" },
    { ...base, id: "d", filePath: "src/d.ts", state: "pending" },
  ];

  it("groups attempts per file and lists what needs a human", async () => {
    const { summarizeByFile, renderMorningReportMarkdown, renderMorningReportHtml } = await import("../src/report.js");
    const outcomes = summarizeByFile(tasks);
    expect(outcomes.map((o) => `${o.filePath}:${o.status}:${o.rounds}`)).toEqual([
      "src/a.ts:fixed:2",
      "src/b.ts:needs_you:1",
      "src/c.ts:fixed:1",
      "src/d.ts:needs_you:1",
      "src/e.ts:needs_you:1",
    ]);
    expect(outcomes[0]?.ref).toBe("abcdef1");
    expect(outcomes[2]?.ref).toBe("https://example.com/pr/1");
    expect(outcomes[1]?.lastError).toBe("lint | exit 1");
    expect(outcomes[4]?.lastError).toBe("still pending");
    const shift = { id: "s", targetDir: "target", status: "completed" as const, resumedCount: 0, startedAt: "x", updatedAt: "x" };
    for (const gate of ["OK", "ERROR", "OFFLINE_SKIPPED"] as const) {
      const data = { shift: shift as never, tasks, sonarGateStatus: gate, executiveSummary: "e", logFilePath: "l", generatedAt: new Date() };
      const md = renderMorningReportMarkdown(data);
      const html = renderMorningReportHtml(data);
      expect(md).toContain("## Needs You This Morning");
      expect(md).toContain("2/5 file(s) fixed");
      expect(md).toContain("lint / exit 1");
      expect(html).toContain("Needs You This Morning");
    }
    const empty = { shift: shift as never, tasks: [], sonarGateStatus: "OK" as const, executiveSummary: "e", logFilePath: "l", generatedAt: new Date() };
    expect(renderMorningReportMarkdown(empty)).toContain("0/0 file(s)");
  });
});
