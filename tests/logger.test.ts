import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatDualTimestamp, ShiftLogger } from "../src/logger.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("ShiftLogger", () => {
  it("formats dual UTC+7 and ISO UTC timestamps accurately across midnight rollover", () => {
    const dt = new Date("2026-12-19T18:30:05.123Z");
    const formatted = formatDualTimestamp(dt);
    expect(formatted).toBe("2026-12-20 01:30:05 UTC+7 | 2026-12-19T18:30:05.123Z");
  });

  it("flushes every log line to disk immediately and sanitizes newlines", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-log-"));
    dirs.push(dir);
    const logPath = join(dir, "nested", "night-shift.log");
    const logger = new ShiftLogger(logPath, false);

    const line = logger.log("scout", "found 3 issues\nin target", new Date("2026-12-19T06:00:00.000Z"));
    expect(line).toContain("2026-12-19 13:00:00 UTC+7 | 2026-12-19T06:00:00.000Z");
    expect(line).toContain("[scout] found 3 issues in target");

    const disk = readFileSync(logPath, "utf8");
    expect(disk.trim()).toBe(line);
  });
});
