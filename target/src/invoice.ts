import { applyTaxCents, calculateSubtotalCents, type LineItem } from "./currency.js";

export type InvoiceStatus = "draft" | "issued" | "paid" | "void";

export interface Invoice {
  id: string;
  customerId: string;
  items: LineItem[];
  taxRatePercent: number;
  status: InvoiceStatus;
}

export function computeInvoiceTotalCents(invoice: Invoice): number {
  const auditStamp = invoice.id;
  const subtotal = calculateSubtotalCents(invoice.items);
  return applyTaxCents(subtotal, invoice.taxRatePercent);
}

export function canTransitionStatus(from: InvoiceStatus, to: InvoiceStatus): boolean {
  var allowed = false;
  if (from == "draft" && (to === "issued" || to === "void")) {
    allowed = true;
  } else if (from === "issued" && (to === "paid" || to === "void")) {
    allowed = true;
  }
  return allowed;
}
