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
} from "@future-agi/omega-core";
import { runAgent } from "@future-agi/omega-sdk";
import { relative, resolve } from "node:path";
import type { ShiftLogger } from "./logger.js";
import { describeVerificationFailure, loadFailureNotes, recordFailureNote } from "./feedback.js";
import { publishVerifiedFix } from "./pr.js";
import { scanTargetLocally, scoreFinding } from "./scanner.js";
import { fetchSonarFindings } from "./sonar.js";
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

interface RepairContext {
  config: NightCrewConfig;
  task: PlannedTask;
  attempt: number;
  logger: ShiftLogger;
  runTirion: typeof runTirionFix;
  verifyFix: typeof verifyWorktreeFix;
  worktreePath: string;
  targetRelPath: string;
}

/**
 * Verifier -> Tirion repair loop: instead of discarding a near-miss edit, hand the exact
 * failing check output back to Tirion inside the same worktree and re-verify.
 */
async function repairUntilVerified(
  ctx: RepairContext,
  initial: VerificationResult,
): Promise<{ verification: VerificationResult; repairRounds: number }> {
  let verification = initial;
  let repairRounds = 0;
  const maxRepairs = Math.max(0, ctx.config.maxRepairRounds ?? 2);
  while (!verification.passed && repairRounds < maxRepairs) {
    repairRounds += 1;
    ctx.logger.log(
      "verifier",
      `Repair round ${repairRounds}/${maxRepairs} for ${ctx.task.id}: sending failed check output back to Tirion.`,
    );
    const repairResult = await ctx.runTirion({
      tirionBin: ctx.config.tirionBin,
      worktreePath: ctx.worktreePath,
      targetRelPath: ctx.targetRelPath,
      finding: ctx.task.finding,
      transcriptPath: resolve(
        ctx.config.runDir,
        "tirion",
        `${ctx.task.id}-attempt${ctx.attempt}-repair${repairRounds}.jsonl`,
      ),
      instructionsFile: ctx.config.tirionInstructionsFile,
      timeoutSec: ctx.config.tirionTimeoutSec,
      repairFeedback: describeVerificationFailure(verification),
      priorFailureNotes: loadFailureNotes(ctx.config.runDir, ctx.task.finding.id),
    });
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
    .map((f) => ({ ...f, filePath: f.filePath.replaceAll("\\", "/").slice(prefix.length) }));
}

/** Merge findings that point at the same file (e.g. SonarQube + ESLint) into one task. */
export function mergeFindingsByFile(findings: Finding[]): Finding[] {
  const byFile = new Map<string, Finding>();
  for (const f of findings) {
    const existing = byFile.get(f.filePath);
    if (!existing) {
      byFile.set(f.filePath, { ...f, details: [...f.details] });
      continue;
    }
    const seen = new Set(existing.details.map((d) => `${d.line}|${d.ruleId}|${d.message}`));
    for (const d of f.details) {
      const key = `${d.line}|${d.ruleId}|${d.message}`;
      if (!seen.has(key)) {
        existing.details.push(d);
        seen.add(key);
      }
    }
    if (existing.source !== f.source) {
      existing.summary = `${existing.details.length} issue(s) in ${f.filePath} (${existing.source} + ${f.source})`;
    }
  }
  return [...byFile.values()];
}

export interface CrewDeps {
  scanLocal?: typeof scanTargetLocally;
  fetchSonar?: typeof fetchSonarFindings;
  runTirion?: typeof runTirionFix;
  verifyFix?: typeof verifyWorktreeFix;
  publishFix?: typeof publishVerifiedFix;
}

export interface TaskWorkflowOutcome {
  status: "completed" | "failed_rolled_back";
  diffSummary: string | null;
  commitSha: string | null;
  prUrl: string | null;
  errorMessage: string | null;
  sonarGateStatus: "OK" | "ERROR" | "OFFLINE_SKIPPED";
}

/**
 * Create the local Ollama provider for Omega agents ($0, zero paid API keys).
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
        }),
        scanLocal(targetDir),
      ]);
      // SonarQube reports paths relative to the repository root; keep only issues that live
      // inside the target directory and rewrite them relative to it, so the Fixer edits the right file.
      const targetPrefix = relative(resolve(config.repoRoot), resolve(config.targetDir));
      const scopedSonar = scopeSonarFindingsToTarget(sonarFindings, targetPrefix);
      if (sonarFindings.length !== scopedSonar.length) {
        logger.log(
          "scout",
          `Ignored ${sonarFindings.length - scopedSonar.length} SonarQube file group(s) outside target ${targetPrefix || "."}/ (Night Crew's own sources).`,
        );
      }
      const merged = mergeFindingsByFile([...scopedSonar, ...localFindings]);
      logger.log(
        "scout",
        `Found ${merged.length} file group(s): ${scopedSonar.length} from SonarQube (in target), ${localFindings.length} from local scanner.`,
      );
      return { findingsJson: JSON.stringify(merged) };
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
 * Creates an isolated git worktree, invokes headless Tirion, verifies all checks,
 * commits & opens PR (or local branch), or rolls back cleanly on any failure.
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

  const worktreesDir = resolve(config.runDir, "worktrees");
  const targetRelPath = relative(resolve(config.repoRoot), resolve(config.targetDir)) || ".";
  let createdWorktreePath: string | null = null;

  const fixerTool = tool({
    name: "fixer_apply_tirion_patch",
    description: "Create an isolated git worktree and delegate the fix to headless Tirion.",
    inputSchema: { taskId: "string" },
    execute: async () => {
      logger.log(
        "fixer",
        `Starting ${task.id} (attempt ${attempt}) on branch ${task.branchName} for ${task.filePath}`,
      );
      const wt = await createFixWorktree(config.repoRoot, worktreesDir, task.id, task.branchName);
      createdWorktreePath = wt.worktreePath;

      const transcriptPath = resolve(config.runDir, "tirion", `${task.id}-attempt${attempt}.jsonl`);
      const priorFailureNotes = loadFailureNotes(config.runDir, task.finding.id);
      if (priorFailureNotes) {
        logger.log("fixer", `Handing ${task.id} the verifier feedback from earlier rejected attempt(s) on ${task.filePath}.`);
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
    description: "Run tests, typecheck, lint, and Sonar gate in worktree; publish only if 100% passing.",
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
      if (input.timedOut || input.exitCode !== 0 || !input.hasChanges) {
        const reason = input.timedOut
          ? `Tirion timed out after ${config.tirionTimeoutSec}s`
          : input.exitCode !== 0
            ? `Tirion exited with code ${input.exitCode}: ${input.stderrExcerpt || "no stderr"}`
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

      logger.log("verifier", `Running test + typecheck + lint + Sonar gate in worktree for ${task.id}...`);
      let verification: VerificationResult = await verifyFix({
        worktreePath: input.worktreePath,
        targetRelPath,
        fixedFilePath: task.filePath,
        sonar: {
          projectKey: config.sonarProjectKey,
          token: config.sonarToken,
          baseUrl: config.sonarBaseUrl,
        },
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
      const patchOutPath = resolve(config.runDir, "patches", `${task.id}.patch`);
      const commitMsg = `fix(night-crew): resolve ${task.finding.details.length} issue(s) in ${task.filePath}`;
      const { commitSha, patchPath } = await commitWorktreeFix(
        input.worktreePath,
        commitMsg,
        patchOutPath,
      );

      const prOutcome: PrOutcome = await publishFix({
        repoRoot: config.repoRoot,
        task,
        commitSha,
        patchPath,
        verification,
        openGithubPr: config.openGithubPr,
      });

      logger.log(
        "verifier",
        `Verified & recorded ${task.id}: commit=${commitSha.slice(0, 7)} mode=${prOutcome.mode} pr=${prOutcome.prUrl ?? "local-branch"}`,
      );

      return {
        outcomeJson: JSON.stringify({
          status: "completed",
          diffSummary: input.statSummary,
          commitSha,
          prUrl: prOutcome.prUrl,
          errorMessage: null,
          sonarGateStatus: verification.sonarGateStatus,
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
  try {
    const runId = `${shiftId}-${task.id}-a${attempt}`;
    const app = createOmega({
      providers: [createLocalOllamaProvider(config)],
      tools: [fixerTool, verifierTool],
    });
    const runner = new AgentWorkflowRunner({
      runtime: app.runtime,
      journal: workflowRunStoreToolJournal(store, runId),
    });
    const out = await runner.run(workflow.workflow, {
      input: { taskId: task.id },
    });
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
    const content = out.output as { outcomeJson?: string } | undefined;
    if (!content?.outcomeJson) {
      throw new Error("Missing outcomeJson from verifier step");
    }
    return JSON.parse(content.outcomeJson) as TaskWorkflowOutcome;
  } finally {
    store.close();
    if (createdWorktreePath) {
      await removeFixWorktree(config.repoRoot, createdWorktreePath);
    }
  }
}

/**
 * Reporter Agent: uses Omega + local Ollama qwen3:4b to draft a concise, honest
 * executive summary of the shift, with a deterministic fallback if Ollama is unreachable.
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
  const fallback = `Night Crew completed ${options.completedCount}/${options.totalCount} planned maintenance task(s) in shift ${options.shiftId} (${options.failedCount} failed and safely rolled back; ${options.resumedCount} crash resume(s); SonarQube Quality Gate: ${options.sonarGateStatus}). All verified branches await human review — zero auto-merges were performed.`;

  if (options.useModel === false) {
    return fallback;
  }

  try {
    const reporterAgent = agent({
      name: "NightCrewReporter",
      instructions:
        "Write a concise, honest 2-sentence morning briefing for a software engineer summarizing the overnight maintenance shift facts provided. Do not invent any numbers or claims. /no_think",
      model: "ollama-local",
      tools: [],
    });
    const prompt = `Facts: shift=${options.shiftId}, completed=${options.completedCount}, failed_rolled_back=${options.failedCount}, total=${options.totalCount}, crash_resumes=${options.resumedCount}, sonar_gate=${options.sonarGateStatus}.`;
    const result = await Promise.race([
      runAgent(reporterAgent, prompt, { providers: [createLocalOllamaProvider(options.config)] }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Reporter timeout")), 25000)),
    ]);
    const rawText = typeof result.content === "string" ? result.content : "";
    const text = rawText.replaceAll(/<think>[\s\S]*?<\/think>/g, "").trim();
    return text.length > 20 ? text : fallback;
  } catch {
    return fallback;
  }
}
