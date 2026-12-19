import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PlannedTask, PrOutcome, VerificationResult } from "./types.js";

const execFileAsync = promisify(execFile);

function buildPrBody(task: PlannedTask, verification: VerificationResult): string {
  const checkLines = verification.checks
    .map((c) => `- **${c.name}** (\`${c.command}\`): ${c.passed ? "PASSED" : "FAILED"} (${c.durationMs}ms)`)
    .join("\n");
  const findingLines = task.finding.details
    .map((d) => `- Line ${d.line} [\`${d.ruleId}\`]: ${d.message}`)
    .join("\n");

  return [
    "## Automated Night Crew Fix",
    "",
    `- **Target file**: \`${task.filePath}\``,
    `- **Priority score**: ${task.priorityScore}/100 (${task.rationale})`,
    `- **SonarQube Quality Gate**: ${verification.sonarGateStatus}`,
    "",
    "### Findings Addressed",
    findingLines,
    "",
    "### Verification Checks",
    checkLines,
    "",
    "_Opened automatically by Night Crew (Omega + Tirion). Human review required before merge — Night Crew never auto-merges._",
  ].join("\n");
}

/**
 * Idempotently publish a verified fix branch as a GitHub PR (never auto-merged),
 * or record the verified local branch & patch in offline mode.
 */
export async function publishVerifiedFix(options: {
  repoRoot: string;
  task: PlannedTask;
  commitSha: string;
  patchPath: string | null;
  verification: VerificationResult;
  openGithubPr: boolean;
}): Promise<PrOutcome> {
  if (!options.openGithubPr) {
    return {
      mode: "local-branch",
      branchName: options.task.branchName,
      prUrl: null,
      commitSha: options.commitSha,
      reusedExisting: false,
      patchPath: options.patchPath,
    };
  }

  await execFileAsync("git", ["push", "-u", "origin", options.task.branchName, "--force-with-lease"], {
    cwd: options.repoRoot,
  });

  const existing = await execFileAsync(
    "gh",
    ["pr", "list", "--head", options.task.branchName, "--json", "url", "--limit", "1"],
    { cwd: options.repoRoot },
  );
  const parsed = JSON.parse(existing.stdout) as Array<{ url: string }>;
  if (parsed.length > 0 && parsed[0]?.url) {
    return {
      mode: "github-pr",
      branchName: options.task.branchName,
      prUrl: parsed[0].url,
      commitSha: options.commitSha,
      reusedExisting: true,
      patchPath: options.patchPath,
    };
  }

  const title = `fix(night-crew): resolve ${options.task.finding.details.length} issue(s) in ${options.task.filePath}`;
  const body = buildPrBody(options.task, options.verification);
  const created = await execFileAsync(
    "gh",
    ["pr", "create", "--base", "main", "--head", options.task.branchName, "--title", title, "--body", body],
    { cwd: options.repoRoot },
  );

  return {
    mode: "github-pr",
    branchName: options.task.branchName,
    prUrl: created.stdout.trim(),
    commitSha: options.commitSha,
    reusedExisting: false,
    patchPath: options.patchPath,
  };
}
