import { join, resolve } from "node:path";
import {
  type CrewDeps,
  generateExecutiveSummaryWithOmega,
  runFixAndVerifyWorkflow,
  runScoutAndPlanWorkflow,
} from "./agents.js";
import { acquireShiftLock, ShiftLedger } from "./ledger.js";
import { ShiftLogger } from "./logger.js";
import { writeMorningReports } from "./report.js";
import { fetchSonarQualityGate } from "./sonar.js";
import type { Finding, NightCrewConfig, PlannedTask, ShiftRecord, TaskRecord } from "./types.js";
import { cleanupStaleWorktrees } from "./worktree.js";

function makeShiftId(now = new Date()): string {
  return `shift-${now.toISOString().replaceAll(/[:.]/g, "-")}`;
}

function taskRecordToPlanned(task: TaskRecord): PlannedTask {
  return {
    id: task.id,
    findingId: task.findingId,
    filePath: task.filePath,
    branchName: task.branchName,
    priorityScore: task.priorityScore,
    rationale: task.rationale,
    finding: JSON.parse(task.findingJson) as Finding,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export interface ShiftRunResult {
  shift: ShiftRecord;
  tasks: TaskRecord[];
  markdownReportPath: string;
  htmlReportPath: string;
  logFilePath: string;
}

/**
 * Top-level crash-safe orchestrator for Night Crew shifts.
 */
export class NightShiftOrchestrator {
  private readonly logFilePath: string;
  private readonly ledgerDbPath: string;
  private readonly omegaDbPath: string;
  private readonly markdownReportPath: string;
  private readonly htmlReportPath: string;
  private readonly logger: ShiftLogger;

  constructor(
    private readonly config: NightCrewConfig,
    private readonly deps?: CrewDeps,
    private readonly options?: { useReporterModel?: boolean },
  ) {
    this.logFilePath = join(config.runDir, "night-shift.log");
    this.ledgerDbPath = join(config.runDir, "night-crew-ledger.db");
    this.omegaDbPath = join(config.runDir, "omega-workflows.db");
    this.markdownReportPath = join(config.runDir, "morning-report.md");
    this.htmlReportPath = join(config.runDir, "morning-report.html");
    this.logger = new ShiftLogger(this.logFilePath, config.alsoConsole);
  }

  /**
   * Start a brand-new shift or resume the latest incomplete shift.
   */
  async run(mode: "start" | "resume"): Promise<ShiftRunResult> {
    const lock = acquireShiftLock(this.config.runDir);
    const ledger = new ShiftLedger(this.ledgerDbPath);

    try {
      const cleaned = await cleanupStaleWorktrees(
        this.config.repoRoot,
        resolve(this.config.runDir, "worktrees"),
      );
      if (cleaned > 0) {
        this.logger.log("system", `Cleaned ${cleaned} stale git worktree(s) left from prior run.`);
      }

      const { shift, resumed } = await this.initializeOrResumeShift(mode, ledger);
      const deadlineMs =
        this.config.durationHours > 0
          ? Date.now() + this.config.durationHours * 3600 * 1000
          : 0;

      await this.executePendingTasks(shift.id, ledger);

      // Continuous overnight mode (e.g., 6+ hours unattended): periodically re-scan & verify health
      if (deadlineMs > 0) {
        await this.runOvernightWatchLoop(shift.id, ledger, deadlineMs);
      }

      const finalShift = ledger.completeShift(shift.id, "completed");
      const finalTasks = ledger.listTasks(shift.id);
      const sonarGate = await fetchSonarQualityGate({
        projectKey: this.config.sonarProjectKey,
        token: this.config.sonarToken,
        baseUrl: this.config.sonarBaseUrl,
      });

      const completedCount = finalTasks.filter(
        (t) => t.state === "completed" || t.state === "pr_opened",
      ).length;
      const failedCount = finalTasks.filter((t) => t.state === "failed_rolled_back").length;

      const executiveSummary = await generateExecutiveSummaryWithOmega({
        config: this.config,
        shiftId: finalShift.id,
        completedCount,
        failedCount,
        totalCount: finalTasks.length,
        resumedCount: finalShift.resumedCount,
        sonarGateStatus: sonarGate,
        useModel: this.options?.useReporterModel,
      });

      writeMorningReports(
        {
          shift: finalShift,
          tasks: finalTasks,
          sonarGateStatus: sonarGate,
          executiveSummary,
          logFilePath: this.logFilePath,
          generatedAt: new Date(),
        },
        this.markdownReportPath,
        this.htmlReportPath,
      );

      this.logger.log(
        "reporter",
        `Morning report written: ${this.markdownReportPath} and ${this.htmlReportPath} (completed=${completedCount}/${finalTasks.length}, failed=${failedCount}, resumed=${resumed})`,
      );

      return {
        shift: finalShift,
        tasks: finalTasks,
        markdownReportPath: this.markdownReportPath,
        htmlReportPath: this.htmlReportPath,
        logFilePath: this.logFilePath,
      };
    } finally {
      ledger.close();
      lock.release();
    }
  }

  private async initializeOrResumeShift(
    mode: "start" | "resume",
    ledger: ShiftLedger,
  ): Promise<{ shift: ShiftRecord; resumed: boolean }> {
    if (mode === "resume") {
      const latest = ledger.getLatestShift();
      if (latest && latest.status !== "completed") {
        const shift = ledger.markShiftResumed(latest.id);
        const recovered = ledger.recoverInterruptedTasks(shift.id);
        const tasks = ledger.listTasks(shift.id);
        const completedIds = tasks
          .filter((t) => t.state === "completed" || t.state === "pr_opened" || t.state === "failed_rolled_back")
          .map((t) => t.id);
        const nextPending = tasks.find((t) => t.state === "pending");

        this.logger.log(
          "system",
          `RESUMED from checkpoint: shift=${shift.id} completed=${completedIds.length} skipped=[${completedIds.join(",")}] recovered_in_flight=[${recovered.map((r) => r.id).join(",")}] resuming=${nextPending?.id ?? "none"}`,
        );
        return { shift, resumed: true };
      }
    }

    const shiftId = makeShiftId();
    const shift = ledger.createShift(shiftId, this.config.targetDir);
    this.logger.log("system", `Started new Night Crew shift ${shift.id} targeting ${this.config.targetDir}`);

    const planned = await runScoutAndPlanWorkflow({
      config: this.config,
      shiftId: shift.id,
      omegaDbPath: this.omegaDbPath,
      logger: this.logger,
      deps: this.deps,
    });
    ledger.upsertPlannedTasks(shift.id, planned);
    return { shift, resumed: false };
  }

  private async executePendingTasks(shiftId: string, ledger: ShiftLedger): Promise<void> {
    const tasks = ledger.listTasks(shiftId);
    for (const taskRecord of tasks) {
      if (
        taskRecord.state === "completed" ||
        taskRecord.state === "pr_opened" ||
        taskRecord.state === "failed_rolled_back"
      ) {
        this.logger.log("system", `Skipping already-finished task ${taskRecord.id} (state=${taskRecord.state})`);
        continue;
      }

      const fixingRecord = ledger.transitionTask(taskRecord.id, "fixing", { incrementAttempt: true });
      const planned = taskRecordToPlanned(fixingRecord);

      const outcome = await runFixAndVerifyWorkflow({
        config: this.config,
        shiftId,
        task: planned,
        attempt: fixingRecord.attempts,
        omegaDbPath: this.omegaDbPath,
        logger: this.logger,
        deps: this.deps,
      });

      if (outcome.status === "completed") {
        const finalState = outcome.prUrl ? "pr_opened" : "completed";
        ledger.transitionTask(taskRecord.id, finalState, {
          diffSummary: outcome.diffSummary,
          commitSha: outcome.commitSha,
          prUrl: outcome.prUrl,
          errorMessage: null,
        });
      } else {
        ledger.transitionTask(taskRecord.id, "failed_rolled_back", {
          diffSummary: outcome.diffSummary,
          errorMessage: outcome.errorMessage,
        });
      }
    }
  }

  private async runOvernightWatchLoop(
    shiftId: string,
    ledger: ShiftLedger,
    deadlineMs: number,
  ): Promise<void> {
    let cycle = 0;
    while (Date.now() < deadlineMs) {
      cycle += 1;
      const remainingMin = Math.max(0, Math.round((deadlineMs - Date.now()) / 60000));
      const sonarGate = await fetchSonarQualityGate({
        projectKey: this.config.sonarProjectKey,
        token: this.config.sonarToken,
        baseUrl: this.config.sonarBaseUrl,
      });
      this.logger.log(
        "watch",
        `Overnight watch cycle #${cycle}: checking for new findings & SonarQube gate (${sonarGate}); ~${remainingMin}m remaining in shift.`,
      );

      const freshPlanned = await runScoutAndPlanWorkflow({
        config: this.config,
        shiftId: `${shiftId}-watch-${cycle}`,
        omegaDbPath: this.omegaDbPath,
        logger: this.logger,
        deps: this.deps,
      });
      const beforeCount = ledger.listTasks(shiftId).length;
      ledger.upsertPlannedTasks(shiftId, freshPlanned);
      const afterCount = ledger.listTasks(shiftId).length;
      if (afterCount > beforeCount) {
        this.logger.log("watch", `Discovered ${afterCount - beforeCount} new task(s); executing...`);
        await this.executePendingTasks(shiftId, ledger);
      }

      const sleepForMs = Math.min(this.config.pollIntervalSec * 1000, Math.max(0, deadlineMs - Date.now()));
      if (sleepForMs > 0) {
        await sleepMs(sleepForMs);
      }
    }
  }

  getStatus(): { shift: ShiftRecord | null; tasks: TaskRecord[] } {
    const ledger = new ShiftLedger(this.ledgerDbPath);
    try {
      const shift = ledger.getLatestShift();
      const tasks = shift ? ledger.listTasks(shift.id) : [];
      return { shift, tasks };
    } finally {
      ledger.close();
    }
  }

  async regenerateReport(): Promise<{ markdownPath: string; htmlPath: string }> {
    const { shift, tasks } = this.getStatus();
    if (!shift) {
      throw new Error(`No shift found in ${this.ledgerDbPath}`);
    }
    const sonarGate = await fetchSonarQualityGate({
      projectKey: this.config.sonarProjectKey,
      token: this.config.sonarToken,
      baseUrl: this.config.sonarBaseUrl,
    });
    const completedCount = tasks.filter((t) => t.state === "completed" || t.state === "pr_opened").length;
    const failedCount = tasks.filter((t) => t.state === "failed_rolled_back").length;
    const executiveSummary = await generateExecutiveSummaryWithOmega({
      config: this.config,
      shiftId: shift.id,
      completedCount,
      failedCount,
      totalCount: tasks.length,
      resumedCount: shift.resumedCount,
      sonarGateStatus: sonarGate,
      useModel: this.options?.useReporterModel,
    });
    return writeMorningReports(
      {
        shift,
        tasks,
        sonarGateStatus: sonarGate,
        executiveSummary,
        logFilePath: this.logFilePath,
        generatedAt: new Date(),
      },
      this.markdownReportPath,
      this.htmlReportPath,
    );
  }
}
