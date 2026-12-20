import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Finding, TirionRunResult } from "./types.js";

export interface TirionExecOptions {
  tirionBin: string;
  worktreePath: string;
  targetRelPath: string;
  finding: Finding;
  transcriptPath: string;
  instructionsFile?: string;
  timeoutSec: number;
  /** Verifier feedback from a failed check in the same worktree (repair round). */
  repairFeedback?: string;
  /** Failure notes from earlier rolled-back attempts on the same finding (cross-cycle learning). */
  priorFailureNotes?: string;
}

/**
 * Build a focused, deterministic prompt for headless Tirion to resolve a finding in one file.
 */
export function buildTirionFixPrompt(
  targetRelPath: string,
  finding: Finding,
  currentFileContent?: string,
  feedback?: { repairFeedback?: string; priorFailureNotes?: string },
): string {
  const fullRelFile = targetRelPath === "." ? finding.filePath : `${targetRelPath}/${finding.filePath}`;
  const fileLines = currentFileContent?.split("\n");
  const bullets = finding.details
    .map((d) => {
      const sourceLine = fileLines?.[d.line - 1]?.trim();
      const anchor = sourceLine ? `  |  source: \`${sourceLine}\`` : "";
      return `- Line ${d.line} [${d.ruleId}] (${d.severity}): ${d.message}${anchor}`;
    })
    .join("\n");

  const lines = [
    `Fix all static-analysis findings in ${fullRelFile} without breaking existing behavior or public exports.`,
    "Findings to resolve:",
    bullets,
  ];

  if (currentFileContent !== undefined) {
    // Give the small local model the exact current file so it never guesses lines it has not read.
    lines.push(
      "",
      `Current exact content of ${fullRelFile} (do not invent different code):`,
      "```ts",
      currentFileContent.replace(/\n$/, ""),
      "```",
    );
  }

  if (feedback?.priorFailureNotes) {
    lines.push(
      "",
      "Earlier attempts on this file were rejected by the verifier. Do not repeat these mistakes:",
      feedback.priorFailureNotes,
    );
  }

  if (feedback?.repairFeedback) {
    lines.push(
      "",
      "REPAIR ROUND: your previous edit is still in the file but the verifier rejected it. Fix exactly what these checks report:",
      feedback.repairFeedback,
    );
  }

  lines.push(
    "Rules:",
    "- Edit only this file unless a type import requires a companion change.",
    "- Replace 'var' with 'let' or 'const', replace '==' / '!=' with '===' / '!==', and replace 'any' with strict TypeScript types (e.g. 'unknown' + narrowing or the exact interface).",
    "- For every unused-variable finding: if it is a local variable/constant declaration, DELETE that whole declaration line; if it is a function parameter, prefix it with '_'. Do not leave any unused variable in the file.",
    "- Fix EVERY finding listed above, not just some of them.",
    `- Apply the fix in ONE edit: call write_file once with path "${fullRelFile}" and the complete corrected file content (keep every export and all unrelated lines exactly as shown above), then stop. Do not run shell commands.`,
    "- Keep all existing tests passing and do not add comments disabling lint rules.",
    "/no_think",
  );
  return lines.join("\n");
}

/**
 * Read the current content of the finding's file inside the worktree (undefined if unreadable).
 */
export function readFindingFileContent(
  worktreePath: string,
  targetRelPath: string,
  finding: Finding,
): string | undefined {
  const fullRelFile = targetRelPath === "." ? finding.filePath : `${targetRelPath}/${finding.filePath}`;
  try {
    return readFileSync(join(worktreePath, fullRelFile), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Parse Tirion's session_id from a stream_header JSONL line if present.
 */
export function parseSessionIdFromJsonl(chunk: string): string | null {
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as { type?: string; data?: { session_id?: string } };
      if (obj.type === "stream_header" && obj.data?.session_id) {
        return obj.data.session_id;
      }
    } catch {
      // Ignore partial JSON lines
    }
  }
  return null;
}

/**
 * Execute headless Tirion CLI in an isolated git worktree and capture its JSONL transcript.
 */
export async function runTirionFix(options: TirionExecOptions): Promise<TirionRunResult> {
  const startMs = Date.now();
  mkdirSync(dirname(options.transcriptPath), { recursive: true });

  const prompt = buildTirionFixPrompt(
    options.targetRelPath,
    options.finding,
    readFindingFileContent(options.worktreePath, options.targetRelPath, options.finding),
    { repairFeedback: options.repairFeedback, priorFailureNotes: options.priorFailureNotes },
  );
  const args = ["--cd", options.worktreePath];
  // The prompt already carries the exact file content; steer the small model to write_file
  // instead of apply_patch (which needs a prior read snapshot and fails as "Stale").
  if (process.env.NIGHT_CREW_TIRION_ALLOW_APPLY_PATCH !== "1") {
    args.push("--deny-tool", "apply_patch");
  }
  if (options.instructionsFile && existsSync(options.instructionsFile)) {
    args.push("--instructions-file", options.instructionsFile);
  }
  args.push(
    "--format",
    "jsonl",
    "--timeout",
    String(options.timeoutSec),
    "--max-output-tokens",
    "1536",
    "--prompt",
    prompt,
  );

  return new Promise<TirionRunResult>((resolvePromise) => {
    const outStream = createWriteStream(options.transcriptPath, { flags: "w" });
    const child = spawn(options.tirionBin, args, {
      cwd: options.worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });

    let sessionId: string | null = null;
    let stderrBuf = "";
    let timedOut = false;

    const hardKillTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, (options.timeoutSec + 20) * 1000);

    child.stdout.on("data", (buf: Buffer) => {
      outStream.write(buf);
      if (!sessionId) {
        sessionId = parseSessionIdFromJsonl(buf.toString("utf8"));
      }
    });

    child.stderr.on("data", (buf: Buffer) => {
      if (stderrBuf.length < 4000) {
        stderrBuf += buf.toString("utf8");
      }
    });

    child.on("close", (code) => {
      clearTimeout(hardKillTimer);
      // Wait until the transcript is fully flushed to disk before reporting the result,
      // otherwise readers can observe a truncated/empty JSONL transcript.
      outStream.end(() => finish(code ?? 1));
    });

    const finish = (exitCode: number) => {
      resolvePromise({
        exitCode,
        timedOut: timedOut || exitCode === 143,
        durationMs: Date.now() - startMs,
        sessionId,
        transcriptPath: options.transcriptPath,
        stderrExcerpt: stderrBuf.trim().slice(0, 600),
      });
    };

    child.on("error", (err) => {
      clearTimeout(hardKillTimer);
      outStream.end(() => {
        resolvePromise({
        exitCode: 1,
        timedOut: false,
        durationMs: Date.now() - startMs,
        sessionId,
        transcriptPath: options.transcriptPath,
          stderrExcerpt: err.message,
        });
      });
    });
  });
}
