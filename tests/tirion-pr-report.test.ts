import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishVerifiedFix } from "../src/pr.js";
import { renderMorningReportHtml, renderMorningReportMarkdown, writeMorningReports } from "../src/report.js";
import { buildTirionFixPrompt, parseSessionIdFromJsonl, runTirionFix } from "../src/tirion.js";
import type { Finding, MorningReportData, PlannedTask } from "../src/types.js";
import { deterministicBranchName } from "../src/worktree.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sampleFinding: Finding = {
  id: "eslint-src-currency-ts",
  source: "eslint",
  filePath: "src/currency.ts",
  severity: "major",
  summary: "2 issues in src/currency.ts",
  details: [{ ruleId: "no-var", line: 8, message: "Unexpected var", severity: "major" }],
};

describe("Tirion runner, PR publisher, and Morning Report", () => {
  it("builds deterministic branch names, prompts, and parses session_id from JSONL", () => {
    expect(deterministicBranchName("eslint-src-currency-ts")).toBe("night-crew/fix-eslint-src-currency-ts");
    const prompt = buildTirionFixPrompt("target", sampleFinding);
    expect(prompt).toContain("target/src/currency.ts");
    expect(prompt).toContain("no-var");
    expect(prompt).toContain("/no_think");

    const sid = parseSessionIdFromJsonl(
      '{"type":"stream_header","data":{"session_id":"sess_abc123"}}\n{"type":"accepted"}',
    );
    expect(sid).toBe("sess_abc123");
  });

  it("captures stdout transcript and session_id when executing a headless Tirion binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-tirion-"));
    dirs.push(dir);
    const fakeBin = join(dir, "fake-tirion.sh");
    writeFileSync(
      fakeBin,
      '#!/usr/bin/env bash\necho \x27{"type":"stream_header","data":{"session_id":"sess_test_01"}}\x27\nexit 0\n',
      "utf8",
    );
    chmodSync(fakeBin, 0o755);

    const transcriptPath = join(dir, "transcript.jsonl");
    const res = await runTirionFix({
      tirionBin: fakeBin,
      worktreePath: dir,
      targetRelPath: "target",
      finding: sampleFinding,
      transcriptPath,
      timeoutSec: 10,
    });
    expect(res.exitCode).toBe(0);
    expect(res.sessionId).toBe("sess_test_01");
    expect(readFileSync(transcriptPath, "utf8")).toContain("sess_test_01");
  });

  it("records local-branch PR outcome cleanly in offline mode", async () => {
    const task: PlannedTask = {
      id: "task-1",
      findingId: sampleFinding.id,
      filePath: sampleFinding.filePath,
      branchName: "night-crew/fix-currency",
      priorityScore: 55,
      rationale: "MAJOR",
      finding: sampleFinding,
    };
    const outcome = await publishVerifiedFix({
      repoRoot: process.cwd(),
      task,
      commitSha: "1234567890abcdef",
      patchPath: "/tmp/t.patch",
      verification: { passed: true, checks: [], sonarGateStatus: "OFFLINE_SKIPPED" },
      openGithubPr: false,
    });
    expect(outcome.mode).toBe("local-branch");
    expect(outcome.prUrl).toBeNull();
    expect(outcome.commitSha).toBe("1234567890abcdef");
  });

  it("renders honest Markdown and HTML Morning Reports and writes them to disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-report-"));
    dirs.push(dir);
    const data: MorningReportData = {
      shift: {
        id: "shift-demo",
        status: "completed",
        targetDir: "/repo/target",
        startedAt: "2026-12-19T06:00:00.000Z",
        updatedAt: "2026-12-19T06:30:00.000Z",
        completedAt: "2026-12-19T06:30:00.000Z",
        resumedCount: 1,
      },
      tasks: [
        {
          id: "task-1",
          shiftId: "shift-demo",
          findingId: "f1",
          filePath: "src/currency.ts",
          branchName: "night-crew/fix-f1",
          priorityScore: 60,
          rationale: "MAJOR",
          state: "completed",
          attempts: 1,
          findingJson: "{}",
          diffSummary: "1 file changed",
          prUrl: "https://github.com/org/repo/pull/1",
          commitSha: "abc1234567",
          errorMessage: null,
          startedAt: "2026-12-19T06:01:00.000Z",
          updatedAt: "2026-12-19T06:05:00.000Z",
          completedAt: "2026-12-19T06:05:00.000Z",
        },
        {
          id: "task-2",
          shiftId: "shift-demo",
          findingId: "f2",
          filePath: "src/bad.ts",
          branchName: "night-crew/fix-f2",
          priorityScore: 50,
          rationale: "MAJOR",
          state: "failed_rolled_back",
          attempts: 1,
          findingJson: "{}",
          diffSummary: null,
          prUrl: null,
          commitSha: null,
          errorMessage: "Verification failed: lint <exit 1>",
          startedAt: "2026-12-19T06:06:00.000Z",
          updatedAt: "2026-12-19T06:07:00.000Z",
          completedAt: "2026-12-19T06:07:00.000Z",
        },
      ],
      sonarGateStatus: "OK",
      executiveSummary: "Completed 1 of 2 tasks; 1 failed and rolled back cleanly.",
      logFilePath: "runs/night-shift.log",
      generatedAt: new Date("2026-12-19T06:30:00.000Z"),
    };

    const md = renderMorningReportMarkdown(data);
    expect(md).toContain("UTC+7");
    expect(md).toContain("Completed & Verified | 1");
    expect(md).toContain("Verification failed: lint <exit 1>");

    const html = renderMorningReportHtml(data);
    expect(html).toContain("&lt;exit 1&gt;");
    expect(html).toContain("SonarQube Gate: OK");

    const mdPath = join(dir, "morning-report.md");
    const htmlPath = join(dir, "morning-report.html");
    writeMorningReports(data, mdPath, htmlPath);
    expect(readFileSync(mdPath, "utf8")).toContain("Night Crew — Morning Report");
    expect(readFileSync(htmlPath, "utf8")).toContain("<!doctype html>");
  });
});
