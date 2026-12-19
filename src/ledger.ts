import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlannedTask, ShiftRecord, TaskRecord, TaskState } from "./types.js";

export interface LockHandle {
  lockPath: string;
  release: () => void;
}

export interface TaskTransitionPatch {
  incrementAttempt?: boolean;
  diffSummary?: string | null;
  prUrl?: string | null;
  commitSha?: string | null;
  errorMessage?: string | null;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pickPatchValue(incoming: string | null | undefined, fallback: string | null): string | null {
  return incoming !== undefined ? incoming : fallback;
}

/**
 * Acquire a single-instance PID lockfile in runDir.
 * Stale locks whose owner PID is no longer alive (e.g. after SIGKILL) are reclaimed automatically.
 */
export function acquireShiftLock(runDir: string): LockHandle {
  mkdirSync(runDir, { recursive: true });
  const lockPath = join(runDir, "night-crew.lock");
  if (existsSync(lockPath)) {
    const raw = readFileSync(lockPath, "utf8").trim();
    const existingPid = Number.parseInt(raw, 10);
    if (existingPid !== process.pid && isProcessAlive(existingPid)) {
      throw new Error(`Another Night Crew instance (PID ${existingPid}) holds lock ${lockPath}`);
    }
    rmSync(lockPath, { force: true });
  }
  writeFileSync(lockPath, `${process.pid}\n`, "utf8");
  return {
    lockPath,
    release: () => {
      if (existsSync(lockPath)) {
        const current = readFileSync(lockPath, "utf8").trim();
        if (current === String(process.pid)) {
          rmSync(lockPath, { force: true });
        }
      }
    },
  };
}

/**
 * SQLite-backed durable ledger tracking shifts and per-task state transitions
 * across crashes and restarts.
 */
export class ShiftLedger {
  private readonly db: DatabaseSync;

  constructor(private readonly dbPath: string) {
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        target_dir TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        resumed_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        shift_id TEXT NOT NULL,
        finding_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        priority_score INTEGER NOT NULL,
        rationale TEXT NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        finding_json TEXT NOT NULL,
        diff_summary TEXT,
        pr_url TEXT,
        commit_sha TEXT,
        error_message TEXT,
        started_at TEXT,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        FOREIGN KEY (shift_id) REFERENCES shifts(id)
      );
    `);
  }

  createShift(id: string, targetDir: string, now = new Date()): ShiftRecord {
    const iso = now.toISOString();
    this.db
      .prepare(
        `INSERT INTO shifts (id, status, target_dir, started_at, updated_at, completed_at, resumed_count)
         VALUES (?, 'running', ?, ?, ?, NULL, 0)`,
      )
      .run(id, targetDir, iso, iso);
    return this.getShift(id)!;
  }

  getShift(id: string): ShiftRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, status, target_dir, started_at, updated_at, completed_at, resumed_count
         FROM shifts WHERE id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapShift(row) : null;
  }

  getLatestShift(): ShiftRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, status, target_dir, started_at, updated_at, completed_at, resumed_count
         FROM shifts ORDER BY started_at DESC LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    return row ? this.mapShift(row) : null;
  }

  markShiftResumed(shiftId: string, now = new Date()): ShiftRecord {
    const iso = now.toISOString();
    this.db
      .prepare(
        `UPDATE shifts
         SET status = 'running', resumed_count = resumed_count + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(iso, shiftId);
    return this.getShift(shiftId)!;
  }

  completeShift(shiftId: string, status: "completed" | "failed", now = new Date()): ShiftRecord {
    const iso = now.toISOString();
    this.db
      .prepare(
        `UPDATE shifts
         SET status = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(status, iso, iso, shiftId);
    return this.getShift(shiftId)!;
  }

  upsertPlannedTasks(shiftId: string, planned: PlannedTask[], now = new Date()): TaskRecord[] {
    const iso = now.toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO tasks (
        id, shift_id, finding_id, file_path, branch_name, priority_score, rationale,
        state, attempts, finding_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    );
    for (const task of planned) {
      stmt.run(
        task.id,
        shiftId,
        task.findingId,
        task.filePath,
        task.branchName,
        task.priorityScore,
        task.rationale,
        JSON.stringify(task.finding),
        iso,
      );
    }
    return this.listTasks(shiftId);
  }

  listTasks(shiftId: string): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, shift_id, finding_id, file_path, branch_name, priority_score, rationale,
                state, attempts, finding_json, diff_summary, pr_url, commit_sha, error_message,
                started_at, updated_at, completed_at
         FROM tasks WHERE shift_id = ?
         ORDER BY priority_score DESC, id ASC`,
      )
      .all(shiftId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapTask(row));
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, shift_id, finding_id, file_path, branch_name, priority_score, rationale,
                state, attempts, finding_json, diff_summary, pr_url, commit_sha, error_message,
                started_at, updated_at, completed_at
         FROM tasks WHERE id = ?`,
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  transitionTask(
    taskId: string,
    nextState: TaskState,
    patch: TaskTransitionPatch = {},
    now = new Date(),
  ): TaskRecord {
    const existing = this.getTask(taskId);
    if (!existing) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const iso = now.toISOString();
    const attempts = patch.incrementAttempt ? existing.attempts + 1 : existing.attempts;
    const isTerminal = nextState === "completed" || nextState === "failed_rolled_back";
    const startedAt = existing.startedAt ?? (nextState === "fixing" ? iso : null);
    const completedAt = isTerminal ? iso : existing.completedAt;

    this.db
      .prepare(
        `UPDATE tasks
         SET state = ?, attempts = ?, diff_summary = ?, pr_url = ?, commit_sha = ?,
             error_message = ?, started_at = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(
        nextState,
        attempts,
        pickPatchValue(patch.diffSummary, existing.diffSummary),
        pickPatchValue(patch.prUrl, existing.prUrl),
        pickPatchValue(patch.commitSha, existing.commitSha),
        pickPatchValue(patch.errorMessage, existing.errorMessage),
        startedAt,
        iso,
        completedAt,
        taskId,
      );
    return this.getTask(taskId)!;
  }

  /**
   * Reset tasks that were interrupted mid-flight (fixing/verified) back to pending on crash resume.
   * Already completed, pr_opened, or failed_rolled_back tasks are preserved and never re-run.
   */
  recoverInterruptedTasks(shiftId: string, now = new Date()): TaskRecord[] {
    const tasks = this.listTasks(shiftId);
    const recovered: TaskRecord[] = [];
    for (const task of tasks) {
      if (task.state === "fixing" || task.state === "verified") {
        recovered.push(this.transitionTask(task.id, "pending", {}, now));
      }
    }
    return recovered;
  }

  close(): void {
    this.db.close();
  }

  private mapShift(row: Record<string, unknown>): ShiftRecord {
    return {
      id: String(row.id),
      status: String(row.status) as ShiftRecord["status"],
      targetDir: String(row.target_dir),
      startedAt: String(row.started_at),
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
      resumedCount: Number(row.resumed_count),
    };
  }

  private mapTask(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      shiftId: String(row.shift_id),
      findingId: String(row.finding_id),
      filePath: String(row.file_path),
      branchName: String(row.branch_name),
      priorityScore: Number(row.priority_score),
      rationale: String(row.rationale),
      state: String(row.state) as TaskState,
      attempts: Number(row.attempts),
      findingJson: String(row.finding_json),
      diffSummary: row.diff_summary ? String(row.diff_summary) : null,
      prUrl: row.pr_url ? String(row.pr_url) : null,
      commitSha: row.commit_sha ? String(row.commit_sha) : null,
      errorMessage: row.error_message ? String(row.error_message) : null,
      startedAt: row.started_at ? String(row.started_at) : null,
      updatedAt: String(row.updated_at),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    };
  }
}
