// Shared by the template list, the template editor and the customer page.
import type { ComponentType } from "react";
import { AtSign, Linkedin, Mail, MessageSquareText, Phone } from "lucide-react";
import { WhatsAppIcon } from "@/components/brand-icons";

export type TemplateChannel = "WHATSAPP" | "EMAIL" | "SMS" | "LINKEDIN" | "CALL";
export type TemplateStage = "INTRODUCTION" | "ICEBREAKER" | "FOLLOW_UP" | "CLOSING";
export type TemplateContent = {
  name: string; channel: TemplateChannel; purpose: "MARKETING" | "SERVICE"; stage: TemplateStage | null; subject: string | null; body: string;
  richText: boolean; aiInstructions: string; productId: string | null; providerTemplate: string | null; language: string;
};
export type Template = TemplateContent & {
  id: string; status: "DRAFT" | "PUBLISHED"; draft: TemplateContent | null; revision: number; publishedVersion: number; publishedAt: string | null;
  aiDrafted: boolean; updatedAt: string;
};
export type Preview = { subject: string | null; text: string; html: string | null; missing: string[]; customer: { id: string; fullName: string } | null; copyOnly: boolean };

export const CHANNELS: Record<TemplateChannel, { label: string; icon: ComponentType<{ size?: number | string }>; hint: string; limit: number }> = {
  WHATSAPP: { label: "WhatsApp", icon: WhatsAppIcon, hint: "Must match the template Meta approved, with placeholders in the same order. Up to 1,024 characters.", limit: 1024 },
  EMAIL: { label: "Email", icon: Mail, hint: "Sent from your verified address. Turn on formatting for bold, italic, links and lists.", limit: 4000 },
  SMS: { label: "SMS", icon: MessageSquareText, hint: "Must match the DLT-approved template. 160 characters make one SMS.", limit: 4000 },
  LINKEDIN: { label: "LinkedIn", icon: Linkedin, hint: "Copied and sent by you on LinkedIn: ZyvaConnect never messages on LinkedIn. Connection notes fit in 300 characters.", limit: 4000 },
  CALL: { label: "Call script", icon: Phone, hint: "What to say on a call, read by the person calling. Nothing is sent.", limit: 4000 },
};
export const SENDABLE: TemplateChannel[] = ["WHATSAPP", "EMAIL", "SMS"];
export const isSendable = (c: TemplateChannel) => SENDABLE.includes(c);

export const STAGES: Record<TemplateStage, string> = { INTRODUCTION: "Introduction", ICEBREAKER: "Icebreaker", FOLLOW_UP: "Follow-up", CLOSING: "Closing" };

export const VARIABLES: Array<{ key: string; label: string; from: "Customer" | "Your business" }> = [
  { key: "first_name", label: "First name", from: "Customer" },
  { key: "customer_name", label: "Full name", from: "Customer" },
  { key: "company_name", label: "Company", from: "Customer" },
  { key: "appointment_date", label: "Next appointment", from: "Customer" },
  { key: "business_name", label: "Your company name", from: "Your business" },
  { key: "product_name", label: "Product", from: "Your business" },
  { key: "booking_link", label: "Booking link", from: "Your business" },
  { key: "website", label: "Website", from: "Your business" },
  { key: "phone", label: "Phone", from: "Your business" },
];
export const VariableIcon = AtSign;

/** The content the editor shows: a published template's unpublished edits, else its own. */
export const editable = (t: Template): TemplateContent => t.draft ?? {
  name: t.name, channel: t.channel, purpose: t.purpose, stage: t.stage, subject: t.subject, body: t.body, richText: t.richText,
  aiInstructions: t.aiInstructions, productId: t.productId, providerTemplate: t.providerTemplate, language: t.language,
};

/** Draft, Published, or Published with unpublished changes. */
export function templateState(t: Template): { label: string; tone: "amber" | "green" | "blue" } {
  if (t.status === "DRAFT") return { label: "Draft", tone: "amber" };
  if (t.draft) return { label: `Published v${t.publishedVersion} · unpublished changes`, tone: "blue" };
  return { label: `Published v${t.publishedVersion}`, tone: "green" };
}

/**
 * Wraps the selection in a textarea with `before`/`after` (or inserts `placeholder` between them),
 * returning the new text and where the selection goes.
 */
export function wrapSelection(el: HTMLTextAreaElement | HTMLInputElement, before: string, after = "", placeholder = "") {
  const start = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? start;
  const picked = el.value.slice(start, end) || placeholder;
  const value = el.value.slice(0, start) + before + picked + after + el.value.slice(end);
  return { value, selStart: start + before.length, selEnd: start + before.length + picked.length };
}

/** Puts "- " at the start of each selected line (or the current one). */
export function bulletLines(el: HTMLTextAreaElement) {
  const v = el.value, start = el.selectionStart, end = el.selectionEnd;
  const lineStart = v.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = v.indexOf("\n", end) === -1 ? v.length : v.indexOf("\n", end);
  const block = v.slice(lineStart, lineEnd).split("\n").map((l) => (l.startsWith("- ") ? l : `- ${l}`)).join("\n");
  const value = v.slice(0, lineStart) + block + v.slice(lineEnd);
  return { value, selStart: lineStart, selEnd: lineStart + block.length };
}
