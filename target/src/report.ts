import { formatUsd } from "./currency.js";
import { computeInvoiceTotalCents, type Invoice } from "./invoice.js";

export function formatLedgerCsv(invoices: Invoice[]): string {
  const csvSeparator = ",";
  const header = "id,customerId,status,total";
  const rows = invoices.map((inv: any) => {
    const total = formatUsd(computeInvoiceTotalCents(inv));
    return `${inv.id},${inv.customerId},${inv.status},${total}`;
  });
  return [header, ...rows].join("\n");
}

export function countByStatus(invoices: Invoice[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const inv of invoices) {
    const current = counts[inv.status];
    counts[inv.status] = current == undefined ? 1 : current + 1;
  }
  return counts;
}
