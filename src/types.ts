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
  prUrl: string | null;
  commitSha: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
}

export interface ShiftRecord {
  id: string;
  status: "running" | "completed" | "failed";
  targetDir: string;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  resumedCount: number;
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

export interface PrOutcome {
  mode: "github-pr" | "local-branch";
  branchName: string;
  prUrl: string | null;
  commitSha: string | null;
  reusedExisting: boolean;
  patchPath: string | null;
}

export interface TirionRunResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  sessionId: string | null;
  transcriptPath: string;
  stderrExcerpt: string;
}

export interface NightCrewConfig {
  repoRoot: string;
  targetDir: string;
  runDir: string;
  tirionBin: string;
  tirionInstructionsFile?: string;
  tirionTimeoutSec: number;
  /** Max verifier-feedback repair rounds per attempt (default 2). */
  maxRepairRounds?: number;
  ollamaBaseUrl: string;
  ollamaModel: string;
  sonarProjectKey?: string;
  sonarToken?: string;
  sonarBaseUrl: string;
  openGithubPr: boolean;
  maxTasksPerShift: number;
  durationHours: number;
  pollIntervalSec: number;
  alsoConsole: boolean;
}

export interface MorningReportData {
  shift: ShiftRecord;
  tasks: TaskRecord[];
  sonarGateStatus: "OK" | "ERROR" | "OFFLINE_SKIPPED";
  executiveSummary: string;
  logFilePath: string;
  generatedAt: Date;
}
