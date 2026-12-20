import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fetchSonarPrStatus, type SonarClientOptions } from "./sonar.js";
import type { PlannedTask, PrOutcome, SonarPrVerdict, VerificationResult } from "./types.js";

const execFileAsync = promisify(execFile);

export function parsePrNumberFromUrl(prUrl: string | null): number | null {
  if (!prUrl) return null;
  const parts = prUrl.trim().split("/");
  const last = parts[parts.length - 1] ?? "";
  const num = Number.parseInt(last, 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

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
    `- **Local verification**: ${verification.passed ? "PASSED" : "FAILED"}`,
    `- **SonarQube Cloud Gate (pre-PR)**: ${verification.sonarGateStatus}`,
    "",
    "### Findings Addressed",
    findingLines,
    "",
    "### Local Verification Checks",
    checkLines,
    "",
    "_Opened automatically by Night Crew (Omega + Tirion). CI + SonarQube Cloud PR Quality Gate must pass before merge._",
  ].join("\n");
}

/**
 * Idempotently publish a verified fix branch as a GitHub PR,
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
      prNumber: null,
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
    ["pr", "list", "--head", options.task.branchName, "--state", "open", "--json", "url,number", "--limit", "1"],
    { cwd: options.repoRoot },
  );
  const parsed = JSON.parse(existing.stdout) as Array<{ url: string; number?: number }>;
  if (parsed.length > 0 && parsed[0]?.url) {
    return {
      mode: "github-pr",
      branchName: options.task.branchName,
      prUrl: parsed[0].url,
      prNumber: parsed[0].number ?? parsePrNumberFromUrl(parsed[0].url),
      commitSha: options.commitSha,
      reusedExisting: true,
      patchPath: options.patchPath,
    };
  }

  const firstRule = options.task.finding.details[0]?.ruleId ?? "issue";
  const title = `fix(night-crew): resolve ${firstRule} in ${options.task.filePath}`;
  const body = buildPrBody(options.task, options.verification);
  const created = await execFileAsync(
    "gh",
    ["pr", "create", "--base", "main", "--head", options.task.branchName, "--title", title, "--body", body],
    { cwd: options.repoRoot },
  );
  const prUrl = created.stdout.trim();

  return {
    mode: "github-pr",
    branchName: options.task.branchName,
    prUrl,
    prNumber: parsePrNumberFromUrl(prUrl),
    commitSha: options.commitSha,
    reusedExisting: false,
    patchPath: options.patchPath,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface PrCiSonarResult {
  ciConclusion: "success" | "failure" | "timeout";
  sonarVerdict: SonarPrVerdict;
}

/**
 * Poll GitHub Actions workflow run for the PR head commit and live SonarQube Cloud PR Quality Gate.
 */
export async function waitForPrCiAndSonar(options: {
  repoRoot: string;
  prNumber: number;
  commitSha: string;
  sonar: SonarClientOptions;
  timeoutSec?: number;
  pollIntervalSec?: number;
}): Promise<PrCiSonarResult> {
  const timeoutMs = (options.timeoutSec ?? 300) * 1000;
  const pollMs = (options.pollIntervalSec ?? 8) * 1000;
  const deadline = Date.now() + timeoutMs;

  let ciConclusion: "success" | "failure" | "timeout" = "timeout";
  while (Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["run", "list", "--commit", options.commitSha, "--json", "status,conclusion", "--limit", "5"],
        { cwd: options.repoRoot },
      );
      const runs = JSON.parse(stdout) as Array<{ status?: string; conclusion?: string | null }>;
      const completed = runs.find((r) => r.status === "completed");
      if (completed) {
        ciConclusion = completed.conclusion === "success" ? "success" : "failure";
        break;
      }
    } catch {
      // Transient gh CLI error; keep polling until deadline
    }
    await sleep(pollMs);
  }

  if (ciConclusion !== "success") {
    const verdict = await fetchSonarPrStatus(options.sonar, options.prNumber);
    return { ciConclusion, sonarVerdict: verdict };
  }

  // Wait briefly for SonarQube Cloud to finish indexing the PR report for this commit
  let verdict: SonarPrVerdict = { status: "PENDING", newIssues: 0, issueSummaries: [], commitSha: null };
  const sonarDeadline = Math.min(deadline, Date.now() + 90_000);
  while (Date.now() < sonarDeadline) {
    verdict = await fetchSonarPrStatus(options.sonar, options.prNumber);
    if (
      (verdict.status === "OK" || verdict.status === "ERROR") &&
      (!verdict.commitSha || verdict.commitSha.startsWith(options.commitSha.slice(0, 7)))
    ) {
      break;
    }
    await sleep(5_000);
  }

  return { ciConclusion, sonarVerdict: verdict };
}

/**
 * Squash-merge a verified PR into main and fast-forward local main so subsequent worktrees
 * branch from the updated codebase with zero conflicts.
 */
export async function mergeVerifiedPr(repoRoot: string, prNumber: number): Promise<void> {
  await execFileAsync(
    "gh",
    ["pr", "merge", String(prNumber), "--squash", "--delete-branch"],
    { cwd: repoRoot },
  );
  await execFileAsync("git", ["fetch", "origin", "main"], { cwd: repoRoot });
  await execFileAsync("git", ["merge", "--ff-only", "origin/main"], { cwd: repoRoot });
}

/**
 * Close a PR whose CI or SonarQube Cloud Quality Gate failed and delete its remote branch.
 */
export async function closeFailedPr(
  repoRoot: string,
  prNumber: number,
  reason: string,
): Promise<void> {
  await execFileAsync(
    "gh",
    ["pr", "close", String(prNumber), "--delete-branch", "--comment", `Closing automatically: ${reason}`],
    { cwd: repoRoot },
  ).catch(() => undefined);
}
