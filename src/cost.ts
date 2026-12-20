import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Exact OpenAI gpt-5.4-mini pricing (USD per 1M tokens):
 * - Uncached input: $0.75 / 1M
 * - Cached input:   $0.075 / 1M
 * - Output:         $4.50 / 1M
 */
export const GPT_54_MINI_PRICING = {
  inputPerMillionUsd: 0.75,
  cachedInputPerMillionUsd: 0.075,
  outputPerMillionUsd: 4.5,
} as const;

export interface TokenUsageRecord {
  timestamp: string;
  taskId: string;
  phase: "fix" | "repair" | "report";
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface CostLedgerState {
  maxBudgetUsd: number;
  totalInputTokens: number;
  totalCachedInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  records: TokenUsageRecord[];
}

export function estimateGpt54MiniUsd(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): number {
  const safeCached = Math.max(0, Math.min(cachedInputTokens, inputTokens));
  const uncachedInput = Math.max(0, inputTokens - safeCached);
  const cost =
    (uncachedInput / 1_000_000) * GPT_54_MINI_PRICING.inputPerMillionUsd +
    (safeCached / 1_000_000) * GPT_54_MINI_PRICING.cachedInputPerMillionUsd +
    (Math.max(0, outputTokens) / 1_000_000) * GPT_54_MINI_PRICING.outputPerMillionUsd;
  return Number(cost.toFixed(6));
}

export interface ParsedTirionUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
}

/**
 * Parse token usage & USD cost from a Tirion JSONL transcript's session_usage event.
 * Uses the higher of Tirion's reported estimated_usd_micros or our conservative gpt-5.4-mini formula.
 */
export function parseTirionUsageFromJsonl(transcriptPath: string): ParsedTirionUsage {
  if (!existsSync(transcriptPath)) {
    return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 };
  }
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reportedUsd = 0;

  const content = readFileSync(transcriptPath, "utf8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as {
        type?: string;
        data?: {
          cost?: {
            input_tokens?: number;
            cached_input_tokens?: number;
            output_tokens?: number;
            estimated_usd_micros?: number;
          };
        };
      };
      if (obj.type === "session_usage" && obj.data?.cost) {
        const c = obj.data.cost;
        inputTokens = typeof c.input_tokens === "number" ? c.input_tokens : inputTokens;
        cachedInputTokens =
          typeof c.cached_input_tokens === "number" ? c.cached_input_tokens : cachedInputTokens;
        outputTokens = typeof c.output_tokens === "number" ? c.output_tokens : outputTokens;
        if (typeof c.estimated_usd_micros === "number" && c.estimated_usd_micros > 0) {
          reportedUsd = c.estimated_usd_micros / 1_000_000;
        }
      }
    } catch {
      // Ignore partial JSONL lines
    }
  }

  const formulaUsd = estimateGpt54MiniUsd(inputTokens, cachedInputTokens, outputTokens);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    costUsd: Number(Math.max(reportedUsd, formulaUsd).toFixed(6)),
  };
}

/**
 * Persistent hard budget guard stored at <runDir>/cost-ledger.json.
 * Halts paid model invocations before total spend can exceed maxBudgetUsd (default $1.40).
 */
export class CostGuard {
  private readonly ledgerPath: string;
  private state: CostLedgerState;

  constructor(runDir: string, maxBudgetUsd = 1.4) {
    this.ledgerPath = join(runDir, "cost-ledger.json");
    this.state = this.load(maxBudgetUsd);
  }

  private load(maxBudgetUsd: number): CostLedgerState {
    if (existsSync(this.ledgerPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.ledgerPath, "utf8")) as Partial<CostLedgerState>;
        return {
          maxBudgetUsd,
          totalInputTokens: parsed.totalInputTokens ?? 0,
          totalCachedInputTokens: parsed.totalCachedInputTokens ?? 0,
          totalOutputTokens: parsed.totalOutputTokens ?? 0,
          totalCostUsd: parsed.totalCostUsd ?? 0,
          records: Array.isArray(parsed.records) ? parsed.records : [],
        };
      } catch {
        // Fall through to fresh ledger
      }
    }
    return {
      maxBudgetUsd,
      totalInputTokens: 0,
      totalCachedInputTokens: 0,
      totalOutputTokens: 0,
      totalCostUsd: 0,
      records: [],
    };
  }

  private save(): void {
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    writeFileSync(this.ledgerPath, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
  }

  getSummary(): CostLedgerState {
    return { ...this.state, records: [...this.state.records] };
  }

  remainingBudgetUsd(): number {
    return Math.max(0, Number((this.state.maxBudgetUsd - this.state.totalCostUsd).toFixed(6)));
  }

  /**
   * Returns true only when total spend + estimated next call reserve stays strictly under maxBudgetUsd.
   */
  canSpend(reserveUsd = 0.05): boolean {
    return this.state.totalCostUsd + reserveUsd <= this.state.maxBudgetUsd;
  }

  recordUsage(record: Omit<TokenUsageRecord, "timestamp">): CostLedgerState {
    const full: TokenUsageRecord = {
      ...record,
      timestamp: new Date().toISOString(),
    };
    this.state.totalInputTokens += full.inputTokens;
    this.state.totalCachedInputTokens += full.cachedInputTokens;
    this.state.totalOutputTokens += full.outputTokens;
    this.state.totalCostUsd = Number((this.state.totalCostUsd + full.costUsd).toFixed(6));
    this.state.records.push(full);
    this.save();
    return this.getSummary();
  }
}
