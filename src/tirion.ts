import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Finding, TirionRunResult } from "./types.js";

export interface TirionExecOptions {
  tirionBin: string;
  worktreePath: string;
  targetRelPath: string;
  finding: Finding;
  transcriptPath: string;
  instructionsFile?: string;
  timeoutSec: number;
}

/**
 * Build a focused, deterministic prompt for headless Tirion to resolve a finding in one file.
 */
export function buildTirionFixPrompt(targetRelPath: string, finding: Finding): string {
  const fullRelFile = targetRelPath === "." ? finding.filePath : `${targetRelPath}/${finding.filePath}`;
  const bullets = finding.details
    .map((d) => `- Line ${d.line} [${d.ruleId}] (${d.severity}): ${d.message}`)
    .join("\n");

  return [
    `Fix all static-analysis findings in ${fullRelFile} without breaking existing behavior or public exports.`,
    "Findings to resolve:",
    bullets,
    "Rules:",
    "- Edit only this file unless a type import requires a companion change.",
    "- Replace 'var' with 'let' or 'const', replace '==' / '!=' with '===' / '!==', remove unused variables/parameters (or prefix unused parameter with '_'), and replace 'any' with strict TypeScript types (e.g. 'unknown' + narrowing or the exact interface).",
    "- Keep all existing tests passing and do not add comments disabling lint rules.",
    "/no_think",
  ].join("\n");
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

  const prompt = buildTirionFixPrompt(options.targetRelPath, options.finding);
  const args = ["--cd", options.worktreePath];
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
      outStream.end();
      const exitCode = code ?? 1;
      resolvePromise({
        exitCode,
        timedOut: timedOut || exitCode === 143,
        durationMs: Date.now() - startMs,
        sessionId,
        transcriptPath: options.transcriptPath,
        stderrExcerpt: stderrBuf.trim().slice(0, 600),
      });
    });

    child.on("error", (err) => {
      clearTimeout(hardKillTimer);
      outStream.end();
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
}
