import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NightShiftOrchestrator } from "../src/shift.js";
import { buildTirionFixPrompt, readFindingFileContent } from "../src/tirion.js";
import type { Finding, NightCrewConfig } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function initTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "nc-night-"));
  dirs.push(dir);
  mkdirSync(join(dir, "target", "src"), { recursive: true });
  writeFileSync(join(dir, "target", "src", "a.ts"), "var a = 1;\nexport { a };\n", "utf8");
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
  summary: "1 issue in src/a.ts",
  details: [{ ruleId: "no-var", line: 1, message: "Unexpected var", severity: "major" }],
};

function makeConfig(repoDir: string, runDir: string, durationHours: number): NightCrewConfig {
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
    durationHours,
    pollIntervalSec: 1,
    alsoConsole: false,
  };
}

const okTirion = (counter: { n: number }) => async ({ worktreePath, finding }: { worktreePath: string; finding: Finding }) => {
  counter.n += 1;
  writeFileSync(join(worktreePath, "target", finding.filePath), "const a = 1;\nexport { a };\n", "utf8");
  return {
    exitCode: 0,
    timedOut: false,
    durationMs: 10,
    sessionId: `sess_${counter.n}`,
    transcriptPath: "t.jsonl",
    stderrExcerpt: "",
  };
};

const passingChecks = async () => ({
  passed: true,
  checks: [{ name: "test", command: "npm test", passed: true, exitCode: 0, outputExcerpt: "ok", durationMs: 1 }],
  sonarGateStatus: "OFFLINE_SKIPPED" as const,
});

describe("Overnight unattended shift window", () => {
  it("keeps running watch cycles with audits and interim reports until the duration window ends", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    const counter = { n: 0 };
    let scans = 0;
    const orch = new NightShiftOrchestrator(
      makeConfig(repoDir, runDir, 4 / 3600),
      {
        scanLocal: async () => {
          scans += 1;
          return [findingA];
        },
        fetchSonar: async () => [],
        runTirion: okTirion(counter),
        verifyFix: passingChecks,
      },
      { useReporterModel: false },
    );
    const started = Date.now();
    const res = await orch.run("start");
    expect(Date.now() - started).toBeGreaterThanOrEqual(3500);
    expect(res.shift.status).toBe("completed");
    expect(scans).toBeGreaterThanOrEqual(2);
    // The finding was fixed on the first pass, so later cycles must not redo it.
    expect(counter.n).toBe(1);
    const log = readFileSync(res.logFilePath, "utf8");
    expect(log).toContain("Shift window: ");
    expect(log).toContain("Overnight watch cycle #1");
    expect(log).toContain("Health audit #1");
    expect(log).toContain("already fixed & verified");
    expect(log).toContain("Shift window reached its deadline");
    expect(log).toContain("Interim morning report updated");
    expect(existsSync(join(runDir, "shift-window.json"))).toBe(true);
  });

  it("queues a fresh retry task in later cycles for findings that were rolled back", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    const counter = { n: 0 };
    const orch = new NightShiftOrchestrator(
      { ...makeConfig(repoDir, runDir, 3 / 3600), maxRepairRounds: 0 },
      {
        scanLocal: async () => [findingA],
        fetchSonar: async () => [],
        runTirion: okTirion(counter),
        // Fail the first attempt, pass every retry.
        verifyFix: async () => ({
          passed: counter.n !== 1,
          checks: [
            {
              name: "lint",
              command: "npx eslint",
              passed: counter.n !== 1,
              exitCode: counter.n !== 1 ? 0 : 1,
              outputExcerpt: "",
              durationMs: 1,
            },
          ],
          sonarGateStatus: "OFFLINE_SKIPPED" as const,
        }),
      },
      { useReporterModel: false },
    );
    const res = await orch.run("start");
    expect(counter.n).toBeGreaterThanOrEqual(2);
    const retry = res.tasks.find((t) => t.id === "task-eslint-src-a-ts-r2");
    expect(retry?.state).toBe("completed");
    expect(retry?.branchName).toBe("night-crew/fix-eslint-src-a-ts-r2");
    expect(res.tasks.find((t) => t.id === "task-eslint-src-a-ts")?.state).toBe("failed_rolled_back");
  });

  it("resumes the same persisted shift window after a crash instead of extending it", async () => {
    const repoDir = initTempGitRepo();
    const runDir = join(repoDir, "runs");
    mkdirSync(runDir, { recursive: true });
    const counter = { n: 0 };
    const deps = {
      scanLocal: async () => [findingA],
      fetchSonar: async () => [],
      runTirion: okTirion(counter),
      verifyFix: passingChecks,
    };
    // First window already expired: a resumed shift must finish immediately without new cycles.
    const { ShiftLedger } = await import("../src/ledger.js");
    const ledger = new ShiftLedger(join(runDir, "night-crew-ledger.db"));
    ledger.createShift("shift-window-crashed", join(repoDir, "target"));
    ledger.close();
    writeFileSync(
      join(runDir, "shift-window.json"),
      JSON.stringify({ shiftId: "shift-window-crashed", deadlineMs: Date.now() - 1000 }),
      "utf8",
    );
    const orch = new NightShiftOrchestrator(makeConfig(repoDir, runDir, 6.2), deps, { useReporterModel: false });
    const res = await orch.run("resume");
    expect(res.shift.id).toBe("shift-window-crashed");
    expect(res.shift.status).toBe("completed");
    const log = readFileSync(res.logFilePath, "utf8");
    expect(log).toContain("Shift window: 6.2h unattended");
    expect(log).not.toContain("Overnight watch cycle #");
  });
});

describe("Tirion prompt carries the exact current file content", () => {
  it("embeds the file content and instructs a single write_file edit", () => {
    const repoDir = initTempGitRepo();
    const content = readFindingFileContent(repoDir, "target", findingA);
    expect(content).toContain("var a = 1;");
    const prompt = buildTirionFixPrompt("target", findingA, content);
    expect(prompt).toContain("Current exact content of target/src/a.ts");
    expect(prompt).toContain("var a = 1;");
    expect(prompt).toContain("write_file once");
    expect(readFindingFileContent(repoDir, "target", { ...findingA, filePath: "src/missing.ts" })).toBeUndefined();
    expect(readFindingFileContent(repoDir, ".", { ...findingA, filePath: "target/src/a.ts" })).toContain("var a");
  });
});
