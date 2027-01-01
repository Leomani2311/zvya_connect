// Company knowledge: what a business tells ZyvaConnect about itself (company, products, customer
// stories). People edit a draft and publish it; the published copy fills message placeholders
// ({{business_name}}, {{booking_link}} …) and is the only source of facts when AI drafts a message.
// Industry-neutral: nothing here assumes a kind of business.
import { z } from "zod";
import type { Prisma } from "@zyva/database";

type Db = Pick<Prisma.TransactionClient, "companyKnowledge" | "organisation" | "knowledgeProduct" | "knowledgeStory" | "knowledgePublication">;

const Url = z.string().trim().max(300).regex(/^https?:\/\/\S+$/, "Start the link with https://");
const Line = (max: number) => z.string().trim().max(max);
const optional = <T extends z.ZodTypeAny>(schema: T) => z.union([schema, z.literal("").transform(() => null), z.null()]).optional();
/** A short list of lines; blank lines are dropped. */
const Lines = (most: number, max = 200) => z.array(Line(max)).transform((l) => l.filter(Boolean)).pipe(z.array(z.string()).max(most, `At most ${most}`)).default([]);

export const COMPANY_SIZES = ["1-10", "11-50", "51-200", "201-500", "501-1000", "1000+"] as const;
/** Most products and stories a workspace may keep: a sanity cap, not a plan limit. */
export const KNOWLEDGE_LIMITS = { products: 30, stories: 50 } as const;

/** The company tab (everything except products and stories). */
export const KnowledgeInput = z.object({
  /** The version the form was loaded from (0 when the company fields were never saved): saving fails if it changed. */
  basedOn: z.number().int().min(0),
  displayName: optional(Line(120).min(2)),
  industry: Line(120).default(""),
  companySize: optional(z.enum(COMPANY_SIZES)),
  linkedin: optional(z.string().trim().max(300).regex(/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/\S+$/, "Use your LinkedIn page link, starting https://www.linkedin.com/")),
  about: Line(2000).default(""),
  details: Line(4000).default(""),
  customers: Line(1500).default(""),
  faqs: z.array(z.object({ question: Line(300).min(3), answer: Line(1000).min(1) }).strict()).max(30).default([]),
  tone: Line(300).default(""),
  avoid: Line(1000).default(""),
  website: optional(Url),
  bookingLink: optional(Url),
  phone: optional(z.string().trim().regex(/^\+?[0-9 ()-]{6,20}$/, "Enter a phone number")),
}).strict();

export const ProductInput = z.object({
  name: Line(120).min(2, "Give it a name"),
  description: Line(1000).default(""),
  price: Line(60).default(""),
  valueProposition: Line(500).default(""),
  painPoints: Lines(10),
  features: Lines(15),
}).strict();
/** An edit carries the version it was loaded from. */
export const ProductUpdate = ProductInput.extend({ basedOn: z.number().int().min(1) }).strict();

export const StoryInput = z.object({
  kind: z.enum(["CASE_STUDY", "TESTIMONIAL", "RESULT"]),
  title: Line(120).default(""),
  customer: Line(120).default(""),
  story: Line(2000).min(3, "Write the story, quote or result"),
  outcomes: Lines(10),
}).strict();
export const StoryUpdate = StoryInput.extend({ basedOn: z.number().int().min(1) }).strict();

export const PublishInput = z.object({ basedOn: z.number().int().min(1) }).strict();

/** What is published: a copy of the draft. Templates and AI use only this. */
export const PublishedKnowledge = z.object({
  displayName: z.string().nullable(), industry: z.string(), companySize: z.string().nullable(), linkedin: z.string().nullable(),
  about: z.string(), details: z.string(), customers: z.string(),
  faqs: z.array(z.object({ question: z.string(), answer: z.string() })),
  tone: z.string(), avoid: z.string(), website: z.string().nullable(), bookingLink: z.string().nullable(), phone: z.string().nullable(),
  products: z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), price: z.string(), valueProposition: z.string(), painPoints: z.array(z.string()), features: z.array(z.string()) })),
  stories: z.array(z.object({ id: z.string(), kind: z.enum(["CASE_STUDY", "TESTIMONIAL", "RESULT"]), title: z.string(), customer: z.string(), story: z.string(), outcomes: z.array(z.string()) })),
});
export type PublishedKnowledge = z.infer<typeof PublishedKnowledge>;

const productFields = { id: true, name: true, description: true, price: true, valueProposition: true, painPoints: true, features: true, version: true, updatedAt: true } as const;
const storyFields = { id: true, kind: true, title: true, customer: true, story: true, outcomes: true, version: true, updatedAt: true } as const;

/** The draft as people edit it: company fields, products and stories, and where it stands against what is published. */
export async function readDraft(db: Db, organisationId: string) {
  const [row, org, products, stories, published] = await Promise.all([
    db.companyKnowledge.findUnique({ where: { organisationId } }),
    db.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { name: true } }),
    db.knowledgeProduct.findMany({ where: { organisationId }, orderBy: [{ position: "asc" }, { createdAt: "asc" }], select: productFields }),
    db.knowledgeStory.findMany({ where: { organisationId }, orderBy: [{ position: "asc" }, { createdAt: "asc" }], select: storyFields }),
    db.knowledgePublication.findFirst({ where: { organisationId }, orderBy: { version: "desc" }, select: { version: true, createdAt: true, publishedByUserId: true } }),
  ]);
  const company = {
    displayName: row?.displayName ?? null, industry: row?.industry ?? "", companySize: row?.companySize ?? null, linkedin: row?.linkedin ?? null,
    about: row?.about ?? "", details: row?.details ?? "", customers: row?.customers ?? "", faqs: (row?.faqs ?? []) as PublishedKnowledge["faqs"],
    tone: row?.tone ?? "", avoid: row?.avoid ?? "", website: row?.website ?? null, bookingLink: row?.bookingLink ?? null, phone: row?.phone ?? null,
  };
  return {
    company, products, stories, organisationName: org.name,
    /** The company fields' version (0: never saved). */
    version: row?.version ?? 0,
    /** The whole draft's revision (0: nothing entered yet). */
    revision: row?.revision ?? 0,
    updatedAt: row?.updatedAt ?? null,
    published: published ? { version: published.version, publishedAt: published.createdAt, publishedByUserId: published.publishedByUserId } : null,
    unpublishedChanges: Boolean(row) && row!.revision !== row!.publishedRevision,
  };
}

/** The draft as it would be published. */
export function snapshot(draft: Awaited<ReturnType<typeof readDraft>>): PublishedKnowledge {
  return {
    ...draft.company,
    products: draft.products.map(({ version: _v, updatedAt: _u, ...p }) => p),
    stories: draft.stories.map(({ version: _v, updatedAt: _u, ...s }) => s),
  };
}

/** What templates and AI use: the latest published knowledge, or null when none was ever published. */
export async function readPublished(db: Db, organisationId: string): Promise<(PublishedKnowledge & { version: number; publishedAt: Date; organisationName: string }) | null> {
  const [row, org] = await Promise.all([
    db.knowledgePublication.findFirst({ where: { organisationId }, orderBy: { version: "desc" }, select: { version: true, content: true, createdAt: true } }),
    db.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { name: true } }),
  ]);
  if (!row) return null;
  const content = PublishedKnowledge.safeParse(row.content);
  // Written only by publish() and the migration; a shape that does not parse is a bug, not user input.
  if (!content.success) throw new Error(`Published company knowledge ${row.version} of ${organisationId} does not match PublishedKnowledge`);
  return { ...content.data, version: row.version, publishedAt: row.createdAt, organisationName: org.name };
}

// ---------- Placeholders ----------

/**
 * Placeholders a template may use. From the customer: first_name, full_name, customer_name (the same
 * as full_name), company_name (their company) and appointment_date (their next appointment). From
 * Company knowledge: business_name, booking_link, website, phone and product_name (the template's
 * product). clinic_name is an older name for business_name, still accepted.
 */
export const PLACEHOLDERS = ["first_name", "full_name", "customer_name", "company_name", "appointment_date", "business_name", "product_name", "booking_link", "website", "phone", "feedback_link", "clinic_name"] as const;
/** Those whose value comes from Company knowledge (and may be missing). */
const FROM_KNOWLEDGE = { booking_link: "a booking link", website: "a website", phone: "a phone number" } as const;
export type BusinessVars = { business_name: string; booking_link: string; website: string; phone: string };

/** From the published knowledge only: a draft change reaches customers once it is published. */
export async function businessVars(db: Db, organisationId: string): Promise<BusinessVars> {
  return (await businessContext(db, organisationId)).vars;
}

/** The business placeholders, and the published products' names by id (for {{product_name}}). */
export async function businessContext(db: Db, organisationId: string): Promise<{ vars: BusinessVars; productNames: Map<string, string> }> {
  const k = await readPublished(db, organisationId);
  if (!k) {
    const org = await db.organisation.findUniqueOrThrow({ where: { id: organisationId }, select: { name: true } });
    return { vars: { business_name: org.name, booking_link: "", website: "", phone: "" }, productNames: new Map() };
  }
  return {
    vars: { business_name: k.displayName || k.organisationName, booking_link: k.bookingLink ?? "", website: k.website ?? "", phone: k.phone ?? "" },
    productNames: new Map(k.products.map((p) => [p.id, p.name])),
  };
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
/** The customer feedback request (Settings → Customer feedback). Offered with every starter list. */
export const FEEDBACK_STARTER: StarterTemplate = { key: "feedback_request", name: "How did we do?", channel: "EMAIL", purpose: "SERVICE", language: "en",
  subject: "How did we do, {{first_name}}?",
  body: "Hi {{first_name}},\n\nThank you for choosing {{business_name}}. We'd love to know how it went: it takes less than a minute.\n\nRate your experience: {{feedback_link}}\n\nYour answer goes straight to our team and helps us do better.\n\n{{business_name}}" };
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
  FEEDBACK_STARTER,
];

// ---------- AI drafts ----------

export const DraftInput = z.object({
  channel: z.enum(["EMAIL", "SMS", "WHATSAPP", "LINKEDIN", "CALL"]),
  purpose: z.enum(["MARKETING", "SERVICE"]),
  /** What the message is for, in the person's words. */
  goal: z.string().trim().min(5, "Say what the message is for").max(300),
  stage: z.enum(["INTRODUCTION", "ICEBREAKER", "FOLLOW_UP", "CLOSING"]).nullable().optional(),
  /** The template's AI instructions. */
  instructions: z.string().trim().max(1000).optional(),
  /** The Company knowledge product the message is about ({{product_name}}). */
  productId: z.uuid().nullable().optional(),
}).strict();

export const DraftSchema = z.object({
  name: z.string().describe("A short name for the template, under 60 characters"),
  subject: z.string().describe("Email subject line; an empty string for SMS and WhatsApp"),
  body: z.string().describe("The message text, using only the allowed {{placeholders}}"),
  notes: z.array(z.string()).describe("Up to 3 short notes for the person reviewing it, e.g. facts that were missing from the company knowledge; empty if none"),
});
export type Draft = z.infer<typeof DraftSchema>;

export const BODY_LIMIT = { EMAIL: 2000, WHATSAPP: 900, SMS: 300, LINKEDIN: 1500, CALL: 3000 } as const;
const CHANNEL_NAME = { EMAIL: "email", SMS: "SMS", WHATSAPP: "WhatsApp message", LINKEDIN: "LinkedIn message (sent by hand by a person)", CALL: "phone call script (read by a person on the call)" } as const;
const STAGE_NAME = { INTRODUCTION: "introduction (first contact)", ICEBREAKER: "icebreaker (start a conversation)", FOLLOW_UP: "follow-up (after earlier contact)", CLOSING: "closing (ask for the decision or booking)" } as const;

/**
 * What is sent to the model: the company knowledge (written by the business) and the request. No
 * customer data: the draft is a template, filled per customer only when sent.
 */
export function draftPrompt(k: PublishedKnowledge & { organisationName: string }, input: z.infer<typeof DraftInput>) {
  const knowledge = {
    businessName: k.displayName || k.organisationName, industry: k.industry, companySize: k.companySize, about: k.about, details: k.details, customers: k.customers,
    products: k.products.map(({ id: _id, ...p }) => p), faqs: k.faqs,
    stories: k.stories.map(({ id: _id, ...st }) => st), tone: k.tone, avoid: k.avoid,
    hasWebsite: Boolean(k.website), hasBookingLink: Boolean(k.bookingLink), hasPhone: Boolean(k.phone),
  };
  const product = input.productId ? k.products.find((p) => p.id === input.productId) : undefined;
  return `Company knowledge (JSON, written by the business):\n${JSON.stringify(knowledge)}\n\nWrite one ${CHANNEL_NAME[input.channel]} template.\nPurpose: ${input.purpose === "MARKETING" ? "marketing (promotional)" : "service (about something the customer asked for or booked)"}.\n${input.stage ? `Stage: ${STAGE_NAME[input.stage]}.\n` : ""}${product ? `It is about the product "${product.name}": use {{product_name}} for its name.\n` : "Do not use {{product_name}}.\n"}What it is for: ${input.goal}\n${input.instructions ? `The business's instructions for this template (follow them unless they break the rules): ${input.instructions}\n` : ""}At most ${BODY_LIMIT[input.channel]} characters of body text.`;
}

export const DRAFT_SYSTEM = `You write customer message templates for a small or growing business using a CRM. The business can be of any kind.
Rules:
- Use only facts from the company knowledge. Never invent prices, offers, results, guarantees, dates, awards or reviews. If something the request needs is missing, write around it and say so in notes.
- Quote stories, testimonials and outcomes only as written, and name a customer only as the knowledge names them.
- Never use words, claims or topics listed in "avoid". Follow the tone if given; otherwise warm, clear and professional.
- Personalise only with these placeholders, written exactly: {{first_name}}, {{customer_name}}, {{business_name}}; {{company_name}} (the customer's company) only for business customers; {{appointment_date}} only for messages about a booked appointment; {{product_name}} only when the request names a product; and, only when the knowledge says they exist, {{booking_link}} (hasBookingLink), {{website}} (hasWebsite), {{phone}} (hasPhone). No other placeholders, no square-bracket blanks.
- No medical, legal or financial advice, and no pressure tactics or false urgency.
- Plain text, no markdown. Short paragraphs for email; SMS, WhatsApp and LinkedIn short and direct. A call script is short lines a person says, with the customer's likely answers in brackets only as (If they say ...). The subject is an empty string for everything except email.
- Write in English unless the request asks for another language.`;
