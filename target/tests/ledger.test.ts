import { describe, expect, it } from "vitest";
import { applyTaxCents, calculateSubtotalCents, formatUsd } from "../src/currency.js";
import { canTransitionStatus, computeInvoiceTotalCents, type Invoice } from "../src/invoice.js";
import { computeBackoffMs, shouldRetryStatus } from "../src/retry.js";
import { countByStatus, formatLedgerCsv } from "../src/report.js";
import { parseWebhookEvent, signWebhookPayload, verifyWebhookSignature } from "../src/webhook.js";

describe("invoice-webhook-ledger", () => {
  it("calculates subtotal, tax, and USD formatting", () => {
    const subtotal = calculateSubtotalCents([
      { description: "Pro plan", unitCents: 2500, quantity: 2 },
      { description: "Zero qty", unitCents: 999, quantity: 0 },
    ]);
    expect(subtotal).toBe(5000);
    expect(applyTaxCents(subtotal, 10)).toBe(5500);
    expect(formatUsd(5500)).toBe("$55.00");
  });

  it("verifies HMAC webhook signatures and parses events", () => {
    const body = JSON.stringify({ id: "evt_1", type: "invoice.paid", payload: { amount: 5500 } });
    const sig = signWebhookPayload(body, "secret-key");
    expect(verifyWebhookSignature(body, sig, "secret-key")).toBe(true);
    expect(verifyWebhookSignature(body, "bad", "secret-key")).toBe(false);
    const evt = parseWebhookEvent(body);
    expect(evt.id).toBe("evt_1");
    expect(evt.type).toBe("invoice.paid");
  });

  it("computes exponential backoff and retryable HTTP status codes", () => {
    const policy = { baseDelayMs: 200, maxDelayMs: 2000, factor: 2 };
    expect(computeBackoffMs(1, policy)).toBe(200);
    expect(computeBackoffMs(3, policy)).toBe(800);
    expect(computeBackoffMs(10, policy)).toBe(2000);
    expect(shouldRetryStatus(429)).toBe(true);
    expect(shouldRetryStatus(503)).toBe(true);
    expect(shouldRetryStatus(400)).toBe(false);
  });

  it("validates invoice transitions and exports CSV/status summary", () => {
    const inv: Invoice = {
      id: "inv_100",
      customerId: "cus_1",
      items: [{ description: "Seat", unitCents: 1000, quantity: 3 }],
      taxRatePercent: 0,
      status: "issued",
    };
    expect(computeInvoiceTotalCents(inv)).toBe(3000);
    expect(canTransitionStatus("draft", "issued")).toBe(true);
    expect(canTransitionStatus("paid", "draft")).toBe(false);
    expect(formatLedgerCsv([inv])).toContain("inv_100,cus_1,issued,$30.00");
    expect(countByStatus([inv])).toEqual({ issued: 1 });
  });
});
