import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorktreeHandle {
  worktreePath: string;
  branchName: string;
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

export function deterministicBranchName(findingId: string): string {
  const clean = findingId
    .replaceAll(/[^a-zA-Z0-9-]+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase()
    .slice(0, 48);
  return `night-crew/fix-${clean}`;
}

/**
 * Remove stale git worktrees left behind by an abrupt crash (e.g. SIGKILL).
 */
export async function cleanupStaleWorktrees(
  repoRoot: string,
  worktreesDir: string,
  preserveDirNames?: Set<string>,
): Promise<number> {
  const absWorktrees = resolve(worktreesDir);
  let removed = 0;

  if (existsSync(absWorktrees)) {
    const rawList = await runGit(repoRoot, ["worktree", "list", "--porcelain"]).catch(() => "");
    for (const line of rawList.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      const wtPath = line.slice("worktree ".length).trim();
      const absWt = resolve(wtPath);
      if (absWt.startsWith(absWorktrees)) {
        const leaf = absWt.slice(absWorktrees.length + 1).split("/")[0] ?? "";
        if (preserveDirNames?.has(leaf)) {
          continue;
        }
        await runGit(repoRoot, ["worktree", "remove", "--force", wtPath]).catch(() => undefined);
        rmSync(absWt, { recursive: true, force: true });
        removed += 1;
      }
    }
    if (!preserveDirNames || preserveDirNames.size === 0) {
      rmSync(absWorktrees, { recursive: true, force: true });
    }
  }

  await runGit(repoRoot, ["worktree", "prune"]).catch(() => undefined);
  return removed;
}

/**
 * Create an isolated git worktree on a deterministic fix branch starting from HEAD.
 * Symlinks root node_modules (gitignored) so tests, tsc, and eslint run identically inside the worktree.
 */
export async function createFixWorktree(
  repoRoot: string,
  worktreesDir: string,
  taskId: string,
  branchName: string,
): Promise<WorktreeHandle> {
  const absRoot = resolve(repoRoot);
  const absWorktrees = resolve(worktreesDir);
  mkdirSync(absWorktrees, { recursive: true });
  const worktreePath = join(absWorktrees, taskId);

  if (existsSync(worktreePath)) {
    await runGit(absRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => undefined);
    rmSync(worktreePath, { recursive: true, force: true });
  }
  await runGit(absRoot, ["worktree", "prune"]).catch(() => undefined);

  // Recreate branch cleanly from HEAD so a retried task starts from a known clean state
  await runGit(absRoot, ["worktree", "add", "-B", branchName, worktreePath, "HEAD"]);
  const baseSha = await runGit(worktreePath, ["rev-parse", "HEAD"]);
  writeFileSync(join(absWorktrees, `${taskId}.base`), `${baseSha}\n`, "utf8");

  const rootNodeModules = join(absRoot, "node_modules");
  const wtNodeModules = join(worktreePath, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
    symlinkSync(rootNodeModules, wtNodeModules, "dir");
  }
  const wtTargetDir = join(worktreePath, "target");
  const wtTargetNodeModules = join(wtTargetDir, "node_modules");
  if (existsSync(wtTargetDir) && existsSync(rootNodeModules) && !existsSync(wtTargetNodeModules)) {
    symlinkSync(rootNodeModules, wtTargetNodeModules, "dir");
  }

  return { worktreePath, branchName };
}

/**
 * Base commit recorded when the worktree was created (null if unknown).
 */
async function resolveWorktreeBase(worktreePath: string): Promise<string | null> {
  const basePath = join(resolve(worktreePath, ".."), `${worktreePath.split("/").pop()}.base`);
  if (!existsSync(basePath)) return null;
  
  const sha = readFileSync(basePath, "utf8").trim();
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

/**
 * Inspect git diff inside the worktree to ensure Tirion produced a non-empty, safe diff.
 */
export async function inspectWorktreeDiff(worktreePath: string): Promise<{
  hasChanges: boolean;
  changedFiles: string[];
  statSummary: string;
  patchText: string;
}> {
  // Include changes Tirion may have committed itself (compare against the worktree's base commit).
  const baseRef = await resolveWorktreeBase(worktreePath);
  const status = await runGit(
    worktreePath,
    baseRef ? ["diff", "--name-status", baseRef] : ["status", "--porcelain"],
  );
  const untracked = baseRef
    ? (await runGit(worktreePath, ["ls-files", "--others", "--exclude-standard"])).split("\n").filter(Boolean).map((f) => `?? ${f}`).join("\n")
    : "";
  const combinedStatus = [status, untracked].filter(Boolean).join("\n");
  const changedFiles = combinedStatus
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => (l.includes("\t") ? l.split("\t").pop()! : l.slice(3)).trim())
    .filter((f) => f !== "node_modules");

  if (changedFiles.length === 0) {
    return { hasChanges: false, changedFiles: [], statSummary: "", patchText: "" };
  }

  const diffBase = baseRef ? [baseRef] : [];
  const statSummary = await runGit(worktreePath, ["diff", "--stat", ...diffBase]).catch(() => "");
  const patchText = await runGit(worktreePath, ["diff", ...diffBase]).catch(() => "");
  return {
    hasChanges: true,
    changedFiles,
    statSummary: statSummary || `${changedFiles.length} file(s) changed`,
    patchText,
  };
}

/**
 * Commit verified changes in the worktree and optionally save a .patch artifact.
 */
export async function commitWorktreeFix(
  worktreePath: string,
  message: string,
  patchOutPath?: string,
): Promise<{ commitSha: string; patchPath: string | null }> {
  await runGit(worktreePath, ["add", "-A"]);
  const staged = await runGit(worktreePath, ["diff", "--cached", "--name-only"]);
  if (staged.length > 0) {
    await runGit(worktreePath, ["commit", "-m", message]);
  }
  // else: Tirion already committed its verified fix; keep that commit as the task commit.
  const commitSha = await runGit(worktreePath, ["rev-parse", "HEAD"]);

  let patchPath: string | null = null;
  if (patchOutPath) {
    const patch = await runGit(worktreePath, ["show", "--format=email", commitSha]);
    mkdirSync(resolve(patchOutPath, ".."), { recursive: true });
    writeFileSync(patchOutPath, `${patch}\n`, "utf8");
    patchPath = patchOutPath;
  }

  return { commitSha, patchPath };
}

/**
 * Cleanly remove a worktree directory while preserving its committed git branch.
 */
export async function removeFixWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => undefined);
  rmSync(worktreePath, { recursive: true, force: true });
  await runGit(repoRoot, ["worktree", "prune"]).catch(() => undefined);
}
