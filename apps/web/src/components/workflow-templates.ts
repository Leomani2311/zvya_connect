import { Clock, Flame, Handshake, type LucideIcon, Repeat, Shuffle, Trophy } from "lucide-react";

/**
 * Ready-made workflow rules, built only from what the rule engine does today (triggers: a lead is
 * created, a lead moves to a stage; actions: share in turn, set priority, create a follow-up).
 * Stages and sources are matched by name in the workspace's own pipelines and sources; when none
 * matches, the person picks one before saving. Nothing is saved until they press Save.
 */
export type TemplateGroup = "respond" | "share" | "pipeline" | "after";
export const TEMPLATE_GROUPS: Array<{ key: TemplateGroup; label: string; icon: LucideIcon }> = [
  { key: "respond", label: "Respond fast", icon: Clock },
  { key: "share", label: "Share leads", icon: Shuffle },
  { key: "pipeline", label: "Move deals forward", icon: Handshake },
  { key: "after", label: "After the sale", icon: Trophy },
];

export type WorkflowTemplate = {
  key: string;
  group: TemplateGroup;
  name: string;
  summary: string;
  icon: LucideIcon;
  trigger: "LEAD_CREATED" | "LEAD_STAGE_CHANGED";
  /** Stage name patterns, for stage triggers. */
  stage?: RegExp;
  stageHint?: string;
  /** Source name patterns; a template with sources applies only to matching ones. */
  sources?: RegExp;
  sourceHint?: string;
  roundRobin?: boolean;
  priority?: "LOW" | "NORMAL" | "HIGH" | "URGENT";
  task?: { title: string; dueInHours: number };
};

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  { key: "call-15", group: "respond", icon: Clock, name: "Call every new enquiry within 15 minutes", summary: "The sooner you call, the likelier the lead picks up. Creates a call follow-up for the lead owner.", trigger: "LEAD_CREATED", task: { title: "Call the new enquiry", dueInHours: 0.25 } },
  { key: "ads-hot", group: "respond", icon: Flame, name: "Treat ad leads as hot", summary: "Leads you paid for get high priority and a call within 30 minutes.", trigger: "LEAD_CREATED", sources: /google|facebook|instagram|meta|ads?\b|linkedin ads|chatgpt/i, sourceHint: "your ad sources", priority: "HIGH", task: { title: "Call the ad lead", dueInHours: 0.5 } },
  { key: "web-same-day", group: "respond", icon: Clock, name: "Answer website enquiries the same day", summary: "A follow-up to reply within 4 hours to anyone who filled in your website form.", trigger: "LEAD_CREATED", sources: /web|site|form|landing/i, sourceHint: "your website source", task: { title: "Reply to the website enquiry", dueInHours: 4 } },
  { key: "whatsapp-hour", group: "respond", icon: Clock, name: "Reply to WhatsApp leads within an hour", summary: "People on WhatsApp expect quick answers: high priority and a follow-up due in an hour.", trigger: "LEAD_CREATED", sources: /whats ?app/i, sourceHint: "your WhatsApp source", priority: "HIGH", task: { title: "Reply on WhatsApp", dueInHours: 1 } },
  { key: "referral-vip", group: "respond", icon: Flame, name: "Give referrals VIP treatment", summary: "Referred leads convert best. Raise priority and call within 2 hours.", trigger: "LEAD_CREATED", sources: /referr|word of mouth|partner/i, sourceHint: "your referral source", priority: "HIGH", task: { title: "Call the referred lead and thank the referrer", dueInHours: 2 } },
  { key: "share-fair", group: "share", icon: Shuffle, name: "Share new leads fairly", summary: "Every new unassigned lead goes to the next person in turn, only to people on shift.", trigger: "LEAD_CREATED", roundRobin: true },
  { key: "front-desk", group: "share", icon: Shuffle, name: "Send walk-ins and calls to the front desk", summary: "Walk-in and phone leads are shared in turn among the people you choose, with a follow-up in an hour.", trigger: "LEAD_CREATED", sources: /walk|phone|call/i, sourceHint: "your walk-in and phone sources", roundRobin: true, task: { title: "Follow up with the walk-in or caller", dueInHours: 1 } },
  { key: "share-and-call", group: "share", icon: Shuffle, name: "Share leads and call straight away", summary: "Assign in turn, then give the new owner a call follow-up due in 30 minutes.", trigger: "LEAD_CREATED", roundRobin: true, task: { title: "Call the new lead", dueInHours: 0.5 } },
  { key: "proposal-chase", group: "pipeline", icon: Handshake, name: "Chase a proposal after 2 days", summary: "When a lead reaches the proposal or quote stage, a follow-up two days later.", trigger: "LEAD_STAGE_CHANGED", stage: /propos|quot|estimate|offer/i, stageHint: "your proposal or quote stage", task: { title: "Follow up on the proposal", dueInHours: 48 } },
  { key: "negotiation", group: "pipeline", icon: Flame, name: "Keep negotiations moving", summary: "Negotiation becomes urgent, with a call to the decision-maker within a day.", trigger: "LEAD_STAGE_CHANGED", stage: /negotiat/i, stageHint: "your negotiation stage", priority: "URGENT", task: { title: "Call the decision-maker", dueInHours: 24 } },
  { key: "meeting-confirm", group: "pipeline", icon: Clock, name: "Confirm booked meetings and visits", summary: "When a meeting, demo or visit is booked, a follow-up to confirm it the next day.", trigger: "LEAD_STAGE_CHANGED", stage: /book|schedul|appoint|meeting|demo|visit/i, stageHint: "your booked or scheduled stage", task: { title: "Confirm the booking", dueInHours: 24 } },
  { key: "no-show", group: "pipeline", icon: Repeat, name: "Rebook no-shows quickly", summary: "When someone misses their booking, high priority and a call within 2 hours to rebook.", trigger: "LEAD_STAGE_CHANGED", stage: /no.?show|missed/i, stageHint: "your no-show stage", priority: "HIGH", task: { title: "Call to rebook", dueInHours: 2 } },
  { key: "won-welcome", group: "after", icon: Trophy, name: "Welcome new customers and ask for a review", summary: "Three days after a deal is won, a follow-up for a welcome call and a review request.", trigger: "LEAD_STAGE_CHANGED", stage: /won|convert|closed.?won|customer|paid|enrol/i, stageHint: "your won stage", task: { title: "Welcome call and ask for a review", dueInHours: 72 } },
  { key: "won-upsell", group: "after", icon: Repeat, name: "Check in a month after the sale", summary: "A follow-up 30 days after a win to see how things are going and offer what's next.", trigger: "LEAD_STAGE_CHANGED", stage: /won|convert|closed.?won|customer|paid|enrol/i, stageHint: "your won stage", task: { title: "One-month check-in", dueInHours: 24 * 30 } },
  { key: "lost-revisit", group: "after", icon: Repeat, name: "Revisit lost leads after 30 days", summary: "Lost today isn't lost forever: low priority and a check-in a month later.", trigger: "LEAD_STAGE_CHANGED", stage: /lost|closed.?lost|not interested|dropped/i, stageHint: "your lost stage", priority: "LOW", task: { title: "Check back in with the lost lead", dueInHours: 24 * 30 } },
];

/** How a follow-up delay reads: "15 minutes", "2 hours", "3 days". */
export function dueText(hours: number) {
  if (hours < 1) return `${Math.round(hours * 60)} minutes`;
  if (hours < 48 || hours % 24) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${hours / 24} days`;
}
