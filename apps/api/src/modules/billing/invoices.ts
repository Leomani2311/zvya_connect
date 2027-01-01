// GST tax invoices (Sprint 6). One invoice per applied payment, issued in the payment's own
// transaction, numbered per financial year with no gaps, and never changed afterwards.
import { BadRequestException } from "@nestjs/common";
import { prisma, type Prisma } from "@zyva/database";
import { z } from "zod";
import type { ChangeBasis, OrderLine } from "./orders.js";

type Tx = Prisma.TransactionClient;

/** GST state and union territory codes (the first two digits of a GSTIN). */
export const GST_STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana",
  "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland",
  "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal", "20": "Jharkhand",
  "21": "Odisha", "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra", "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry",
  "35": "Andaman and Nicobar Islands", "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory",
};

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** A well-formed GSTIN with a correct check character (the last one). */
export function gstinValid(gstin: string) {
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GSTIN_CHARS.indexOf(gstin[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === gstin[14];
}

const State = z.string().refine((c) => Object.hasOwn(GST_STATES, c), "Choose a state");
const Gstin = z.string().trim().toUpperCase().refine(gstinValid, "Enter a valid 15-character GSTIN");
const Address = {
  legalName: z.string().trim().min(2, "Enter the legal name").max(200),
  addressLine1: z.string().trim().min(3, "Enter the address").max(200),
  addressLine2: z.string().trim().max(200).optional().transform((v) => v || undefined),
  city: z.string().trim().min(2, "Enter the city").max(100),
  stateCode: State,
  postalCode: z.string().trim().regex(/^[1-9][0-9]{5}$/, "Enter a 6-digit PIN code"),
};
const gstinMatchesState = (d: { gstin?: string | null; stateCode: string }) => !d.gstin || d.gstin.slice(0, 2) === d.stateCode;

/** Zyva's details as the supplier (PlatformSetting `billing.seller`), set by super admins. */
export const SELLER_KEY = "billing.seller";
export const Seller = z.object({
  ...Address,
  gstin: Gstin,
  /** Services accounting code printed on each line (6 digits, starting 99). */
  sac: z.string().trim().regex(/^99[0-9]{4}$/, "Enter the 6-digit SAC (it starts with 99)"),
  /** Starts the invoice numbers; a change applies from the next financial year's series. */
  invoicePrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,4}$/, "Use 1 to 4 letters or digits"),
  /** Starts the credit note numbers (own series). Optional: see creditNotePrefix(). */
  creditNotePrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,4}$/, "Use 1 to 4 letters or digits").optional().or(z.literal("").transform(() => undefined)),
  email: z.string().trim().email().max(200).optional().transform((v) => v || undefined),
}).strict().refine(gstinMatchesState, { message: "The GSTIN must start with the state's code", path: ["gstin"] })
  .refine((d) => creditNotePrefix(d) !== d.invoicePrefix, { message: "Credit notes need a prefix other than the invoices'", path: ["creditNotePrefix"] });
/** The credit note prefix: as set, or the invoice prefix with CN (ZC → ZCCN), or CN. */
export const creditNotePrefix = (d: { invoicePrefix: string; creditNotePrefix?: string }) =>
  d.creditNotePrefix ?? (d.invoicePrefix.length <= 2 ? `${d.invoicePrefix}CN` : "CN");
export type SellerDetails = z.infer<typeof Seller>;

/** An organisation's own details (optional, on Plan & billing). */
export const BillingProfileInput = z.object({
  ...Address,
  gstin: Gstin.optional().nullable().or(z.literal("").transform(() => null)),
}).strict().refine(gstinMatchesState, { message: "The GSTIN must start with the state's code", path: ["gstin"] });

/** The seller's details when complete; null when invoices cannot be issued yet. */
export async function readSeller(db: Pick<Tx, "platformSetting"> = prisma): Promise<SellerDetails | null> {
  const row = await db.platformSetting.findUnique({ where: { key: SELLER_KEY } });
  const parsed = Seller.safeParse(row?.value);
  return parsed.success ? parsed.data : null;
}

/** The Indian financial year (April to March) of a moment, in India's time zone: "2026-27". */
export function financialYear(at: Date) {
  const ist = new Date(at.getTime() + 330 * 60_000);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

const day = (d: Date | string) => new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });

type Order = Prisma.PaymentOrderGetPayload<object>;

/**
 * Issues the invoice for an applied payment, in the caller's transaction (system context). Returns
 * null, issuing nothing, when the seller's details are not complete or it already has one. The
 * amounts are the order's; GST is split CGST + SGST within the seller's state and IGST across.
 */
export async function issueInvoice(tx: Tx, order: Order, now = new Date()) {
  if (await tx.invoice.findUnique({ where: { paymentOrderId: order.id }, select: { id: true } })) return null;
  const seller = await readSeller(tx);
  if (!seller) return null;
  const [profile, organisation] = await Promise.all([
    tx.billingProfile.findUnique({ where: { organisationId: order.organisationId } }),
    tx.organisation.findUniqueOrThrow({ where: { id: order.organisationId }, select: { name: true } }),
  ]);
  // Place of supply: the customer's state when known, otherwise the supplier's.
  const place = profile?.stateCode ?? seller.stateCode;
  const taxSplit = place === seller.stateCode ? "CGST_SGST" : "IGST";
  const cgst = taxSplit === "CGST_SGST" ? Math.floor(order.gstPaise / 2) : 0;
  const sgst = taxSplit === "CGST_SGST" ? order.gstPaise - cgst : 0;

  const lines = order.lines as unknown as OrderLine[];
  const period = order.interval === "MONTHLY" ? "monthly" : "yearly";
  const invoiceLines = order.purpose === "CHANGE"
    ? [{ description: `Upgrade to ${lines.map((l) => `${l.name}${l.quantity > 1 ? ` × ${l.quantity}` : ""}`).join(", ")}: difference for ${Math.round((order.basis as unknown as ChangeBasis).share * 100)}% of the period to ${day((order.basis as unknown as ChangeBasis).periodEnd)}`, sac: seller.sac, quantity: 1, taxablePaise: order.netPaise }]
    : lines.map((l) => ({ description: `${l.name}, ${period} subscription`, sac: seller.sac, quantity: l.quantity, taxablePaise: l.netPaise }));

  // The year's counter, locked until this transaction ends: numbers are consecutive, with no gaps.
  const year = financialYear(now);
  const [next] = await tx.$queryRaw<Array<{ lastNumber: number; prefix: string }>>`
    INSERT INTO "InvoiceSequence" ("financialYear", "prefix", "lastNumber", "updatedAt") VALUES (${year}, ${seller.invoicePrefix}, 1, ${now})
    ON CONFLICT ("financialYear") DO UPDATE SET "lastNumber" = "InvoiceSequence"."lastNumber" + 1, "updatedAt" = ${now}
    RETURNING "lastNumber", "prefix"`;
  const number = `${next!.prefix}/${year.slice(2)}/${String(next!.lastNumber).padStart(5, "0")}`;
  if (number.length > 16) throw new BadRequestException("This year's invoice numbers have run out of room: contact engineering");

  return tx.invoice.create({ data: {
    organisationId: order.organisationId, paymentOrderId: order.id, number, financialYear: year, sequence: next!.lastNumber, issuedAt: now,
    seller: { legalName: seller.legalName, gstin: seller.gstin, addressLine1: seller.addressLine1, addressLine2: seller.addressLine2 ?? null, city: seller.city, stateCode: seller.stateCode, state: GST_STATES[seller.stateCode], postalCode: seller.postalCode, email: seller.email ?? null },
    buyer: profile
      ? { legalName: profile.legalName, gstin: profile.gstin, addressLine1: profile.addressLine1, addressLine2: profile.addressLine2, city: profile.city, stateCode: profile.stateCode, state: GST_STATES[profile.stateCode] ?? null, postalCode: profile.postalCode }
      : { legalName: organisation.name, gstin: null, addressLine1: null, addressLine2: null, city: null, stateCode: null, state: null, postalCode: null },
    placeOfSupply: place, taxSplit, lines: invoiceLines,
    taxablePaise: order.netPaise, cgstPaise: cgst, sgstPaise: sgst, igstPaise: taxSplit === "IGST" ? order.gstPaise : 0,
    totalPaise: order.totalPaise, gstRateBasisPoints: order.gstRateBasisPoints,
  } });
}

/** An invoice as shown to its organisation or an admin (with the payment's method and reference). */
export const invoiceView = (i: Prisma.InvoiceGetPayload<{ include: { paymentOrder: { select: { orderId: true; method: true; reference: true; paidAt: true; interval: true } } } }>) => ({
  kind: "invoice" as const,
  id: i.id, number: i.number, issuedAt: i.issuedAt, financialYear: i.financialYear,
  seller: i.seller, buyer: i.buyer, placeOfSupply: i.placeOfSupply, placeOfSupplyName: GST_STATES[i.placeOfSupply] ?? null, taxSplit: i.taxSplit,
  lines: i.lines, taxablePaise: i.taxablePaise, cgstPaise: i.cgstPaise, sgstPaise: i.sgstPaise, igstPaise: i.igstPaise, totalPaise: i.totalPaise,
  gstRateBasisPoints: i.gstRateBasisPoints, currency: i.currency,
  payment: { orderId: i.paymentOrder.orderId, method: i.paymentOrder.method, reference: i.paymentOrder.reference, paidAt: i.paymentOrder.paidAt },
});
