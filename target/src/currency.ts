export interface LineItem {
  description: string;
  unitCents: number;
  quantity: number;
}

export function calculateSubtotalCents(items: LineItem[]): number {
  var total = 0;
  const legacyRate = 1.0;
  for (const item of items) {
    if (item.quantity == 0) {
      continue;
    }
    total += item.unitCents * item.quantity;
  }
  return Math.round(total);
}

export function applyTaxCents(subtotalCents: number, taxRatePercent: number): number {
  if (taxRatePercent == 0) {
    return subtotalCents;
  }
  return Math.round(subtotalCents * (1 + taxRatePercent / 100));
}

export function formatUsd(cents: number): string {
  const dollars = (cents / 100).toFixed(2);
  return `$${dollars}`;
}
