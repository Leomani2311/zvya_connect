import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Cashfree Payment Gateway (orders API). Keys come from the environment only and never leave the
 * server:
 *   CASHFREE_TEST_APP_ID, CASHFREE_TEST_SECRET_KEY  (sandbox)
 *   CASHFREE_LIVE_APP_ID, CASHFREE_LIVE_SECRET_KEY  (production)
 *   CASHFREE_API_VERSION   (x-api-version; default below)
 *   CASHFREE_NOTIFY_URL    (optional https webhook URL sent with each order; otherwise the one set
 *                           in the Cashfree dashboard is used)
 * Docs: https://www.cashfree.com/docs/api-reference/payments/latest/orders/create
 */
export type CashfreeMode = "TEST" | "LIVE";
export const CASHFREE_API_VERSION_DEFAULT = "2025-01-01";

export type CreateOrderInput = {
  orderId: string;
  amountRupees: string;
  customer: { id: string; phone: string; email: string; name: string };
  returnUrl: string;
  notifyUrl: string | null;
  expiresAt: Date;
  note: string;
  /** Sent as x-idempotency-key, so a retried create never makes a second order. */
  idempotencyKey: string;
};
export type CashfreeOrder = { cfOrderId: string; orderId: string; orderStatus: string; amountPaise: number; currency: string; paymentSessionId: string | null };

export type CreateRefundInput = { orderId: string; refundId: string; amountRupees: string; note: string; idempotencyKey: string };
/** refund_status: SUCCESS (money returned), CANCELLED or REJECTED (not returned), otherwise still in progress. */
export type CashfreeRefund = { cfRefundId: string; refundId: string; orderId: string; amountPaise: number; status: string; description: string | null };

export interface CashfreeClient {
  createOrder(mode: CashfreeMode, input: CreateOrderInput): Promise<CashfreeOrder>;
  getOrder(mode: CashfreeMode, orderId: string): Promise<CashfreeOrder>;
  /** POST /orders/{order_id}/refunds (docs: api-reference/payments/latest/refunds/create). */
  createRefund(mode: CashfreeMode, input: CreateRefundInput): Promise<CashfreeRefund>;
  /** GET /orders/{order_id}/refunds/{refund_id}. */
  getRefund(mode: CashfreeMode, orderId: string, refundId: string): Promise<CashfreeRefund>;
}

export class CashfreeError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) { super(message); }
}

function keys(mode: CashfreeMode, env: NodeJS.ProcessEnv = process.env) {
  const prefix = mode === "LIVE" ? "CASHFREE_LIVE_" : "CASHFREE_TEST_";
  const appId = env[`${prefix}APP_ID`];
  const secret = env[`${prefix}SECRET_KEY`];
  if (!appId || !secret) throw new CashfreeError(`Cashfree ${mode.toLowerCase()} keys are not set up`, 503, "not_configured");
  return { appId, secret };
}
export const cashfreeSecret = (mode: CashfreeMode, env: NodeJS.ProcessEnv = process.env) => {
  try { return keys(mode, env).secret; } catch { return null; }
};

/** Whole paise from Cashfree's rupee amount (a number with up to two decimals). */
export const rupeesToPaise = (amount: unknown) => Math.round(Number(amount) * 100);
export const paiseToRupees = (paise: number) => (paise / 100).toFixed(2);

function toOrder(body: Record<string, unknown>): CashfreeOrder {
  return {
    cfOrderId: String(body.cf_order_id ?? ""), orderId: String(body.order_id ?? ""), orderStatus: String(body.order_status ?? ""),
    amountPaise: rupeesToPaise(body.order_amount), currency: String(body.order_currency ?? ""),
    paymentSessionId: typeof body.payment_session_id === "string" ? body.payment_session_id : null,
  };
}

function toRefund(body: Record<string, unknown>): CashfreeRefund {
  return {
    cfRefundId: String(body.cf_refund_id ?? ""), refundId: String(body.refund_id ?? ""), orderId: String(body.order_id ?? ""),
    amountPaise: rupeesToPaise(body.refund_amount), status: String(body.refund_status ?? ""),
    description: typeof body.status_description === "string" ? body.status_description.slice(0, 300) : null,
  };
}

/** The real client: HTTPS to Cashfree, 15 s timeout. Error bodies are reduced to their code and message. */
export const httpCashfree: CashfreeClient = {
  async createOrder(mode, input) {
    const body = {
      order_id: input.orderId, order_amount: Number(input.amountRupees), order_currency: "INR",
      customer_details: { customer_id: input.customer.id, customer_phone: input.customer.phone, customer_email: input.customer.email, customer_name: input.customer.name },
      order_meta: { return_url: input.returnUrl, ...(input.notifyUrl ? { notify_url: input.notifyUrl } : {}) },
      order_expiry_time: input.expiresAt.toISOString(), order_note: input.note,
    };
    return toOrder(await request(mode, "POST", "/orders", body, input.idempotencyKey));
  },
  async getOrder(mode, orderId) {
    return toOrder(await request(mode, "GET", `/orders/${encodeURIComponent(orderId)}`));
  },
  async createRefund(mode, input) {
    const body = { refund_amount: Number(input.amountRupees), refund_id: input.refundId, refund_note: input.note, refund_speed: "STANDARD" };
    return toRefund(await request(mode, "POST", `/orders/${encodeURIComponent(input.orderId)}/refunds`, body, input.idempotencyKey));
  },
  async getRefund(mode, orderId, refundId) {
    return toRefund(await request(mode, "GET", `/orders/${encodeURIComponent(orderId)}/refunds/${encodeURIComponent(refundId)}`));
  },
};

async function request(mode: CashfreeMode, method: string, path: string, body?: unknown, idempotencyKey?: string) {
  const { appId, secret } = keys(mode);
  const base = mode === "LIVE" ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg";
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "x-client-id": appId, "x-client-secret": secret, "x-api-version": process.env.CASHFREE_API_VERSION || CASHFREE_API_VERSION_DEFAULT,
      accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...(idempotencyKey ? { "x-idempotency-key": idempotencyKey } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const json = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new CashfreeError(String(json.message ?? `Cashfree answered ${response.status}`).slice(0, 200), response.status, typeof json.code === "string" ? json.code : null);
  return json;
}

let current: CashfreeClient = httpCashfree;
/** The client in use (tests put a simulated one here). */
export const cashfree = () => current;
export function useCashfreeClient(client: CashfreeClient | null) { current = client ?? httpCashfree; }

/**
 * Cashfree's webhook signature: base64(HMAC-SHA256(timestamp + raw body, secret key)), compared in
 * constant time. The raw body must be exactly as received (re-serialised JSON would not match).
 */
export function webhookSignatureValid(rawBody: Buffer, timestamp: string, signature: string, secret: string) {
  const expected = createHmac("sha256", secret).update(timestamp).update(rawBody).digest();
  let given: Buffer;
  try { given = Buffer.from(signature, "base64"); } catch { return false; }
  return given.length === expected.length && timingSafeEqual(given, expected);
}
