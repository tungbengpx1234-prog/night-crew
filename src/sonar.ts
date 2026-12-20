import type { Finding, FindingDetail, FindingSeverity } from "./types.js";

export interface SonarClientOptions {
  projectKey?: string;
  token?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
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
      const slug = filePath.replaceAll(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
      findings.push({
        id: `sonar-${slug}`,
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
 * Query SonarQube Cloud quality gate status for the configured project.
 */
export async function fetchSonarQualityGate(
  options: SonarClientOptions,
): Promise<"OK" | "ERROR" | "OFFLINE_SKIPPED"> {
  if (!options.projectKey) {
    return "OFFLINE_SKIPPED";
  }
  const baseUrl = stripTrailingSlashes(options.baseUrl ?? "https://sonarcloud.io");
  const fetchFn = options.fetchImpl ?? fetch;
  const url = `${baseUrl}/api/qualitygates/project_status?projectKey=${encodeURIComponent(options.projectKey)}`;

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
