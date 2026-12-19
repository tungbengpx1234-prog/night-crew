import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const UTC_PLUS_7_MS = 7 * 60 * 60 * 1000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Format a timestamp with both Vietnam time (UTC+7) and canonical ISO UTC.
 */
export function formatDualTimestamp(date: Date = new Date()): string {
  const vn = new Date(date.getTime() + UTC_PLUS_7_MS);
  const year = vn.getUTCFullYear();
  const month = pad2(vn.getUTCMonth() + 1);
  const day = pad2(vn.getUTCDate());
  const hour = pad2(vn.getUTCHours());
  const minute = pad2(vn.getUTCMinutes());
  const second = pad2(vn.getUTCSeconds());
  return `${year}-${month}-${day} ${hour}:${minute}:${second} UTC+7 | ${date.toISOString()}`;
}

/**
 * Flush-on-write shift logger that persists every line immediately to disk
 * so SIGKILL / pull-the-plug crashes never lose log history.
 */
export class ShiftLogger {
  constructor(
    private readonly logFilePath: string,
    private readonly alsoConsole = true,
  ) {
    mkdirSync(dirname(this.logFilePath), { recursive: true });
  }

  log(agent: string, message: string, now: Date = new Date()): string {
    const cleanMessage = message.replaceAll("\r", "").replaceAll("\n", " ");
    const line = `[${formatDualTimestamp(now)}] [${agent}] ${cleanMessage}`;
    mkdirSync(dirname(this.logFilePath), { recursive: true });
    appendFileSync(this.logFilePath, `${line}\n`, "utf8");
    if (this.alsoConsole) {
      console.log(line);
    }
    return line;
  }
}
