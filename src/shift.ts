import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  type CrewDeps,
  generateExecutiveSummaryWithOmega,
  runFixAndVerifyWorkflow,
  runScoutAndPlanWorkflow,
} from "./agents.js";
import { CostGuard } from "./cost.js";
import { acquireShiftLock, ShiftLedger } from "./ledger.js";
import { ShiftLogger } from "./logger.js";
import { writeMorningReports } from "./report.js";
import { fetchSonarFileIssueCount, fetchSonarQualityGate } from "./sonar.js";
import type { Finding, NightCrewConfig, PlannedTask, ShiftRecord, TaskRecord } from "./types.js";
import { verifyWorktreeFix } from "./verifier.js";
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

interface ShiftWindow {
  shiftId: string;
  deadlineMs: number;
}

/**
 * Persist the overnight deadline so a crash + supervisor restart resumes the SAME
 * shift window instead of silently extending it by another full duration.
 */
function readShiftWindow(path: string): ShiftWindow | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ShiftWindow>;
    if (typeof parsed.shiftId === "string" && typeof parsed.deadlineMs === "number") {
      return { shiftId: parsed.shiftId, deadlineMs: parsed.deadlineMs };
    }
  } catch {
    // Corrupt window file: fall through and start a fresh window.
  }
  return null;
}

function writeShiftWindow(path: string, window: ShiftWindow): void {
  writeFileSync(path, `${JSON.stringify(window)}\n`, "utf8");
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
  private readonly windowPath: string;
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
    this.windowPath = join(config.runDir, "shift-window.json");
    this.logger = new ShiftLogger(this.logFilePath, config.alsoConsole);
  }

  /**
   * Start a brand-new shift or resume the latest incomplete shift.
   */
  async run(mode: "start" | "resume"): Promise<ShiftRunResult> {
    const lock = acquireShiftLock(this.config.runDir);
    const ledger = new ShiftLedger(this.ledgerDbPath);

    try {
      // On resume, preserve worktrees belonging to interrupted tasks so Omega's
      // SqliteWorkflowRunStore tool journal can skip a completed Fixer step directly into Verifier.
      const preserveWorktrees = new Set<string>();
      if (mode === "resume" && existsSync(this.omegaDbPath)) {
        const latest = ledger.getLatestShift();
        if (latest && latest.status !== "completed") {
          for (const t of ledger.listTasks(latest.id)) {
            if (t.state === "verified") {
              preserveWorktrees.add(t.id);
            }
          }
        }
      }

      const cleaned = await cleanupStaleWorktrees(
        this.config.repoRoot,
        resolve(this.config.runDir, "worktrees"),
        preserveWorktrees,
      );
      if (cleaned > 0) {
        this.logger.log("system", `Cleaned ${cleaned} stale git worktree(s) left from prior run.`);
      }

      const { shift, resumed } = await this.initializeOrResumeShift(mode, ledger);

      let deadlineMs = 0;
      if (this.config.durationHours > 0) {
        const stored = resumed ? readShiftWindow(this.windowPath) : null;
        if (stored && stored.shiftId === shift.id) {
          deadlineMs = stored.deadlineMs;
        } else {
          deadlineMs = Date.now() + this.config.durationHours * 3600 * 1000;
          writeShiftWindow(this.windowPath, { shiftId: shift.id, deadlineMs });
        }
        this.logger.log(
          "system",
          `Shift window: ${this.config.durationHours}h unattended; deadline ${new Date(deadlineMs).toISOString()} (~${Math.max(0, Math.round((deadlineMs - Date.now()) / 60000))}m remaining).`,
        );
      }

      const paceMs = Math.max(0, (this.config.paceMinutes ?? 0) * 60 * 1000);
      if (paceMs > 0 && deadlineMs > 0) {
        await this.executePacedOvernightShift(shift.id, ledger, deadlineMs, paceMs);
      } else {
        await this.executePendingTasks(shift.id, ledger);
        if (deadlineMs > 0) {
          await this.runOvernightWatchLoop(shift.id, ledger, deadlineMs);
        }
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
          .filter(
            (t) =>
              t.state === "completed" ||
              t.state === "pr_opened" ||
              t.state === "failed_rolled_back",
          )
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
    this.logger.log(
      "system",
      `Started new Night Crew shift ${shift.id} targeting ${this.config.targetDir}`,
    );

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

  private async executeSingleTask(
    shiftId: string,
    ledger: ShiftLedger,
    taskRecord: TaskRecord,
  ): Promise<void> {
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

  private async executePendingTasks(shiftId: string, ledger: ShiftLedger): Promise<void> {
    const tasks = ledger.listTasks(shiftId);
    for (const taskRecord of tasks) {
      if (
        taskRecord.state === "completed" ||
        taskRecord.state === "pr_opened" ||
        taskRecord.state === "failed_rolled_back"
      ) {
        this.logger.log(
          "system",
          `Skipping already-finished task ${taskRecord.id} (state=${taskRecord.state})`,
        );
        continue;
      }
      await this.executeSingleTask(shiftId, ledger, taskRecord);
    }
  }

  /**
   * Paced continuous overnight shift: executes 1 pending task per pacing slot across the
   * 6+ hour window, logging live SonarQube Cloud main-branch gate, open issue count,
   * free RAM, and cumulative API spend on every heartbeat.
   */
  private async executePacedOvernightShift(
    shiftId: string,
    ledger: ShiftLedger,
    deadlineMs: number,
    paceMs: number,
  ): Promise<void> {
    let slot = 0;
    const sonarOpts = {
      projectKey: this.config.sonarProjectKey,
      token: this.config.sonarToken,
      baseUrl: this.config.sonarBaseUrl,
    };

    while (Date.now() < deadlineMs) {
      slot += 1;
      const slotStart = Date.now();
      const tasks = ledger.listTasks(shiftId);
      const nextPending = tasks.find((t) => t.state === "pending");
      const costSummary = new CostGuard(this.config.runDir, this.config.maxBudgetUsd ?? 1.4).getSummary();
      const freeMb = Math.round(freemem() / (1024 * 1024));
      const remainingMin = Math.max(0, Math.round((deadlineMs - Date.now()) / 60000));

      const [sonarGate, openIssues] = await Promise.all([
        fetchSonarQualityGate(sonarOpts),
        (this.deps?.fetchSonarIssueCount ?? fetchSonarFileIssueCount)(sonarOpts),
      ]);

      this.logger.log(
        "watch",
        `Paced shift slot #${slot}: free_ram=${freeMb}MB spend=$${costSummary.totalCostUsd.toFixed(4)}/$${costSummary.maxBudgetUsd.toFixed(2)} sonar_main=${sonarGate} open_issues=${openIssues ?? "n/a"} pending=${tasks.filter((t) => t.state === "pending").length} remaining=${remainingMin}m`,
      );

      if (nextPending) {
        await this.executeSingleTask(shiftId, ledger, nextPending);
        await this.writeInterimReport(shiftId, ledger, `slot ${slot}`);
      } else {
        await this.auditTargetHealth(slot);
        await this.writeInterimReport(shiftId, ledger, `audit ${slot}`);
      }

      const elapsed = Date.now() - slotStart;
      const targetSleep = Math.max(0, paceMs - elapsed);
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) break;
      const sleepForMs = Math.min(targetSleep > 0 ? targetSleep : this.config.pollIntervalSec * 1000, remainingMs);
      if (sleepForMs > 0) {
        this.logger.log(
          "watch",
          `Slot #${slot} complete; sleeping ${Math.round(sleepForMs / 1000)}s until next scheduled slot.`,
        );
        await sleepMs(sleepForMs);
      }
    }
    this.logger.log("watch", `Paced shift window reached its deadline after ${slot} slot(s).`);
  }

  /**
   * Write an interim Morning Report (deterministic summary, no extra model call)
   * so a crash at any point still leaves an up-to-date report on disk.
   */
  private async writeInterimReport(shiftId: string, ledger: ShiftLedger, label: string): Promise<void> {
    const shift = ledger.getShift(shiftId)!;
    const tasks = ledger.listTasks(shiftId);
    const sonarGate = await fetchSonarQualityGate({
      projectKey: this.config.sonarProjectKey,
      token: this.config.sonarToken,
      baseUrl: this.config.sonarBaseUrl,
    });
    const completedCount = tasks.filter((t) => t.state === "completed" || t.state === "pr_opened").length;
    const failedCount = tasks.filter((t) => t.state === "failed_rolled_back").length;
    const executiveSummary = await generateExecutiveSummaryWithOmega({
      config: this.config,
      shiftId,
      completedCount,
      failedCount,
      totalCount: tasks.length,
      resumedCount: shift.resumedCount,
      sonarGateStatus: sonarGate,
      useModel: false,
    });
    writeMorningReports(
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
    this.logger.log(
      "reporter",
      `Interim morning report updated (${label}): completed=${completedCount}/${tasks.length}, failed=${failedCount}`,
    );
  }

  /**
   * Real health audit of the target module (ESLint + tsc + Vitest), logged honestly.
   */
  private async auditTargetHealth(cycle: number): Promise<void> {
    const audit = await (this.deps?.verifyFix ?? verifyWorktreeFix)({
      worktreePath: this.config.repoRoot,
      targetRelPath: relative(resolve(this.config.repoRoot), resolve(this.config.targetDir)) || ".",
      fixedFilePath: "src",
      sonar: {
        projectKey: this.config.sonarProjectKey,
        token: this.config.sonarToken,
        baseUrl: this.config.sonarBaseUrl,
      },
    });
    const summary = audit.checks
      .map((c) => `${c.name}=${c.passed ? "PASS" : `FAIL(exit ${c.exitCode})`}`)
      .join(" ");
    this.logger.log("audit", `Health audit #${cycle} on target/: ${summary} sonar=${audit.sonarGateStatus}`);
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
        `Overnight watch cycle #${cycle}: heartbeat; re-scanning findings & SonarQube gate (${sonarGate}); ~${remainingMin}m remaining in shift.`,
      );

      await this.auditTargetHealth(cycle);

      const freshPlanned = await runScoutAndPlanWorkflow({
        config: this.config,
        shiftId: `${shiftId}-watch-${cycle}`,
        omegaDbPath: this.omegaDbPath,
        logger: this.logger,
        deps: this.deps,
      });

      const existing = ledger.listTasks(shiftId);
      const toQueue: PlannedTask[] = [];
      let resolved = 0;
      for (const planned of freshPlanned) {
        const history = existing.filter((t) => t.findingId === planned.findingId);
        if (history.some((t) => t.state === "completed" || t.state === "pr_opened")) {
          resolved += 1;
          continue;
        }
        if (history.some((t) => t.state === "pending" || t.state === "fixing" || t.state === "verified")) {
          continue;
        }
        if (history.length === 0) {
          toQueue.push(planned);
          continue;
        }
        const retryNo = history.length + 1;
        toQueue.push({
          ...planned,
          id: `${planned.id}-r${retryNo}`,
          branchName: `${planned.branchName}-r${retryNo}`,
          rationale: `${planned.rationale}; overnight retry #${retryNo - 1} (cycle ${cycle})`,
        });
      }

      if (toQueue.length > 0) {
        ledger.upsertPlannedTasks(shiftId, toQueue);
      }
      const pending = ledger.listTasks(shiftId).filter((t) => t.state === "pending").length;
      this.logger.log(
        "watch",
        `Cycle #${cycle} plan: ${freshPlanned.length} finding(s) scanned, ${resolved} already fixed & verified, ${toQueue.length} queued (new or retry), ${pending} pending.`,
      );

      if (pending > 0) {
        await this.executePendingTasks(shiftId, ledger);
      }

      await this.writeInterimReport(shiftId, ledger, `cycle ${cycle}`);

      const sleepForMs = Math.min(this.config.pollIntervalSec * 1000, Math.max(0, deadlineMs - Date.now()));
      if (sleepForMs > 0) {
        this.logger.log("watch", `Cycle #${cycle} done; sleeping ${Math.round(sleepForMs / 1000)}s before next heartbeat.`);
        await sleepMs(sleepForMs);
      }
    }
    this.logger.log("watch", `Shift window reached its deadline after ${cycle} overnight watch cycle(s).`);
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
    const ledger = new ShiftLedger(this.ledgerDbPath);
    try {
      const shift = ledger.getLatestShift();
      if (!shift) {
        throw new Error(`No shift found in ledger at ${this.ledgerDbPath}`);
      }
      const tasks = ledger.listTasks(shift.id);
      const sonarGate = await fetchSonarQualityGate({
        projectKey: this.config.sonarProjectKey,
        token: this.config.sonarToken,
        baseUrl: this.config.sonarBaseUrl,
      });
      const completedCount = tasks.filter(
        (t) => t.state === "completed" || t.state === "pr_opened",
      ).length;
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
      writeMorningReports(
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
      return { markdownPath: this.markdownReportPath, htmlPath: this.htmlReportPath };
    } finally {
      ledger.close();
    }
  }
}
