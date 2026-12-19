import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatDualTimestamp } from "./logger.js";
import type { MorningReportData, TaskRecord } from "./types.js";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function summarizeMetrics(tasks: TaskRecord[]) {
  const completed = tasks.filter((t) => t.state === "completed" || t.state === "pr_opened");
  const failed = tasks.filter((t) => t.state === "failed_rolled_back");
  const pending = tasks.filter((t) => t.state === "pending" || t.state === "fixing" || t.state === "verified");
  const totalAttempts = tasks.reduce((sum, t) => sum + t.attempts, 0);
  return { completed, failed, pending, totalAttempts };
}

/**
 * Render the Markdown Morning Report.
 */
export function renderMorningReportMarkdown(data: MorningReportData): string {
  const { completed, failed, pending, totalAttempts } = summarizeMetrics(data.tasks);
  const generated = formatDualTimestamp(data.generatedAt);

  const lines: string[] = [
    "# Night Crew — Morning Report",
    "",
    `- **Shift ID**: \`${data.shift.id}\``,
    `- **Generated**: ${generated}`,
    `- **Target**: \`${data.shift.targetDir}\``,
    `- **Shift Status**: **${data.shift.status.toUpperCase()}** (resumes: ${data.shift.resumedCount})`,
    `- **SonarQube Quality Gate**: **${data.sonarGateStatus}**`,
    `- **Shift Log**: \`${data.logFilePath}\``,
    "",
    "## Executive Summary",
    "",
    data.executiveSummary,
    "",
    "## Shift Metrics",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Total Tasks Planned | ${data.tasks.length} |`,
    `| Completed & Verified | ${completed.length} |`,
    `| Failed & Rolled Back | ${failed.length} |`,
    `| Remaining / Pending | ${pending.length} |`,
    `| Total Execution Attempts | ${totalAttempts} |`,
    `| Crash Recoveries (Resumes) | ${data.shift.resumedCount} |`,
    "",
    "## Completed Fixes Awaiting Human Review",
    "",
  ];

  if (completed.length === 0) {
    lines.push("_No completed fixes in this shift._", "");
  } else {
    lines.push("| Task | File | Branch | Commit / PR | Priority | Attempts |", "| --- | --- | --- | --- | ---: | ---: |");
    for (const t of completed) {
      const ref = t.prUrl ? `[PR](${t.prUrl})` : t.commitSha ? `\`${t.commitSha.slice(0, 7)}\`` : "local";
      lines.push(
        `| \`${t.id}\` | \`${t.filePath}\` | \`${t.branchName}\` | ${ref} | ${t.priorityScore} | ${t.attempts} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Failed / Rolled-Back Attempts (Honest Root Causes)", "");
  if (failed.length === 0) {
    lines.push("_Zero failed or rolled-back tasks in this shift._", "");
  } else {
    for (const t of failed) {
      lines.push(
        `- **${t.id}** (\`${t.filePath}\`, attempts: ${t.attempts}): ${t.errorMessage ?? "Verification failed; worktree rolled back cleanly."}`,
      );
    }
    lines.push("");
  }

  lines.push("## Task Timeline", "");
  for (const t of data.tasks) {
    const startStr = t.startedAt ? formatDualTimestamp(new Date(t.startedAt)) : "not started";
    const endStr = t.completedAt ? formatDualTimestamp(new Date(t.completedAt)) : "in progress";
    lines.push(`- \`${t.id}\` [${t.state}] — started: ${startStr} | finished: ${endStr}`);
  }
  lines.push("");

  return lines.join("\n");
}

/**
 * Render a self-contained HTML Morning Report dashboard.
 */
export function renderMorningReportHtml(data: MorningReportData): string {
  const { completed, failed, pending, totalAttempts } = summarizeMetrics(data.tasks);
  const generated = escapeHtml(formatDualTimestamp(data.generatedAt));
  const gateClass = data.sonarGateStatus === "OK" ? "ok" : data.sonarGateStatus === "ERROR" ? "err" : "muted";

  const rowsHtml = data.tasks
    .map((t) => {
      const badgeClass =
        t.state === "completed" || t.state === "pr_opened"
          ? "ok"
          : t.state === "failed_rolled_back"
            ? "err"
            : "muted";
      const refCell = t.prUrl
        ? `<a href="${escapeHtml(t.prUrl)}" target="_blank" rel="noreferrer">View PR</a>`
        : t.commitSha
          ? `<code>${escapeHtml(t.commitSha.slice(0, 7))}</code>`
          : "—";
      const note = t.errorMessage ? escapeHtml(t.errorMessage) : escapeHtml(t.rationale);
      return `<tr>
        <td><code>${escapeHtml(t.id)}</code></td>
        <td><code>${escapeHtml(t.filePath)}</code></td>
        <td><span class="badge ${badgeClass}">${escapeHtml(t.state)}</span></td>
        <td><code>${escapeHtml(t.branchName)}</code></td>
        <td>${refCell}</td>
        <td>${t.priorityScore}</td>
        <td>${t.attempts}</td>
        <td>${note}</td>
      </tr>`;
    })
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Night Crew — Morning Report (${escapeHtml(data.shift.id)})</title>
  <style>
    :root { --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --ok:#3fb950; --err:#f85149; --accent:#58a6ff; }
    body { margin:0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
    .wrap { max-width:1100px; margin:0 auto; padding:32px 20px; }
    header { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start; gap:16px; border-bottom:1px solid var(--border); padding-bottom:20px; margin-bottom:24px; }
    h1 { margin:0 0 6px; font-size:26px; }
    .sub { color:var(--muted); font-size:13px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; margin:20px 0 28px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:16px; }
    .metric-label { font-size:12px; color:var(--muted); text-transform:uppercase; letter-spacing:0.04em; }
    .metric-val { font-size:28px; font-weight:700; margin-top:4px; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:600; border:1px solid var(--border); }
    .badge.ok { color:var(--ok); border-color:rgba(63,185,80,0.4); background:rgba(63,185,80,0.12); }
    .badge.err { color:var(--err); border-color:rgba(248,81,73,0.4); background:rgba(248,81,73,0.12); }
    .badge.muted { color:var(--muted); background:rgba(139,148,158,0.12); }
    table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--border); border-radius:10px; overflow:hidden; font-size:13px; }
    th, td { text-align:left; padding:10px 12px; border-bottom:1px solid var(--border); vertical-align:top; }
    th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; color:#c9d1d9; }
    a { color:var(--accent); text-decoration:none; }
    a:hover { text-decoration:underline; }
    .summary { background:var(--card); border:1px solid var(--border); border-left:4px solid var(--accent); border-radius:8px; padding:16px; margin-bottom:24px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Night Crew — Morning Report</h1>
        <div class="sub">Shift <code>${escapeHtml(data.shift.id)}</code> &middot; Generated ${generated}</div>
      </div>
      <div>
        <span class="badge ${gateClass}">SonarQube Gate: ${escapeHtml(data.sonarGateStatus)}</span>
      </div>
    </header>

    <div class="summary">
      <strong>Executive Summary:</strong> ${escapeHtml(data.executiveSummary)}
    </div>

    <div class="grid">
      <div class="card"><div class="metric-label">Planned Tasks</div><div class="metric-val">${data.tasks.length}</div></div>
      <div class="card"><div class="metric-label">Completed &amp; Verified</div><div class="metric-val" style="color:var(--ok)">${completed.length}</div></div>
      <div class="card"><div class="metric-label">Failed / Rolled Back</div><div class="metric-val" style="color:var(--err)">${failed.length}</div></div>
      <div class="card"><div class="metric-label">Pending</div><div class="metric-val">${pending.length}</div></div>
      <div class="card"><div class="metric-label">Total Attempts</div><div class="metric-val">${totalAttempts}</div></div>
      <div class="card"><div class="metric-label">Crash Resumes</div><div class="metric-val">${data.shift.resumedCount}</div></div>
    </div>

    <h2>Shift Task Ledger</h2>
    <table>
      <thead>
        <tr>
          <th>Task</th>
          <th>File</th>
          <th>State</th>
          <th>Branch</th>
          <th>Commit / PR</th>
          <th>Priority</th>
          <th>Attempts</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
  </div>
</body>
</html>
`;
}

/**
 * Write both Markdown and HTML Morning Reports to disk.
 */
export function writeMorningReports(
  data: MorningReportData,
  markdownPath: string,
  htmlPath: string,
): { markdownPath: string; htmlPath: string } {
  mkdirSync(dirname(markdownPath), { recursive: true });
  mkdirSync(dirname(htmlPath), { recursive: true });
  writeFileSync(markdownPath, renderMorningReportMarkdown(data), "utf8");
  writeFileSync(htmlPath, renderMorningReportHtml(data), "utf8");
  return { markdownPath, htmlPath };
}
