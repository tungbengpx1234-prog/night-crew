export type FindingSource = "sonarqube" | "eslint" | "typecheck" | "npm-audit";

export type FindingSeverity = "blocker" | "critical" | "major" | "minor";

export interface FindingDetail {
  ruleId: string;
  line: number;
  message: string;
  severity: FindingSeverity;
}

export interface Finding {
  id: string;
  source: FindingSource;
  filePath: string;
  severity: FindingSeverity;
  summary: string;
  details: FindingDetail[];
}

export interface PlannedTask {
  id: string;
  findingId: string;
  filePath: string;
  branchName: string;
  priorityScore: number;
  rationale: string;
  finding: Finding;
}

export type TaskState =
  | "pending"
  | "fixing"
  | "verified"
  | "pr_opened"
  | "completed"
  | "failed_rolled_back";

export interface TaskRecord {
  id: string;
  shiftId: string;
  findingId: string;
  filePath: string;
  branchName: string;
  priorityScore: number;
  rationale: string;
  state: TaskState;
  attempts: number;
  findingJson: string;
  diffSummary: string | null;
  commitSha: string | null;
  prUrl: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface ShiftRecord {
  id: string;
  targetDir: string;
  status: "running" | "completed" | "failed";
  resumedCount: number;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface CheckCommandResult {
  name: string;
  command: string;
  passed: boolean;
  exitCode: number;
  outputExcerpt: string;
  durationMs: number;
}

export interface VerificationResult {
  passed: boolean;
  checks: CheckCommandResult[];
  sonarGateStatus: "OK" | "ERROR" | "OFFLINE_SKIPPED";
}

export interface TirionRunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  sessionId: string | null;
  transcriptPath: string;
  stderrExcerpt: string;
}

export interface PrOutcome {
  mode: "github-pr" | "local-branch";
  branchName: string;
  prUrl: string | null;
  prNumber?: number | null;
  commitSha: string;
  reusedExisting: boolean;
  patchPath: string | null;
}

export interface SonarPrVerdict {
  status: "OK" | "ERROR" | "PENDING" | "UNAVAILABLE";
  newIssues: number;
  issueSummaries: string[];
  commitSha: string | null;
}

export interface NightCrewConfig {
  repoRoot: string;
  targetDir: string;
  runDir: string;
  tirionBin: string;
  tirionInstructionsFile?: string;
  tirionTimeoutSec: number;
  /** How many verifier->Tirion repair rounds to run inside the worktree before rolling back. */
  maxRepairRounds?: number;
  ollamaBaseUrl: string;
  ollamaModel: string;
  sonarProjectKey?: string;
  sonarToken?: string;
  sonarBaseUrl: string;
  openGithubPr: boolean;
  /** When true (and openGithubPr is true), wait for GitHub Actions + SonarQube Cloud PR Quality Gate before accepting. */
  sonarPrGate?: boolean;
  /** When true (and openGithubPr + sonarPrGate pass 100%), squash-merge the verified PR into main. */
  mergeVerifiedPr?: boolean;
  /** When true, create 1 atomic task per SonarQube issue rather than grouping by file. */
  perIssue?: boolean;
  /** Hard USD budget cap across the shift (default $1.40, halting before $1.50). */
  maxBudgetUsd?: number;
  /** Minimum spacing in minutes between tasks during continuous overnight mode (0 = no pacing sleep). */
  paceMinutes?: number;
  maxTasksPerShift: number;
  /** Total unattended shift duration in hours (0 = single pass through planned tasks). */
  durationHours: number;
  /** Sleep interval in seconds between overnight watch cycles when durationHours > 0. */
  pollIntervalSec: number;
  alsoConsole?: boolean;
}

export interface MorningReportData {
  shift: ShiftRecord;
  tasks: TaskRecord[];
  sonarGateStatus: "OK" | "ERROR" | "OFFLINE_SKIPPED";
  executiveSummary: string;
  logFilePath: string;
  generatedAt: Date;
}
