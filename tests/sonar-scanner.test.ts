import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEslintJson, scanTargetLocally, scoreFinding } from "../src/scanner.js";
import { fetchSonarFindings, fetchSonarQualityGate } from "../src/sonar.js";

describe("SonarQube client & local scanner", () => {
  it("returns empty findings and OFFLINE_SKIPPED when SONAR_PROJECT_KEY is unset", async () => {
    expect(await fetchSonarFindings({})).toEqual([]);
    expect(await fetchSonarQualityGate({})).toBe("OFFLINE_SKIPPED");
  });

  it("parses SonarQube Cloud issues and quality gate from Web API", async () => {
    const mockFetch: typeof fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/api/issues/search")) {
        return new Response(
          JSON.stringify({
            issues: [
              {
                key: "AX1",
                rule: "typescript:S1440",
                severity: "CRITICAL",
                component: "org_proj:src/app.ts",
                line: 12,
                message: "Use === instead of ==",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ projectStatus: { status: "OK" } }), { status: 200 });
    }) as typeof fetch;

    const findings = await fetchSonarFindings({
      projectKey: "org_proj",
      token: "dummy",
      fetchImpl: mockFetch,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.filePath).toBe("src/app.ts");
    expect(findings[0]?.severity).toBe("critical");

    const gate = await fetchSonarQualityGate({ projectKey: "org_proj", fetchImpl: mockFetch });
    expect(gate).toBe("OK");
  });

  it("handles SonarQube API errors gracefully", async () => {
    const errFetch: typeof fetch = (async () => new Response("err", { status: 500 })) as typeof fetch;
    expect(await fetchSonarFindings({ projectKey: "p", fetchImpl: errFetch })).toEqual([]);
    expect(await fetchSonarQualityGate({ projectKey: "p", fetchImpl: errFetch })).toBe("OFFLINE_SKIPPED");
  });

  it("parses ESLint JSON and scores findings deterministically", () => {
    const raw = JSON.stringify([
      {
        filePath: "/repo/target/src/a.ts",
        messages: [
          { ruleId: "no-var", severity: 2, message: "Unexpected var", line: 4 },
          { ruleId: "eqeqeq", severity: 2, message: "Expected ===", line: 8 },
        ],
      },
    ]);
    const findings = parseEslintJson(raw, "/repo/target");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.filePath).toBe("src/a.ts");
    const scored = scoreFinding(findings[0]!);
    expect(scored.score).toBeGreaterThan(30);
    expect(scored.rationale).toContain("eqeqeq");
  });

  it("scans the bundled target/ TypeScript service and detects real lint findings", async () => {
    const targetDir = resolve(process.cwd(), "target");
    const findings = await scanTargetLocally(targetDir);
    expect(findings.length).toBeGreaterThanOrEqual(3);
  });
});
