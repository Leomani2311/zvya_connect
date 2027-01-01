// Company knowledge: what a business tells ZyvaConnect about itself. It fills message placeholders
// ({{business_name}}, {{booking_link}} …) and is the only source of facts when AI drafts a message.
// Industry-neutral: nothing here assumes a kind of business.
import { z } from "zod";
import type { Prisma } from "@zyva/database";

type Db = Pick<Prisma.TransactionClient, "companyKnowledge" | "organisation">;

const Url = z.string().trim().max(300).regex(/^https?:\/\/\S+$/, "Start the link with https://");
const Line = (max: number) => z.string().trim().max(max);
const optional = <T extends z.ZodTypeAny>(schema: T) => z.union([schema, z.literal("").transform(() => null), z.null()]).optional();

export const KnowledgeInput = z.object({
  /** The version the form was loaded from (0 when there was none): saving fails if it changed. */
  basedOn: z.number().int().min(0),
  displayName: optional(Line(120).min(2)),
  about: Line(2000).default(""),
  customers: Line(1500).default(""),
  offers: z.array(z.object({ name: Line(120).min(2), description: Line(500).default(""), price: Line(60).default("") }).strict()).max(30).default([]),
  faqs: z.array(z.object({ question: Line(300).min(3), answer: Line(1000).min(1) }).strict()).max(30).default([]),
  proof: z.array(z.object({ text: Line(500).min(3) }).strict()).max(20).default([]),
  tone: Line(300).default(""),
  avoid: Line(1000).default(""),
  website: optional(Url),
  bookingLink: optional(Url),
  phone: optional(z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, "Enter a phone number")),
}).strict();

export type Knowledge = {
  displayName: string | null; about: string; customers: string; offers: Array<{ name: string; description: string; price: string }>;
  faqs: Array<{ question: string; answer: string }>; proof: Array<{ text: string }>; tone: string; avoid: string;
  website: string | null; bookingLink: string | null; phone: string | null; version: number; updatedAt: Date | null;
};

const EMPTY: Omit<Knowledge, "displayName"> = { about: "", customers: "", offers: [], faqs: [], proof: [], tone: "", avoid: "", website: null, bookingLink: null, phone: null, version: 0, updatedAt: null };

/** The organisation's knowledge (empty when never saved), with its name for the display name. */
export async function readKnowledge(db: Db, organisationId: string): Promise<Knowledge & { organisationName: string }> {
  const [row, org] = await Promise.all([
    db.companyKnowledge.findUnique({ where: { organisationId } }),
    db.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { name: true } }),
  ]);
  if (!row) return { ...EMPTY, displayName: null, organisationName: org.name };
  return {
    displayName: row.displayName, about: row.about, customers: row.customers,
    offers: row.offers as Knowledge["offers"], faqs: row.faqs as Knowledge["faqs"], proof: row.proof as Knowledge["proof"],
    tone: row.tone, avoid: row.avoid, website: row.website, bookingLink: row.bookingLink, phone: row.phone,
    version: row.version, updatedAt: row.updatedAt, organisationName: org.name,
  };
}

// ---------- Placeholders ----------

/** Placeholders a template may use. clinic_name is an older name for business_name, still accepted. */
export const PLACEHOLDERS = ["first_name", "full_name", "business_name", "booking_link", "website", "phone", "clinic_name"] as const;
/** Those whose value comes from Company knowledge (and may be missing). */
const FROM_KNOWLEDGE = { booking_link: "a booking link", website: "a website", phone: "a phone number" } as const;
export type BusinessVars = { business_name: string; booking_link: string; website: string; phone: string };

export async function businessVars(db: Db, organisationId: string): Promise<BusinessVars> {
  const k = await readKnowledge(db, organisationId);
  return { business_name: k.displayName || k.organisationName, booking_link: k.bookingLink ?? "", website: k.website ?? "", phone: k.phone ?? "" };
}

export const placeholdersIn = (...texts: Array<string | null | undefined>) =>
  [...new Set(texts.flatMap((t) => [...(t ?? "").matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]!)))];

/** Placeholders not allowed in templates. */
export const unknownPlaceholders = (...texts: Array<string | null | undefined>) =>
  placeholdersIn(...texts).filter((k) => !(PLACEHOLDERS as readonly string[]).includes(k));

/** What a template needs from Company knowledge that is not filled in, as "a booking link" etc. */
export function missingKnowledge(vars: BusinessVars, ...texts: Array<string | null | undefined>) {
  return placeholdersIn(...texts).filter((k): k is keyof typeof FROM_KNOWLEDGE => Object.hasOwn(FROM_KNOWLEDGE, k) && !vars[k as keyof BusinessVars]).map((k) => FROM_KNOWLEDGE[k]);
}

// ---------- Starter templates ----------

/** A message template that a business template offers (TemplateDefinition.messageTemplates). */
export const StarterTemplate = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{1,59}$/),
  name: z.string().trim().min(2).max(120),
  channel: z.enum(["EMAIL", "SMS", "WHATSAPP"]),
  purpose: z.enum(["MARKETING", "SERVICE"]),
  subject: z.string().trim().max(200).optional(),
  body: z.string().trim().min(5).max(4000),
  language: z.string().trim().min(2).max(10).default("en"),
}).strict().refine((t) => unknownPlaceholders(t.body, t.subject).length === 0, { message: `Use only these placeholders: ${PLACEHOLDERS.filter((p) => p !== "clinic_name").map((p) => `{{${p}}}`).join(", ")}`, path: ["body"] });
export type StarterTemplate = z.infer<typeof StarterTemplate>;

/** Used when the business template has none of its own: neutral, for any kind of business. */
export const DEFAULT_STARTERS: StarterTemplate[] = [
  { key: "welcome_enquiry", name: "Thanks for your enquiry", channel: "EMAIL", purpose: "SERVICE", language: "en",
    subject: "Thanks for getting in touch with {{business_name}}",
    body: "Hi {{first_name}},\n\nThanks for contacting {{business_name}}. We have your enquiry and someone from our team will get back to you shortly.\n\nIf it's easier, you can reply to this email or call us on {{phone}}.\n\n{{business_name}}" },
  { key: "follow_up", name: "Following up", channel: "EMAIL", purpose: "SERVICE", language: "en",
    subject: "Following up on your enquiry",
    body: "Hi {{first_name}},\n\nI wanted to follow up on your recent enquiry with {{business_name}}. Do you have any questions we can help with?\n\nYou can pick a time that suits you here: {{booking_link}}\n\n{{business_name}}" },
  { key: "booking_reminder", name: "Booking reminder", channel: "EMAIL", purpose: "SERVICE", language: "en",
    subject: "A reminder from {{business_name}}",
    body: "Hi {{first_name}},\n\nThis is a reminder of your upcoming booking with {{business_name}}. If you need to change it, reply to this email or call {{phone}}.\n\nSee you soon,\n{{business_name}}" },
  { key: "win_back", name: "We'd love to see you again", channel: "EMAIL", purpose: "MARKETING", language: "en",
    subject: "It's been a while, {{first_name}}",
    body: "Hi {{first_name}},\n\nIt's been a while since we last heard from you at {{business_name}}. If there's anything we can help with, we'd be glad to.\n\nBook a time here: {{booking_link}}\n\n{{business_name}}" },
];

// ---------- AI drafts ----------

export const DraftInput = z.object({
  channel: z.enum(["EMAIL", "SMS", "WHATSAPP"]),
  purpose: z.enum(["MARKETING", "SERVICE"]),
  /** What the message is for, in the person's words. */
  goal: z.string().trim().min(5, "Say what the message is for").max(300),
}).strict();

export const DraftSchema = z.object({
  name: z.string().describe("A short name for the template, under 60 characters"),
  subject: z.string().describe("Email subject line; an empty string for SMS and WhatsApp"),
  body: z.string().describe("The message text, using only the allowed {{placeholders}}"),
  notes: z.array(z.string()).describe("Up to 3 short notes for the person reviewing it, e.g. facts that were missing from the company knowledge; empty if none"),
});
export type Draft = z.infer<typeof DraftSchema>;

export const BODY_LIMIT = { EMAIL: 2000, WHATSAPP: 900, SMS: 300 } as const;

/**
 * What is sent to the model: the company knowledge (written by the business) and the request. No
 * customer data: the draft is a template, filled per customer only when sent.
 */
export function draftPrompt(k: Knowledge & { organisationName: string }, input: z.infer<typeof DraftInput>) {
  const knowledge = {
    businessName: k.displayName || k.organisationName, about: k.about, customers: k.customers, offers: k.offers, faqs: k.faqs,
    proof: k.proof, tone: k.tone, avoid: k.avoid, hasWebsite: Boolean(k.website), hasBookingLink: Boolean(k.bookingLink), hasPhone: Boolean(k.phone),
  };
  return `Company knowledge (JSON, written by the business):\n${JSON.stringify(knowledge)}\n\nWrite one ${input.channel === "EMAIL" ? "email" : input.channel === "SMS" ? "SMS" : "WhatsApp message"} template.\nPurpose: ${input.purpose === "MARKETING" ? "marketing (promotional)" : "service (about something the customer asked for or booked)"}.\nWhat it is for: ${input.goal}\nAt most ${BODY_LIMIT[input.channel]} characters of body text.`;
}

export const DRAFT_SYSTEM = `You write customer message templates for a small or growing business using a CRM. The business can be of any kind.
Rules:
- Use only facts from the company knowledge. Never invent prices, offers, results, guarantees, dates, awards or reviews. If something the request needs is missing, write around it and say so in notes.
- Never use words, claims or topics listed in "avoid". Follow the tone if given; otherwise warm, clear and professional.
- Personalise only with these placeholders, written exactly: {{first_name}}, {{business_name}}, and, only when the knowledge says they exist, {{booking_link}} (hasBookingLink), {{website}} (hasWebsite), {{phone}} (hasPhone). No other placeholders, no square-bracket blanks.
- No medical, legal or financial advice, and no pressure tactics or false urgency.
- Plain text, no markdown. Short paragraphs for email; SMS and WhatsApp short and direct. For SMS and WhatsApp the subject is an empty string.
- Write in English unless the request asks for another language.`;
