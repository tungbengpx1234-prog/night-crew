import {
  AgentWorkflowRunner,
  SqliteWorkflowRunStore,
  agent,
  chatCompletionsModel,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowRunStoreToolJournal,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStreamEvent,
} from "@future-agi/omega-core";
import { runAgent } from "@future-agi/omega-sdk";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { CostGuard, parseTirionUsageFromJsonl } from "./cost.js";
import { describeVerificationFailure, loadFailureNotes, recordFailureNote } from "./feedback.js";
import type { ShiftLogger } from "./logger.js";
import {
  closeFailedPr,
  mergeVerifiedPr,
  publishVerifiedFix,
  waitForPrCiAndSonar,
} from "./pr.js";
import { scanTargetLocally, scoreFinding } from "./scanner.js";
import { fetchSonarFileIssueCount, fetchSonarFindings } from "./sonar.js";
import { runTirionFix } from "./tirion.js";
import type {
  Finding,
  NightCrewConfig,
  PlannedTask,
  PrOutcome,
  TirionRunResult,
  VerificationResult,
} from "./types.js";
import { verifyWorktreeFix } from "./verifier.js";
import {
  commitWorktreeFix,
  createFixWorktree,
  deterministicBranchName,
  inspectWorktreeDiff,
  removeFixWorktree,
} from "./worktree.js";

export interface CrewDeps {
  scanLocal?: typeof scanTargetLocally;
  fetchSonar?: typeof fetchSonarFindings;
  fetchSonarIssueCount?: typeof fetchSonarFileIssueCount;
  runTirion?: typeof runTirionFix;
  verifyFix?: typeof verifyWorktreeFix;
  publishFix?: typeof publishVerifiedFix;
  waitForPr?: typeof waitForPrCiAndSonar;
  mergePr?: typeof mergeVerifiedPr;
  closePr?: typeof closeFailedPr;
}

export interface TaskWorkflowOutcome {
  status: "completed" | "failed_rolled_back";
  diffSummary: string | null;
  commitSha: string | null;
  prUrl: string | null;
  errorMessage: string | null;
  sonarGateStatus: "OK" | "ERROR" | "OFFLINE_SKIPPED";
}

interface RepairContext {
  config: NightCrewConfig;
  task: PlannedTask;
  attempt: number;
  logger: ShiftLogger;
  costGuard: CostGuard;
  runTirion: typeof runTirionFix;
  verifyFix: typeof verifyWorktreeFix;
  worktreePath: string;
  targetRelPath: string;
}

function recordTirionCost(
  costGuard: CostGuard,
  taskId: string,
  phase: "fix" | "repair",
  transcriptPath: string,
  logger: ShiftLogger,
): void {
  const usage = parseTirionUsageFromJsonl(transcriptPath);
  if (usage.inputTokens === 0 && usage.outputTokens === 0 && usage.costUsd === 0) {
    return;
  }
  const summary = costGuard.recordUsage({
    taskId,
    phase,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd,
  });
  logger.log(
    "cost",
    `Tirion ${phase} for ${taskId}: in=${usage.inputTokens} cached=${usage.cachedInputTokens} out=${usage.outputTokens} call=$${usage.costUsd.toFixed(4)} total=$${summary.totalCostUsd.toFixed(4)}/$${summary.maxBudgetUsd.toFixed(2)}`,
  );
}

/**
 * Verifier -> Tirion repair loop: hand the exact failing check output back to Tirion
 * inside the same worktree and re-verify, strictly respecting the hard USD cost guard.
 */
async function repairUntilVerified(
  ctx: RepairContext,
  initial: VerificationResult,
): Promise<{ verification: VerificationResult; repairRounds: number }> {
  let verification = initial;
  let repairRounds = 0;
  const maxRepairs = Math.max(0, ctx.config.maxRepairRounds ?? 2);
  while (!verification.passed && repairRounds < maxRepairs) {
    if (!ctx.costGuard.canSpend()) {
      ctx.logger.log(
        "cost",
        `Budget guard halted repair round for ${ctx.task.id}: total=$${ctx.costGuard.getSummary().totalCostUsd.toFixed(4)} >= $${ctx.costGuard.getSummary().maxBudgetUsd.toFixed(2)}`,
      );
      break;
    }
    repairRounds += 1;
    ctx.logger.log(
      "verifier",
      `Repair round ${repairRounds}/${maxRepairs} for ${ctx.task.id}: sending failed check output back to Tirion.`,
    );
    const transcriptPath = resolve(
      ctx.config.runDir,
      "tirion",
      `${ctx.task.id}-attempt${ctx.attempt}-repair${repairRounds}.jsonl`,
    );
    const repairResult = await ctx.runTirion({
      tirionBin: ctx.config.tirionBin,
      worktreePath: ctx.worktreePath,
      targetRelPath: ctx.targetRelPath,
      finding: ctx.task.finding,
      transcriptPath,
      instructionsFile: ctx.config.tirionInstructionsFile,
      timeoutSec: ctx.config.tirionTimeoutSec,
      repairFeedback: describeVerificationFailure(verification),
      priorFailureNotes: loadFailureNotes(ctx.config.runDir, ctx.task.finding.id),
    });
    recordTirionCost(ctx.costGuard, ctx.task.id, "repair", transcriptPath, ctx.logger);
    ctx.logger.log(
      "fixer",
      `Tirion repair ${repairRounds} for ${ctx.task.id}: exit=${repairResult.exitCode} session=${repairResult.sessionId ?? "n/a"} duration=${Math.round(repairResult.durationMs / 1000)}s`,
    );
    if (repairResult.timedOut || repairResult.exitCode !== 0) {
      break;
    }
    verification = await ctx.verifyFix({
      worktreePath: ctx.worktreePath,
      targetRelPath: ctx.targetRelPath,
      fixedFilePath: ctx.task.filePath,
      sonar: {
        projectKey: ctx.config.sonarProjectKey,
        token: ctx.config.sonarToken,
        baseUrl: ctx.config.sonarBaseUrl,
      },
    });
    ctx.logger.log(
      "verifier",
      `Checks for ${ctx.task.id} after repair ${repairRounds}: ${verification.checks
        .map((c) => `${c.name}=${c.passed ? "PASS" : "FAIL"}`)
        .join(" ")} sonar=${verification.sonarGateStatus}`,
    );
  }
  return { verification, repairRounds };
}

/** Keep SonarQube findings inside the target dir and make their paths relative to it. */
export function scopeSonarFindingsToTarget(findings: Finding[], targetPrefix: string): Finding[] {
  if (!targetPrefix || targetPrefix === ".") return findings;
  const prefix = `${targetPrefix.replaceAll("\\", "/")}/`;
  return findings
    .filter((f) => f.filePath.replaceAll("\\", "/").startsWith(prefix))
    .map((f) => {
      const rel = f.filePath.replaceAll("\\", "/").slice(prefix.length);
      return {
        ...f,
        filePath: rel,
        summary: f.summary.replace(f.filePath, rel),
      };
    });
}

export function mergeFindingsByFile(findings: Finding[]): Finding[] {
  const byFile = new Map<string, { finding: Finding; sources: Set<string>; seen: Set<string> }>();
  for (const f of findings) {
    const existing = byFile.get(f.filePath);
    if (!existing) {
      const seen = new Set(f.details.map((d) => `${d.ruleId}:${d.line}`));
      byFile.set(f.filePath, {
        finding: { ...f, details: [...f.details] },
        sources: new Set([f.source]),
        seen,
      });
    } else {
      existing.sources.add(f.source);
      for (const d of f.details) {
        const key = `${d.ruleId}:${d.line}`;
        if (!existing.seen.has(key)) {
          existing.seen.add(key);
          existing.finding.details.push(d);
        }
      }
      if (f.source === "sonarqube") {
        existing.finding.source = "sonarqube";
      }
      const srcLabel = Array.from(existing.sources).sort((a, b) => b.localeCompare(a)).join(" + ");
      existing.finding.summary = `${existing.finding.details.length} issue(s) in ${f.filePath} (${srcLabel})`;
    }
  }
  return Array.from(byFile.values()).map((v) => v.finding);
}

/**
 * Create the local Ollama provider for Omega agents (fallback when no OpenAI key is configured).
 */
export function createLocalOllamaProvider(config: NightCrewConfig) {
  return chatCompletionsModel({
    id: "ollama-local",
    baseUrl: config.ollamaBaseUrl,
    model: config.ollamaModel,
  });
}

/**
 * Run Scout + Planner via a checkpointed Omega workflow backed by SqliteWorkflowRunStore.
 */
export async function runScoutAndPlanWorkflow(options: {
  config: NightCrewConfig;
  shiftId: string;
  omegaDbPath: string;
  logger: ShiftLogger;
  deps?: CrewDeps;
}): Promise<PlannedTask[]> {
  const { config, shiftId, omegaDbPath, logger, deps } = options;
  const scanLocal = deps?.scanLocal ?? scanTargetLocally;
  const fetchSonar = deps?.fetchSonar ?? fetchSonarFindings;

  const scoutTool = tool({
    name: "scout_findings",
    description: "Collect SonarQube Cloud issues and local static-analysis findings.",
    inputSchema: { targetDir: "string" },
    execute: async ({ targetDir }: { targetDir: string }) => {
      logger.log("scout", `Scanning ${targetDir} (SonarQube Cloud + local ESLint)...`);
      const [sonarFindings, localFindings] = await Promise.all([
        fetchSonar({
          projectKey: config.sonarProjectKey,
          token: config.sonarToken,
          baseUrl: config.sonarBaseUrl,
          granularity: config.perIssue ? "issue" : "file",
        }),
        config.perIssue ? Promise.resolve([]) : scanLocal(targetDir),
      ]);
      const targetPrefix = relative(resolve(config.repoRoot), resolve(config.targetDir));
      const scopedSonar = scopeSonarFindingsToTarget(sonarFindings, targetPrefix);
      if (sonarFindings.length !== scopedSonar.length) {
        logger.log(
          "scout",
          `Ignored ${sonarFindings.length - scopedSonar.length} SonarQube finding(s) outside target ${targetPrefix || "."}/.`,
        );
      }
      const finalFindings = config.perIssue
        ? scopedSonar
        : mergeFindingsByFile([...scopedSonar, ...localFindings]);
      logger.log(
        "scout",
        `Found ${finalFindings.length} finding(s): ${scopedSonar.length} from SonarQube (in target), ${localFindings.length} from local scanner.`,
      );
      return { findingsJson: JSON.stringify(finalFindings) };
    },
  });

  const plannerTool = tool({
    name: "plan_shift_tasks",
    description: "Score and prioritize findings by severity, issue density, and source.",
    inputSchema: { findingsJson: "string", maxTasks: "number" },
    execute: async ({ findingsJson, maxTasks }: { findingsJson: string; maxTasks: number }) => {
      const findings = JSON.parse(findingsJson) as Finding[];
      const planned: PlannedTask[] = findings
        .map((finding) => {
          const { score, rationale } = scoreFinding(finding);
          return {
            id: `task-${finding.id}`,
            findingId: finding.id,
            filePath: finding.filePath,
            branchName: deterministicBranchName(finding.id),
            priorityScore: score,
            rationale,
            finding,
          };
        })
        .sort((a, b) => b.priorityScore - a.priorityScore || a.id.localeCompare(b.id))
        .slice(0, maxTasks);

      logger.log(
        "planner",
        `Prioritized ${planned.length} task(s): ${planned.map((t) => `${t.id}(${t.priorityScore})`).join(", ") || "none"}`,
      );
      return { plannedJson: JSON.stringify(planned) };
    },
  });

  const workflow = defineWorkflow({
    name: "night-crew-scout-and-plan",
    steps: [
      inputStep(),
      toolStep("scout", scoutTool, {
        arguments: { targetDir: "{{input.targetDir}}" },
      }),
      toolStep("planner", plannerTool, {
        arguments: {
          findingsJson: "{{nodes.scout.content.findingsJson}}",
          maxTasks: config.maxTasksPerShift,
        },
      }),
      outputStep("plan_output", { inputFrom: "nodes.planner.content" }),
    ],
  });

  const store = await SqliteWorkflowRunStore.open(omegaDbPath);
  try {
    const runId = `${shiftId}-scout-plan`;
    const app = createOmega({
      providers: [createLocalOllamaProvider(config)],
      tools: [scoutTool, plannerTool],
    });
    const runner = new AgentWorkflowRunner({
      runtime: app.runtime,
      journal: workflowRunStoreToolJournal(store, runId),
    });
    const out = await runner.run(workflow.workflow, {
      input: { targetDir: config.targetDir },
    });
    if (out.status !== "succeeded") {
      throw new Error(`Scout/Planner workflow failed with status: ${out.status}`);
    }
    const content = out.output as { plannedJson?: string } | undefined;
    return content?.plannedJson ? (JSON.parse(content.plannedJson) as PlannedTask[]) : [];
  } finally {
    store.close();
  }
}

/**
 * Run Fixer + Verifier for a single PlannedTask via a checkpointed Omega workflow.
 * Uses a deterministic Omega runId (${shiftId}-${task.id}) with SqliteWorkflowRunStore +
 * workflowRunStoreToolJournal so a crash AFTER Fixer succeeds resumes straight into Verifier
 * without re-invoking Tirion or spending duplicate tokens.
 */
export async function runFixAndVerifyWorkflow(options: {
  config: NightCrewConfig;
  shiftId: string;
  task: PlannedTask;
  attempt: number;
  omegaDbPath: string;
  logger: ShiftLogger;
  deps?: CrewDeps;
}): Promise<TaskWorkflowOutcome> {
  const { config, shiftId, task, attempt, omegaDbPath, logger, deps } = options;
  const runTirion = deps?.runTirion ?? runTirionFix;
  const verifyFix = deps?.verifyFix ?? verifyWorktreeFix;
  const publishFix = deps?.publishFix ?? publishVerifiedFix;
  const fetchIssueCount = deps?.fetchSonarIssueCount ?? fetchSonarFileIssueCount;
  const waitPr = deps?.waitForPr ?? waitForPrCiAndSonar;
  const mergePr = deps?.mergePr ?? mergeVerifiedPr;
  const closePr = deps?.closePr ?? closeFailedPr;

  const costGuard = new CostGuard(config.runDir, config.maxBudgetUsd ?? 1.4);
  const worktreesDir = resolve(config.runDir, "worktrees");
  const targetRelPath = relative(resolve(config.repoRoot), resolve(config.targetDir)) || ".";
  let worktreeToCleanup: string | null = null;

  const fixerTool = tool({
    name: "fixer_apply_tirion_patch",
    description: "Create an isolated git worktree and delegate the fix to headless Tirion.",
    inputSchema: { taskId: "string" },
    execute: async () => {
      if (!costGuard.canSpend()) {
        const s = costGuard.getSummary();
        const msg = `Budget guard halted Tirion call ($${s.totalCostUsd.toFixed(4)} >= $${s.maxBudgetUsd.toFixed(2)})`;
        logger.log("cost", msg);
        return {
          worktreePath: "",
          exitCode: 1,
          timedOut: false,
          hasChanges: false,
          statSummary: "",
          stderrExcerpt: msg,
        };
      }

      logger.log(
        "fixer",
        `Starting ${task.id} (attempt ${attempt}) on branch ${task.branchName} for ${task.filePath}`,
      );
      const wt = await createFixWorktree(config.repoRoot, worktreesDir, task.id, task.branchName);
      worktreeToCleanup = wt.worktreePath;

      const transcriptPath = resolve(config.runDir, "tirion", `${task.id}-attempt${attempt}.jsonl`);
      const priorFailureNotes = loadFailureNotes(config.runDir, task.finding.id);
      if (priorFailureNotes) {
        logger.log(
          "fixer",
          `Handing ${task.id} the verifier feedback from earlier rejected attempt(s) on ${task.filePath}.`,
        );
      }
      const tirionResult: TirionRunResult = await runTirion({
        tirionBin: config.tirionBin,
        worktreePath: wt.worktreePath,
        targetRelPath,
        finding: task.finding,
        transcriptPath,
        instructionsFile: config.tirionInstructionsFile,
        timeoutSec: config.tirionTimeoutSec,
        priorFailureNotes,
      });
      recordTirionCost(costGuard, task.id, "fix", transcriptPath, logger);

      const diff = await inspectWorktreeDiff(wt.worktreePath);
      logger.log(
        "fixer",
        `Tirion finished ${task.id}: exit=${tirionResult.exitCode} session=${tirionResult.sessionId ?? "n/a"} duration=${Math.round(tirionResult.durationMs / 1000)}s changedFiles=${diff.changedFiles.length}`,
      );

      return {
        worktreePath: wt.worktreePath,
        exitCode: tirionResult.exitCode,
        timedOut: tirionResult.timedOut,
        hasChanges: diff.hasChanges,
        statSummary: diff.statSummary,
        stderrExcerpt: tirionResult.stderrExcerpt,
      };
    },
  });

  const verifierTool = tool({
    name: "verifier_check_and_publish",
    description: "Run tests, typecheck, lint, and live SonarQube PR gate; publish/merge only if 100% passing.",
    inputSchema: {
      worktreePath: "string",
      exitCode: "number",
      timedOut: "boolean",
      hasChanges: "boolean",
      statSummary: "string",
      stderrExcerpt: "string",
    },
    execute: async (input: {
      worktreePath: string;
      exitCode: number;
      timedOut: boolean;
      hasChanges: boolean;
      statSummary: string;
      stderrExcerpt: string;
    }) => {
      if (input.worktreePath) {
        worktreeToCleanup = input.worktreePath;
      }
      if (input.timedOut || input.exitCode !== 0 || !input.hasChanges || !input.worktreePath || !existsSync(input.worktreePath)) {
        const reason = input.timedOut
          ? `Tirion timed out after ${config.tirionTimeoutSec}s`
          : input.exitCode !== 0
            ? `Tirion exited with code ${input.exitCode}: ${input.stderrExcerpt || "no stderr"}`
            : !input.worktreePath || !existsSync(input.worktreePath)
              ? "Worktree missing on verifier resume"
              : "Tirion produced an empty diff; no changes to verify";
        logger.log("verifier", `Rolling back ${task.id}: ${reason}`);
        return {
          outcomeJson: JSON.stringify({
            status: "failed_rolled_back",
            diffSummary: null,
            commitSha: null,
            prUrl: null,
            errorMessage: reason,
            sonarGateStatus: "OFFLINE_SKIPPED",
          } satisfies TaskWorkflowOutcome),
        };
      }

      const sonarOpts = {
        projectKey: config.sonarProjectKey,
        token: config.sonarToken,
        baseUrl: config.sonarBaseUrl,
      };

      logger.log("verifier", `Running test + typecheck + lint + Sonar gate in worktree for ${task.id}...`);
      let verification: VerificationResult = await verifyFix({
        worktreePath: input.worktreePath,
        targetRelPath,
        fixedFilePath: task.filePath,
        sonar: sonarOpts,
      });

      const summaryStr = verification.checks
        .map((c) => `${c.name}=${c.passed ? "PASS" : "FAIL"}`)
        .join(" ");
      logger.log(
        "verifier",
        `Checks for ${task.id}: ${summaryStr} sonar=${verification.sonarGateStatus}`,
      );

      const repaired = await repairUntilVerified(
        {
          config,
          task,
          attempt,
          logger,
          costGuard,
          runTirion,
          verifyFix,
          worktreePath: input.worktreePath,
          targetRelPath,
        },
        verification,
      );
      verification = repaired.verification;
      const repairRounds = repaired.repairRounds;

      if (!verification.passed) {
        const failedNames = verification.checks
          .filter((c) => !c.passed)
          .map((c) => `${c.name} (exit ${c.exitCode})`);
        const reason = `Verification failed: ${failedNames.join(", ") || "Sonar gate ERROR"}${repairRounds > 0 ? ` (after ${repairRounds} Tirion repair round(s))` : ""}`;
        recordFailureNote(config.runDir, task.finding.id, `${reason}\n${describeVerificationFailure(verification)}`);
        logger.log("verifier", `Rolling back ${task.id}: ${reason}`);
        return {
          outcomeJson: JSON.stringify({
            status: "failed_rolled_back",
            diffSummary: input.statSummary,
            commitSha: null,
            prUrl: null,
            errorMessage: reason,
            sonarGateStatus: verification.sonarGateStatus,
          } satisfies TaskWorkflowOutcome),
        };
      }

      if (repairRounds > 0) {
        logger.log("verifier", `${task.id} passed verification after ${repairRounds} Tirion repair round(s).`);
      }

      const repoRelFile = targetRelPath === "." ? task.filePath : `${targetRelPath}/${task.filePath}`;
      const issuesBefore =
        config.openGithubPr && config.sonarProjectKey
          ? await fetchIssueCount(sonarOpts, repoRelFile)
          : null;

      const patchOutPath = resolve(config.runDir, "patches", `${task.id}.patch`);
      const firstRule = task.finding.details[0]?.ruleId ?? "issue";
      const commitMsg = `fix(night-crew): resolve ${firstRule} in ${task.filePath}`;
      let { commitSha, patchPath } = await commitWorktreeFix(
        input.worktreePath,
        commitMsg,
        patchOutPath,
      );

      let prOutcome: PrOutcome = await publishFix({
        repoRoot: config.repoRoot,
        task,
        commitSha,
        patchPath,
        verification,
        openGithubPr: config.openGithubPr,
      });

      let finalSonarGate: "OK" | "ERROR" | "OFFLINE_SKIPPED" = verification.sonarGateStatus;

      // Live GitHub Actions + SonarQube Cloud PR Quality Gate verification
      if (config.openGithubPr && config.sonarPrGate !== false && prOutcome.prNumber) {
        const prNum = prOutcome.prNumber;
        logger.log(
          "verifier",
          `Opened PR #${prNum} (${prOutcome.prUrl}); waiting for GitHub Actions + live SonarQube Cloud PR Quality Gate (file_issues_before=${issuesBefore ?? "n/a"})...`,
        );

        let prResult = await waitPr({
          repoRoot: config.repoRoot,
          prNumber: prNum,
          commitSha,
          sonar: sonarOpts,
        });

        logger.log(
          "verifier",
          `Live PR #${prNum} verdict: ci=${prResult.ciConclusion} sonar_pr_gate=${prResult.sonarVerdict.status} pr_new_issues=${prResult.sonarVerdict.newIssues} file_issues_before=${issuesBefore ?? "n/a"}`,
        );

        // If PR CI or SonarQube Cloud PR gate failed, give Tirion 1 targeted repair round if budget allows
        if (
          (prResult.ciConclusion !== "success" ||
            prResult.sonarVerdict.status !== "OK" ||
            prResult.sonarVerdict.newIssues > 0) &&
          costGuard.canSpend()
        ) {
          const prErrorDetail = [
            `CI conclusion: ${prResult.ciConclusion}`,
            `SonarQube PR Quality Gate: ${prResult.sonarVerdict.status}`,
            `SonarQube PR new issues (${prResult.sonarVerdict.newIssues}): ${prResult.sonarVerdict.issueSummaries.join("; ") || "none listed"}`,
          ].join("\n");
          logger.log("verifier", `PR #${prNum} failed live CI/Sonar gate; requesting 1 Tirion repair round.`);
          const repairTranscript = resolve(
            config.runDir,
            "tirion",
            `${task.id}-attempt${attempt}-pr-repair1.jsonl`,
          );
          const prRepair = await runTirion({
            tirionBin: config.tirionBin,
            worktreePath: input.worktreePath,
            targetRelPath,
            finding: task.finding,
            transcriptPath: repairTranscript,
            instructionsFile: config.tirionInstructionsFile,
            timeoutSec: config.tirionTimeoutSec,
            repairFeedback: prErrorDetail,
          });
          recordTirionCost(costGuard, task.id, "repair", repairTranscript, logger);

          if (!prRepair.timedOut && prRepair.exitCode === 0) {
            const recheck = await verifyFix({
              worktreePath: input.worktreePath,
              targetRelPath,
              fixedFilePath: task.filePath,
              sonar: sonarOpts,
            });
            if (recheck.passed) {
              const updated = await commitWorktreeFix(
                input.worktreePath,
                `fix(night-crew): address PR #${prNum} SonarQube feedback in ${task.filePath}`,
                patchOutPath,
              );
              commitSha = updated.commitSha;
              patchPath = updated.patchPath;
              prOutcome = await publishFix({
                repoRoot: config.repoRoot,
                task,
                commitSha,
                patchPath,
                verification: recheck,
                openGithubPr: true,
              });
              prResult = await waitPr({
                repoRoot: config.repoRoot,
                prNumber: prNum,
                commitSha,
                sonar: sonarOpts,
              });
              logger.log(
                "verifier",
                `Live PR #${prNum} verdict after repair: ci=${prResult.ciConclusion} sonar_pr_gate=${prResult.sonarVerdict.status} pr_new_issues=${prResult.sonarVerdict.newIssues}`,
              );
            }
          }
        }

        if (
          prResult.ciConclusion !== "success" ||
          prResult.sonarVerdict.status !== "OK" ||
          prResult.sonarVerdict.newIssues > 0
        ) {
          finalSonarGate = prResult.sonarVerdict.status === "ERROR" ? "ERROR" : finalSonarGate;
          const failReason = `Live PR #${prNum} rejected: ci=${prResult.ciConclusion}, sonar_pr_gate=${prResult.sonarVerdict.status}, pr_new_issues=${prResult.sonarVerdict.newIssues}`;
          recordFailureNote(config.runDir, task.finding.id, failReason);
          await closePr(config.repoRoot, prNum, failReason);
          logger.log("verifier", `Closed PR #${prNum} and rolled back ${task.id}: ${failReason}`);
          return {
            outcomeJson: JSON.stringify({
              status: "failed_rolled_back",
              diffSummary: input.statSummary,
              commitSha: null,
              prUrl: prOutcome.prUrl,
              errorMessage: failReason,
              sonarGateStatus: finalSonarGate,
            } satisfies TaskWorkflowOutcome),
          };
        }

        finalSonarGate = "OK";
        if (config.mergeVerifiedPr) {
          await mergePr(config.repoRoot, prNum);
          logger.log(
            "verifier",
            `Merged verified PR #${prNum} (${prOutcome.prUrl}) into main after CI=success & SonarQube PR Quality Gate=OK (pr_new_issues=0, file_issues_before=${issuesBefore ?? "n/a"}).`,
          );
        }
      }

      logger.log(
        "verifier",
        `Verified & recorded ${task.id}: commit=${commitSha.slice(0, 7)} mode=${prOutcome.mode} pr=${prOutcome.prUrl ?? "local-branch"} sonar=${finalSonarGate}`,
      );

      return {
        outcomeJson: JSON.stringify({
          status: "completed",
          diffSummary: input.statSummary,
          commitSha,
          prUrl: prOutcome.prUrl,
          errorMessage: null,
          sonarGateStatus: finalSonarGate,
        } satisfies TaskWorkflowOutcome),
      };
    },
  });

  const workflow = defineWorkflow({
    name: `night-crew-fix-${task.id}`,
    steps: [
      inputStep(),
      toolStep("fixer", fixerTool, {
        arguments: { taskId: "{{input.taskId}}" },
      }),
      toolStep("verifier", verifierTool, {
        arguments: {
          worktreePath: "{{nodes.fixer.content.worktreePath}}",
          exitCode: "{{nodes.fixer.content.exitCode}}",
          timedOut: "{{nodes.fixer.content.timedOut}}",
          hasChanges: "{{nodes.fixer.content.hasChanges}}",
          statSummary: "{{nodes.fixer.content.statSummary}}",
          stderrExcerpt: "{{nodes.fixer.content.stderrExcerpt}}",
        },
      }),
      outputStep("task_output", { inputFrom: "nodes.verifier.content" }),
    ],
  });

  const store = await SqliteWorkflowRunStore.open(omegaDbPath);
  const checkpointsDir = resolve(config.runDir, "checkpoints");
  const baseRunId = `${shiftId}-${task.id}`;
  const checkpointFile = resolve(checkpointsDir, `${baseRunId}.json`);

  const saveCheckpoint = (event: AgentWorkflowStreamEvent): void => {
    if (event.kind !== "workflow.checkpointed") return;
    mkdirSync(checkpointsDir, { recursive: true });
    const tmp = `${checkpointFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(event.checkpoint), "utf8");
    renameSync(tmp, checkpointFile);
  };

  try {
    let savedCheckpoint: AgentWorkflowCheckpoint | null = null;
    if (existsSync(checkpointFile)) {
      try {
        const raw = readFileSync(checkpointFile, "utf8");
        const parsed = JSON.parse(raw) as AgentWorkflowCheckpoint;
        // Only resume mid-workflow when Fixer already completed and its worktree is on disk;
        // if killed before Fixer completed, restart Fixer cleanly on a fresh attempt journal.
        const fixerCompleted = raw.includes('"fixer"') && raw.includes('"worktreePath"');
        const expectedWt = resolve(worktreesDir, task.id);
        if (fixerCompleted && existsSync(expectedWt)) {
          savedCheckpoint = parsed;
        } else {
          rmSync(checkpointFile, { force: true });
        }
      } catch {
        rmSync(checkpointFile, { force: true });
      }
    }

    const journalRunId = savedCheckpoint ? baseRunId : `${baseRunId}-a${attempt}`;
    const app = createOmega({
      providers: [createLocalOllamaProvider(config)],
      tools: [fixerTool, verifierTool],
    });
    const runner = new AgentWorkflowRunner({
      runtime: app.runtime,
      journal: workflowRunStoreToolJournal(store, journalRunId),
      onEvent: saveCheckpoint,
    });

    const input = { input: { taskId: task.id } };
    let out;
    if (savedCheckpoint) {
      logger.log(
        "system",
        `Resuming Omega workflow ${baseRunId} from superstep checkpoint (Fixer already completed; skipping straight to Verifier with zero duplicate Tirion calls).`,
      );
      out = await runner.resume(workflow.workflow, input, { checkpoint: savedCheckpoint });
    } else {
      out = await runner.run(workflow.workflow, input);
    }

    await store.save({ workflow: workflow.workflow, input, run: out }).catch(() => undefined);

    if (out.status !== "succeeded") {
      return {
        status: "failed_rolled_back",
        diffSummary: null,
        commitSha: null,
        prUrl: null,
        errorMessage: `Omega task workflow exited with status ${out.status}`,
        sonarGateStatus: "OFFLINE_SKIPPED",
      };
    }

    rmSync(checkpointFile, { force: true });
    const content = out.output as { outcomeJson?: string } | undefined;
    if (!content?.outcomeJson) {
      throw new Error("Missing outcomeJson from verifier step");
    }
    return JSON.parse(content.outcomeJson) as TaskWorkflowOutcome;
  } finally {
    store.close();
    if (worktreeToCleanup) {
      await removeFixWorktree(config.repoRoot, worktreeToCleanup);
    }
  }
}

/**
 * Reporter Agent: uses Omega to draft a concise, honest executive summary of the shift,
 * with a deterministic fallback if the local model is unreachable.
 */
export async function generateExecutiveSummaryWithOmega(options: {
  config: NightCrewConfig;
  shiftId: string;
  completedCount: number;
  failedCount: number;
  totalCount: number;
  resumedCount: number;
  sonarGateStatus: string;
  useModel?: boolean;
}): Promise<string> {
  const costSummary = new CostGuard(options.config.runDir, options.config.maxBudgetUsd ?? 1.4).getSummary();
  const costNote =
    costSummary.totalCostUsd > 0
      ? ` Total API spend: $${costSummary.totalCostUsd.toFixed(4)} / $${costSummary.maxBudgetUsd.toFixed(2)}.`
      : "";
  const fallback = `Night Crew completed ${options.completedCount}/${options.totalCount} planned maintenance task(s) in shift ${options.shiftId} (${options.failedCount} failed and safely rolled back; ${options.resumedCount} crash resume(s); SonarQube Quality Gate: ${options.sonarGateStatus}).${costNote}`;

  if (options.useModel === false) {
    return fallback;
  }

  try {
    const reporterAgent = agent({
      name: "NightCrewReporter",
      instructions:
        "Write a concise, honest 2-sentence morning briefing for a software engineer summarizing the overnight maintenance shift facts provided. Do not invent any numbers or claims.",
      model: "ollama-local",
      tools: [],
    });
    const prompt = `Facts: shift=${options.shiftId}, completed=${options.completedCount}, failed_rolled_back=${options.failedCount}, total=${options.totalCount}, crash_resumes=${options.resumedCount}, sonar_gate=${options.sonarGateStatus}, api_spend_usd=${costSummary.totalCostUsd.toFixed(4)}.`;
    const result = await Promise.race([
      runAgent(reporterAgent, prompt, { providers: [createLocalOllamaProvider(options.config)] }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Reporter timeout")), 10000)),
    ]);
    const rawText = typeof result.content === "string" ? result.content : "";
    const text = rawText.replaceAll(/<think>[\s\S]*?<\/think>/g, "").trim();
    return text.length > 20 ? text : fallback;
  } catch {
    return fallback;
  }
}
