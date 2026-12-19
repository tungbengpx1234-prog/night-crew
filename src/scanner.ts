import { execFile } from "node:child_process";
import { relative, resolve } from "node:path";
import { promisify } from "node:util";
import { pickHighestSeverity } from "./sonar.js";
import type { Finding, FindingDetail, FindingSeverity } from "./types.js";

const execFileAsync = promisify(execFile);

interface EslintMessage {
  ruleId: string | null;
  severity: number;
  message: string;
  line: number;
}

interface EslintFileResult {
  filePath: string;
  messages: EslintMessage[];
}

function toSlug(filePath: string): string {
  return filePath
    .replaceAll(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

function mapEslintSeverity(ruleId: string, level: number): FindingSeverity {
  if (ruleId.includes("no-explicit-any") || ruleId === "eqeqeq") {
    return "major";
  }
  return level >= 2 ? "major" : "minor";
}

/**
 * Parse ESLint JSON output into per-file Findings relative to targetDir.
 */
export function parseEslintJson(rawJson: string, targetDir: string): Finding[] {
  let parsed: EslintFileResult[];
  try {
    parsed = JSON.parse(rawJson) as EslintFileResult[];
  } catch {
    return [];
  }

  const findings: Finding[] = [];
  for (const file of parsed) {
    if (!file.messages || file.messages.length === 0) {
      continue;
    }
    const relPath = relative(resolve(targetDir), resolve(file.filePath)).replaceAll("\\", "/");
    const details: FindingDetail[] = file.messages.map((m) => {
      const ruleId = m.ruleId ?? "eslint-error";
      return {
        ruleId,
        line: m.line ?? 1,
        message: m.message,
        severity: mapEslintSeverity(ruleId, m.severity),
      };
    });
    findings.push({
      id: `eslint-${toSlug(relPath)}`,
      source: "eslint",
      filePath: relPath,
      severity: pickHighestSeverity(details),
      summary: `${details.length} lint/code-smell issue(s) in ${relPath}`,
      details,
    });
  }
  return findings;
}

/**
 * Run local ESLint scan on targetDir/src and return normalized findings.
 */
export async function scanTargetLocally(targetDir: string): Promise<Finding[]> {
  const absTarget = resolve(targetDir);
  try {
    const { stdout } = await execFileAsync("npx", ["eslint", "src", "--format", "json"], {
      cwd: absTarget,
      maxBuffer: 10 * 1024 * 1024,
    });
    return parseEslintJson(stdout, absTarget);
  } catch (err) {
    const execErr = err as { stdout?: string };
    if (execErr.stdout && execErr.stdout.trim().startsWith("[")) {
      return parseEslintJson(execErr.stdout, absTarget);
    }
    return [];
  }
}

/**
 * Score and deterministically rank findings into a prioritized shift plan.
 */
export function scoreFinding(finding: Finding): { score: number; rationale: string } {
  const severityWeight: Record<FindingSeverity, number> = {
    blocker: 50,
    critical: 40,
    major: 25,
    minor: 10,
  };
  const base = severityWeight[finding.severity];
  const densityBonus = Math.min(finding.details.length * 5, 30);
  const sourceBonus = finding.source === "sonarqube" ? 15 : 10;
  const score = Math.min(100, base + densityBonus + sourceBonus);
  const rules = Array.from(new Set(finding.details.map((d) => d.ruleId))).slice(0, 4).join(", ");
  return {
    score,
    rationale: `${finding.severity.toUpperCase()} (${finding.details.length} issues: ${rules}) via ${finding.source}`,
  };
}
