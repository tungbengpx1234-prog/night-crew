import type { Finding, FindingDetail, FindingSeverity, SonarPrVerdict } from "./types.js";

export interface SonarClientOptions {
  projectKey?: string;
  token?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** "file" groups issues per file (default); "issue" emits 1 atomic Finding per SonarQube issue. */
  granularity?: "file" | "issue";
}

interface SonarApiIssue {
  key: string;
  rule: string;
  severity: string;
  component: string;
  line?: number;
  message: string;
}

/** Remove trailing '/' characters without a backtracking-prone regular expression (Sonar S8786). */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function mapSonarSeverity(raw: string): FindingSeverity {
  const upper = raw.toUpperCase();
  if (upper === "BLOCKER") return "blocker";
  if (upper === "CRITICAL") return "critical";
  if (upper === "MAJOR") return "major";
  return "minor";
}

function buildAuthHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) {
    const encoded = Buffer.from(`${token}:`).toString("base64");
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

function extractRelativePath(component: string): string {
  const colonIdx = component.indexOf(":");
  return colonIdx >= 0 ? component.slice(colonIdx + 1) : component;
}

function slugify(value: string): string {
  let out = "";
  let prevDash = true;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    const isAlnum =
      (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9");
    if (isAlnum) {
      out += ch.toLowerCase();
      prevDash = false;
    } else if (!prevDash) {
      out += "-";
      prevDash = true;
    }
  }
  return out.endsWith("-") ? out.slice(0, -1) : out;
}

/**
 * Fetch open issues from SonarQube Cloud public Web API when SONAR_PROJECT_KEY is set.
 * Returns an empty array cleanly when running offline or without a configured project key.
 */
export async function fetchSonarFindings(options: SonarClientOptions): Promise<Finding[]> {
  if (!options.projectKey) {
    return [];
  }
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? "https://sonarcloud.io");
  const fetchFn = options.fetchImpl ?? fetch;
  const url = `${baseUrl}/api/issues/search?componentKeys=${encodeURIComponent(options.projectKey)}&resolved=false&ps=100`;

  try {
    const response = await fetchFn(url, { headers: buildAuthHeaders(options.token) });
    if (!response.ok) {
      return [];
    }
    const payload = (await response.json()) as { issues?: SonarApiIssue[] };
    const issues = payload.issues ?? [];

    if (options.granularity === "issue") {
      return issues.map((issue) => {
        const filePath = extractRelativePath(issue.component);
        const line = issue.line ?? 1;
        const detail: FindingDetail = {
          ruleId: issue.rule,
          line,
          message: issue.message,
          severity: mapSonarSeverity(issue.severity),
        };
        const ruleSlug = slugify(issue.rule.split(":").pop() ?? issue.rule);
        return {
          id: `sonar-${slugify(filePath)}-l${line}-${ruleSlug}`,
          source: "sonarqube",
          filePath,
          severity: detail.severity,
          summary: `SonarQube ${issue.rule} at ${filePath}:${line}`,
          details: [detail],
        };
      });
    }

    const grouped = new Map<string, FindingDetail[]>();
    for (const issue of issues) {
      const filePath = extractRelativePath(issue.component);
      const list = grouped.get(filePath) ?? [];
      list.push({
        ruleId: issue.rule,
        line: issue.line ?? 1,
        message: issue.message,
        severity: mapSonarSeverity(issue.severity),
      });
      grouped.set(filePath, list);
    }

    const findings: Finding[] = [];
    for (const [filePath, details] of grouped.entries()) {
      findings.push({
        id: `sonar-${slugify(filePath)}`,
        source: "sonarqube",
        filePath,
        severity: pickHighestSeverity(details),
        summary: `${details.length} open SonarQube issue(s) in ${filePath}`,
        details,
      });
    }
    return findings;
  } catch {
    return [];
  }
}

/**
 * Query exact open issue count on main for a repository-relative file (or whole project when omitted).
 */
export async function fetchSonarFileIssueCount(
  options: SonarClientOptions,
  repoRelFilePath?: string,
): Promise<number | null> {
  if (!options.projectKey) {
    return null;
  }
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? "https://sonarcloud.io");
  const fetchFn = options.fetchImpl ?? fetch;
  const componentKey = repoRelFilePath
    ? `${options.projectKey}:${repoRelFilePath}`
    : options.projectKey;
  const url = `${baseUrl}/api/issues/search?componentKeys=${encodeURIComponent(componentKey)}&resolved=false&ps=1`;

  try {
    const response = await fetchFn(url, { headers: buildAuthHeaders(options.token) });
    if (!response.ok) {
      return null;
    }
    const payload = (await response.json()) as { total?: number };
    return typeof payload.total === "number" ? payload.total : null;
  } catch {
    return null;
  }
}

/**
 * Query SonarQube Cloud quality gate status for the configured project (or a specific PR).
 */
export async function fetchSonarQualityGate(
  options: SonarClientOptions,
  prNumber?: number,
): Promise<"OK" | "ERROR" | "OFFLINE_SKIPPED"> {
  if (!options.projectKey) {
    return "OFFLINE_SKIPPED";
  }
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? "https://sonarcloud.io");
  const fetchFn = options.fetchImpl ?? fetch;
  const prParam = prNumber ? `&pullRequest=${encodeURIComponent(String(prNumber))}` : "";
  const url = `${baseUrl}/api/qualitygates/project_status?projectKey=${encodeURIComponent(options.projectKey)}${prParam}`;

  try {
    const response = await fetchFn(url, { headers: buildAuthHeaders(options.token) });
    if (!response.ok) {
      return "OFFLINE_SKIPPED";
    }
    const payload = (await response.json()) as { projectStatus?: { status?: string } };
    const status = payload.projectStatus?.status?.toUpperCase();
    if (status === "OK") return "OK";
    if (status === "ERROR") return "ERROR";
    return "OFFLINE_SKIPPED";
  } catch {
    return "OFFLINE_SKIPPED";
  }
}

/**
 * Fetch live SonarQube Cloud Pull Request analysis verdict (Quality Gate + new issues on PR).
 */
export async function fetchSonarPrStatus(
  options: SonarClientOptions,
  prNumber: number,
): Promise<SonarPrVerdict> {
  if (!options.projectKey) {
    return { status: "UNAVAILABLE", newIssues: 0, issueSummaries: [], commitSha: null };
  }
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? "https://sonarcloud.io");
  const fetchFn = options.fetchImpl ?? fetch;
  const headers = buildAuthHeaders(options.token);

  try {
    const listUrl = `${baseUrl}/api/project_pull_requests/list?project=${encodeURIComponent(options.projectKey)}`;
    const listRes = await fetchFn(listUrl, { headers });
    if (!listRes.ok) {
      return { status: "UNAVAILABLE", newIssues: 0, issueSummaries: [], commitSha: null };
    }
    const listJson = (await listRes.json()) as {
      pullRequests?: Array<{
        key?: string;
        commit?: { sha?: string };
        status?: { qualityGateStatus?: string };
      }>;
    };
    const prEntry = (listJson.pullRequests ?? []).find((p) => p.key === String(prNumber));
    if (!prEntry) {
      return { status: "PENDING", newIssues: 0, issueSummaries: [], commitSha: null };
    }

    const gateStatus = await fetchSonarQualityGate(options, prNumber);
    if (gateStatus === "OFFLINE_SKIPPED") {
      return {
        status: "PENDING",
        newIssues: 0,
        issueSummaries: [],
        commitSha: prEntry.commit?.sha ?? null,
      };
    }

    const issuesUrl = `${baseUrl}/api/issues/search?componentKeys=${encodeURIComponent(options.projectKey)}&pullRequest=${encodeURIComponent(String(prNumber))}&resolved=false&ps=50`;
    const issuesRes = await fetchFn(issuesUrl, { headers });
    let newIssues = 0;
    const issueSummaries: string[] = [];
    if (issuesRes.ok) {
      const issuesJson = (await issuesRes.json()) as { total?: number; issues?: SonarApiIssue[] };
      newIssues = issuesJson.total ?? (issuesJson.issues?.length ?? 0);
      for (const issue of issuesJson.issues ?? []) {
        const filePath = extractRelativePath(issue.component);
        issueSummaries.push(`${filePath}:${issue.line ?? 1} [${issue.rule}] ${issue.message}`);
      }
    }

    return {
      status: gateStatus,
      newIssues,
      issueSummaries,
      commitSha: prEntry.commit?.sha ?? null,
    };
  } catch {
    return { status: "UNAVAILABLE", newIssues: 0, issueSummaries: [], commitSha: null };
  }
}

export function pickHighestSeverity(details: FindingDetail[]): FindingSeverity {
  const rank: Record<FindingSeverity, number> = {
    blocker: 4,
    critical: 3,
    major: 2,
    minor: 1,
  };
  let best: FindingSeverity = "minor";
  for (const d of details) {
    if (rank[d.severity] > rank[best]) {
      best = d.severity;
    }
  }
  return best;
}
