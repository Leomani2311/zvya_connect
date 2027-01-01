// Message templates: what a template holds, the rules it must follow, and how it becomes the text a
// customer gets. WhatsApp, email and SMS templates are sent by ZyvaConnect; LinkedIn messages and
// call scripts are only filled in and copied by a person (LinkedIn does not allow automated messaging).
import { z } from "zod";
import type { ConsentChannel, TemplateChannel } from "@zyva/database";
import { PLACEHOLDERS, placeholdersIn, unknownPlaceholders } from "../knowledge/knowledge.js";

export const SENDABLE = ["WHATSAPP", "EMAIL", "SMS"] as const satisfies readonly ConsentChannel[];
export type SendableChannel = (typeof SENDABLE)[number];
export const isSendable = (channel: TemplateChannel): channel is SendableChannel => (SENDABLE as readonly string[]).includes(channel);

export const STAGES = ["INTRODUCTION", "ICEBREAKER", "FOLLOW_UP", "CLOSING"] as const;
export const CHANNELS = ["WHATSAPP", "EMAIL", "SMS", "LINKEDIN", "CALL"] as const;

const nullable = <T extends z.ZodTypeAny>(schema: T) => z.union([schema, z.literal("").transform(() => null), z.null()]).optional().transform((v) => v ?? null);

/** Everything a person edits in a template. A published template's unpublished edits are stored in this shape (MessageTemplate.draft). */
export const TemplateContent = z.object({
  name: z.string().trim().min(1, "Give the template a name").max(120),
  channel: z.enum(CHANNELS),
  purpose: z.enum(["MARKETING", "SERVICE"]),
  stage: nullable(z.enum(STAGES)),
  subject: nullable(z.string().trim().max(200)),
  body: z.string().trim().min(1, "Write the message").max(4000),
  richText: z.boolean().default(false),
  aiInstructions: z.string().trim().max(1000).default(""),
  productId: nullable(z.uuid()),
  providerTemplate: nullable(z.string().trim().max(120)),
  language: z.string().trim().min(2).max(10).default("en"),
}).strict();
export type TemplateContent = z.infer<typeof TemplateContent>;

export class TemplateRuleError extends Error {}

/**
 * Brings content in line with its channel and refuses what cannot work. `forPublish` adds what
 * sending needs (the provider's approved template for WhatsApp and SMS).
 */
export function checkContent(content: TemplateContent, forPublish: boolean): TemplateContent {
  const c = { ...content };
  if (c.channel !== "EMAIL") { c.subject = null; if (c.richText) throw new TemplateRuleError("Formatting is for email templates only"); }
  if (c.channel === "LINKEDIN" || c.channel === "CALL") c.providerTemplate = null;
  const unknown = unknownPlaceholders(c.body, c.subject);
  if (unknown.length) throw new TemplateRuleError(`Unknown placeholder ${unknown.map((u) => `{{${u}}}`).join(", ")}. Use ${PLACEHOLDERS.filter((p) => p !== "clinic_name").map((p) => `{{${p}}}`).join(", ")}`);
  if (!c.productId && placeholdersIn(c.body, c.subject).includes("product_name")) throw new TemplateRuleError("Choose the product that {{product_name}} names");
  if (forPublish && (c.channel === "WHATSAPP" || c.channel === "SMS") && !c.providerTemplate) throw new TemplateRuleError(c.channel === "WHATSAPP" ? "Add the approved WhatsApp template name" : "Add the DLT-approved MSG91 template ID");
  return c;
}

/** The editable content of a stored template: its unpublished edits, else its columns. */
export function contentOf(row: TemplateContent & { draft: unknown }): TemplateContent {
  if (row.draft) return TemplateContent.parse(row.draft);
  const { name, channel, purpose, stage, subject, body, richText, aiInstructions, productId, providerTemplate, language } = row;
  return { name, channel, purpose, stage, subject, body, richText, aiInstructions, productId, providerTemplate, language };
}

// ---------- Filling placeholders ----------

/** Fill {{placeholders}}; returns the text plus the values in order of appearance (for provider templates). */
export function render(text: string, vars: Record<string, string>, keepMissing = false) {
  const params: string[] = [];
  const out = text.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) => {
    const v = vars[key] ?? "";
    params.push(v);
    return !v && keepMissing ? match : v;
  });
  return { text: out, params };
}

/** What a template needs from the customer: the placeholders that may have no value for one of them. */
export function customerNeeds(...texts: Array<string | null | undefined>) {
  const used = placeholdersIn(...texts);
  return { company: used.includes("company_name"), appointment: used.includes("appointment_date"), feedback: used.includes("feedback_link") };
}

/** Why a customer cannot get this template, or null. */
export function customerMissing(needs: ReturnType<typeof customerNeeds>, vars: { company_name?: string; appointment_date?: string; feedback_link?: string }) {
  if (needs.feedback && !vars.feedback_link) return "A feedback template is sent automatically after a close, not by hand";
  if (needs.company && !vars.company_name) return "No company name for this customer";
  if (needs.appointment && !vars.appointment_date) return "No upcoming appointment for this customer";
  return null;
}

/** "Tue, 5 Jan, 4:30 pm" in the branch's (or organisation's) time zone. */
export function formatAppointment(startsAt: Date, timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone }).format(startsAt);
  } catch {
    return new Intl.DateTimeFormat("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }).format(startsAt);
  }
}

/** Values used for a preview without a real customer. */
export const SAMPLE_CUSTOMER = { fullName: "Asha Rao", companyName: "Rao Traders" } as const;

// ---------- Email formatting ----------
// A small markdown subset, written with the editor's toolbar: **bold**, _italic_, [text](https://…),
// lines starting "- " as a list, and blank lines between paragraphs. Everything is HTML-escaped
// first, so a template or a customer's name can never add markup of its own.

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,500})\)/g;
const URL = /https?:\/\/[^\s<>()]+/g;

/** Bold and italic outside links and bare URLs (so a_b_c in a link stays as it is). */
function inline(escaped: string) {
  const out: string[] = [];
  let last = 0;
  const spans = [...escaped.matchAll(new RegExp(`${LINK.source}|${URL.source}`, "g"))];
  const style = (t: string) => t
    .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(>])_(?=\S)([^_\n]*?\S)_(?=$|[\s.,;:!?)<])/g, "$1<em>$2</em>");
  for (const m of spans) {
    out.push(style(escaped.slice(last, m.index)));
    if (m[1] !== undefined) out.push(`<a href="${m[2]}">${style(m[1])}</a>`);
    else out.push(`<a href="${m[0]}">${m[0]}</a>`);
    last = m.index! + m[0].length;
  }
  out.push(style(escaped.slice(last)));
  return out.join("");
}

/** The HTML part of a rich-text email, from text whose placeholders are already filled. */
export function emailHtml(text: string) {
  const blocks = text.replace(/\r\n/g, "\n").split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const html = blocks.map((block) => {
    const lines = block.split("\n");
    if (lines.every((l) => /^\s*-\s+/.test(l))) return `<ul>${lines.map((l) => `<li>${inline(escapeHtml(l.replace(/^\s*-\s+/, "")))}</li>`).join("")}</ul>`;
    return `<p>${lines.map((l) => inline(escapeHtml(l))).join("<br>")}</p>`;
  }).join("\n");
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#202b45">${html}</div>`;
}

/** The plain-text part of a rich-text email: the marks removed, links written out. */
export function emailText(text: string) {
  return text
    .replace(LINK, "$1 ($2)")
    .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, "$1")
    .replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=$|[\s.,;:!?)])/gm, "$1$2");
}
