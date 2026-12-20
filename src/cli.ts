#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { NightShiftOrchestrator } from "./shift.js";
import type { NightCrewConfig } from "./types.js";

function readArgValue(args: string[], flag: string, fallback: string): string {
  const idx = args.indexOf(flag);
  if (idx >= 0 && args[idx + 1] && !args[idx + 1]!.startsWith("--")) {
    return args[idx + 1]!;
  }
  return fallback;
}

function resolveDefaultTirionBin(): string {
  if (process.env.TIRION_BIN) {
    return process.env.TIRION_BIN;
  }
  const localCandidate = resolve(process.cwd(), "../tools/tirion-bin/tirion");
  if (existsSync(localCandidate)) {
    return localCandidate;
  }
  return "tirion";
}

function buildConfig(args: string[]): NightCrewConfig {
  const repoRoot = resolve(readArgValue(args, "--repo", process.cwd()));
  const targetDir = resolve(repoRoot, readArgValue(args, "--target", "target"));
  const runDir = resolve(repoRoot, readArgValue(args, "--run-dir", "runs"));
  const instructionsCandidate = resolve(repoRoot, "docs/tirion-instructions.md");

  return {
    repoRoot,
    targetDir,
    runDir,
    tirionBin: resolveDefaultTirionBin(),
    tirionInstructionsFile: existsSync(instructionsCandidate) ? instructionsCandidate : undefined,
    tirionTimeoutSec: Number.parseInt(readArgValue(args, "--tirion-timeout", "300"), 10),
    maxRepairRounds: Number.parseInt(readArgValue(args, "--repair-rounds", "1"), 10),
    ollamaBaseUrl: process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434/v1",
    ollamaModel: process.env.OLLAMA_MODEL ?? "qwen3:4b",
    sonarProjectKey:
      process.env.SONAR_PROJECT_KEY === "off"
        ? undefined
        : (process.env.SONAR_PROJECT_KEY ?? "tungbengpx1234-prog_night-crew"),
    sonarToken: process.env.SONAR_TOKEN,
    sonarBaseUrl: process.env.SONAR_BASE_URL ?? "https://sonarcloud.io",
    openGithubPr: args.includes("--open-pr"),
    sonarPrGate: !args.includes("--no-sonar-pr-gate"),
    mergeVerifiedPr: args.includes("--merge-pr"),
    perIssue: args.includes("--per-issue"),
    maxBudgetUsd: Number.parseFloat(readArgValue(args, "--max-budget-usd", "1.4")),
    paceMinutes: Number.parseFloat(readArgValue(args, "--pace-minutes", "0")),
    maxTasksPerShift: Number.parseInt(readArgValue(args, "--max-tasks", "12"), 10),
    durationHours: Number.parseFloat(readArgValue(args, "--duration-hours", "0")),
    pollIntervalSec: Number.parseInt(readArgValue(args, "--poll-interval", "300"), 10),
    alsoConsole: !args.includes("--quiet"),
  };
}

async function main(): Promise<void> {
  const [, , command = "help", ...rest] = process.argv;
  const config = buildConfig(rest);
  const orchestrator = new NightShiftOrchestrator(config);

  if (command === "start" || command === "resume") {
    const result = await orchestrator.run(command);
    console.log(`Shift ${result.shift.id} finished with status=${result.shift.status}. Report: ${result.markdownReportPath}`);
    return;
  }

  if (command === "status") {
    const { shift, tasks } = orchestrator.getStatus();
    if (!shift) {
      console.log("No Night Crew shifts recorded yet.");
      return;
    }
    console.log(`Shift: ${shift.id} | status=${shift.status} | resumes=${shift.resumedCount} | target=${shift.targetDir}`);
    for (const t of tasks) {
      console.log(`  - ${t.id} [${t.state}] score=${t.priorityScore} attempts=${t.attempts} branch=${t.branchName}`);
    }
    return;
  }

  if (command === "report") {
    const paths = await orchestrator.regenerateReport();
    console.log(`Morning report generated: ${paths.markdownPath} and ${paths.htmlPath}`);
    return;
  }

  console.log(`Night Crew CLI — Autonomous overnight SonarQube maintenance crew (Omega + Tirion)
Usage:
  night-crew start  [--target target] [--run-dir runs] [--max-tasks 12] [--duration-hours 0] [--pace-minutes 0] [--per-issue] [--open-pr] [--merge-pr] [--max-budget-usd 1.40]
  night-crew resume [--target target] [--run-dir runs] [--max-tasks 12] [--duration-hours 0] [--pace-minutes 0] [--per-issue] [--open-pr] [--merge-pr] [--max-budget-usd 1.40]
  night-crew status [--run-dir runs]
  night-crew report [--run-dir runs]`);
}

main().catch((err) => {
  console.error("[night-crew] fatal error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
