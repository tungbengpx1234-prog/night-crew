import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VerificationResult } from "./types.js";

/**
 * Verifier -> Tirion feedback memory.
 * When a candidate fix is rolled back, the exact failing check output is saved per finding,
 * so the next overnight retry (or a repair round) hands Tirion the real reason it failed
 * instead of repeating the same prompt blindly.
 */

const MAX_NOTES = 3;
const MAX_NOTE_CHARS = 900;

function feedbackPath(runDir: string, findingId: string): string {
  const safe = findingId.replaceAll(/[^a-zA-Z0-9_-]+/g, "-");
  return join(runDir, "feedback", `${safe}.json`);
}

/** Summarize failed checks (plus a Sonar gate failure) into a compact, model-readable note. */
export function describeVerificationFailure(verification: VerificationResult): string {
  const parts = verification.checks
    .filter((c) => !c.passed)
    .map((c) => `[${c.name}] exit ${c.exitCode}:\n${c.outputExcerpt.trim().slice(-600)}`);
  if (verification.sonarGateStatus === "ERROR") {
    parts.push("[sonarqube] Quality Gate status ERROR");
  }
  return parts.join("\n").slice(0, MAX_NOTE_CHARS) || "Verification failed for an unknown reason.";
}

export function loadFailureNotes(runDir: string, findingId: string): string | undefined {
  const path = feedbackPath(runDir, findingId);
  if (!existsSync(path)) return undefined;
  try {
    const notes = JSON.parse(readFileSync(path, "utf8")) as string[];
    if (!Array.isArray(notes) || notes.length === 0) return undefined;
    return notes.map((n, i) => `Rejected attempt ${i + 1}:\n${n}`).join("\n\n");
  } catch {
    return undefined;
  }
}

export function recordFailureNote(runDir: string, findingId: string, note: string): void {
  const path = feedbackPath(runDir, findingId);
  mkdirSync(join(runDir, "feedback"), { recursive: true });
  let notes: string[] = [];
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as string[];
      if (Array.isArray(parsed)) notes = parsed;
    } catch {
      notes = [];
    }
  }
  notes.push(note);
  writeFileSync(path, `${JSON.stringify(notes.slice(-MAX_NOTES), null, 2)}\n`, "utf8");
}
