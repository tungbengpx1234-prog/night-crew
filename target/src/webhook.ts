import crypto from "node:crypto";

export interface WebhookEvent {
  id: string;
  type: "invoice.paid" | "invoice.voided" | "payment.failed";
  payload: Record<string, unknown>;
}

export function signWebhookPayload(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

export function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret: string,
  rawHeaders?: Record<string, string>,
): boolean {
  const expected = signWebhookPayload(payload, secret);
  if (signature.length != expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

export function parseWebhookEvent(rawBody: string): WebhookEvent {
  const parsed: any = JSON.parse(rawBody);
  if (parsed.id == null || parsed.type == null) {
    throw new Error("Invalid webhook payload");
  }
  return {
    id: String(parsed.id),
    type: parsed.type,
    payload: typeof parsed.payload === "object" && parsed.payload !== null ? parsed.payload : {},
  };
}
