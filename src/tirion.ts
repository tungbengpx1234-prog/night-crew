import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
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
  /** Verifier failure excerpt from the immediately preceding edit in the same worktree (repair round). */
  repairFeedback?: string;
  /** Compact failure notes persisted from earlier rejected attempts in previous watch cycles. */
  priorFailureNotes?: string;
}

export interface TirionPromptExtras {
  repairFeedback?: string;
  priorFailureNotes?: string;
}

function buildFileContextSnippet(fileContent: string, finding: Finding): string {
  const lines = fileContent.split("\n");
  if (lines.length <= 400) {
    return fileContent;
  }
  // For large files, show numbered windows around each finding line to keep tokens compact.
  const ranges: Array<[number, number]> = finding.details.map((d) => [
    Math.max(1, d.line - 35),
    Math.min(lines.length, d.line + 35),
  ]);
  const parts: string[] = [];
  for (const [start, end] of ranges) {
    const slice = lines
      .slice(start - 1, end)
      .map((text, idx) => `${start + idx}: ${text}`)
      .join("\n");
    parts.push(`// Lines ${start}-${end} of ${lines.length}\n${slice}`);
  }
  return parts.join("\n\n");
}

/**
 * Build a minimal, targeted prompt for headless Tirion so it fixes only the flagged file
 * cleanly and preserves all existing behavior and tests.
 */
export function buildTirionFixPrompt(
  targetRelPath: string,
  finding: Finding,
  fileContent?: string,
  extras?: TirionPromptExtras,
): string {
  const fullRelFile = targetRelPath === "." ? finding.filePath : `${targetRelPath}/${finding.filePath}`;
  const issueLines = finding.details
    .map((d) => `- Line ${d.line} [${d.ruleId}] (${d.severity}): ${d.message}`)
    .join("\n");

  const lines = [
    `Fix the static-analysis / SonarQube issue(s) in "${fullRelFile}".`,
    "",
    "Findings to resolve:",
    issueLines,
  ];
  if (extras?.priorFailureNotes) {
    lines.push(
      "",
      "Earlier attempts on this file were rolled back by the verifier. Do not repeat these mistakes:",
      extras.priorFailureNotes,
    );
  }
  if (extras?.repairFeedback) {
    lines.push(
      "",
      "REPAIR ROUND: Your previous edit is currently on disk in this worktree, and the verifier rejected it with:",
      extras.repairFeedback,
      "Fix these exact failures while keeping every finding above resolved.",
    );
  }
  if (fileContent !== undefined) {
    const snippet = buildFileContextSnippet(fileContent, finding);
    lines.push(
      "",
      `Current exact content of ${fullRelFile} (${fileContent.split("\n").length <= 400 ? "full file" : "relevant line window"}):`,
      "```ts",
      snippet.trimEnd(),
      "```",
    );
  }
  lines.push(
    "",
    "Strict rules:",
    `- Edit ONLY "${fullRelFile}". Do not touch other files or tests.`,
    "- Fix EVERY finding listed above cleanly without introducing any new SonarQube issues, lint warnings, or TypeScript errors.",
    "- Preserve all public exports, function signatures, and runtime behavior so all existing unit tests continue passing.",
    "- Do NOT add eslint-disable, sonarjs/NOSONAR, or @ts-ignore comments to suppress issues — fix the root cause cleanly.",
    `- Apply the fix cleanly (e.g. edit_file or call write_file once on "${fullRelFile}") and stop. Do not run git commit or shell commands.`,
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
    {
      repairFeedback: options.repairFeedback,
      priorFailureNotes: options.priorFailureNotes,
    },
  );
  const args = ["--cd", options.worktreePath];
  if (options.instructionsFile) {
    args.push("--instructions-file", options.instructionsFile);
  }
  args.push(
    "--format",
    "jsonl",
    "--timeout",
    String(options.timeoutSec),
    "--max-output-tokens",
    "4096",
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
