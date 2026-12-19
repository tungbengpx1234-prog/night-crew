import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireShiftLock, ShiftLedger } from "../src/ledger.js";
import type { PlannedTask } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sampleTask(id: string, score: number): PlannedTask {
  return {
    id,
    findingId: `f-${id}`,
    filePath: `src/${id}.ts`,
    branchName: `night-crew/fix-${id}`,
    priorityScore: score,
    rationale: "MAJOR via eslint",
    finding: {
      id: `f-${id}`,
      source: "eslint",
      filePath: `src/${id}.ts`,
      severity: "major",
      summary: "2 issues",
      details: [{ ruleId: "eqeqeq", line: 10, message: "Expected ===", severity: "major" }],
    },
  };
}

describe("ShiftLedger & Lock", () => {
  it("tracks shifts, transitions, and crash recovery without resetting completed tasks", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-ledger-"));
    dirs.push(dir);
    const ledger = new ShiftLedger(join(dir, "ledger.db"));

    const shift = ledger.createShift("shift-1", "/tmp/target");
    expect(shift.status).toBe("running");

    ledger.upsertPlannedTasks("shift-1", [sampleTask("t1", 90), sampleTask("t2", 70), sampleTask("t3", 50)]);
    // Duplicate upsert should be ignored
    ledger.upsertPlannedTasks("shift-1", [sampleTask("t1", 90)]);

    ledger.transitionTask("t1", "fixing", { incrementAttempt: true });
    ledger.transitionTask("t1", "completed", { commitSha: "abc1234", diffSummary: "1 file changed" });

    ledger.transitionTask("t2", "fixing", { incrementAttempt: true });
    // Simulate crash while t2 is fixing
    const recovered = ledger.recoverInterruptedTasks("shift-1");
    expect(recovered.map((r) => r.id)).toEqual(["t2"]);

    const tasks = ledger.listTasks("shift-1");
    expect(tasks.find((t) => t.id === "t1")?.state).toBe("completed");
    expect(tasks.find((t) => t.id === "t2")?.state).toBe("pending");
    expect(tasks.find((t) => t.id === "t3")?.state).toBe("pending");

    const resumedShift = ledger.markShiftResumed("shift-1");
    expect(resumedShift.resumedCount).toBe(1);
    const doneShift = ledger.completeShift("shift-1", "completed");
    expect(doneShift.status).toBe("completed");
    expect(ledger.getLatestShift()?.id).toBe("shift-1");
    ledger.close();
  });

  it("acquires and releases PID locks and reclaims stale dead-PID locks", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-lock-"));
    dirs.push(dir);
    writeFileSync(join(dir, "night-crew.lock"), "99999999\n", "utf8");

    const handle = acquireShiftLock(dir);
    expect(handle.lockPath).toContain("night-crew.lock");
    handle.release();
  });
});
