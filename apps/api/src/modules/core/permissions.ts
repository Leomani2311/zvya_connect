import type { MembershipRole } from "@zyva/database";

/**
 * Everything a role can be allowed to do. Built-in roles map to fixed sets below; organisations can
 * define custom roles (the Role table) as any combination of these keys. Viewing records needs no
 * permission: every active member can read their organisation's data.
 */
export const PERMISSIONS = {
  "records.write": { group: "Records", label: "Create and edit records", description: "Add and update customers, leads, follow-ups, appointments and notes" },
  "customers.delete": { group: "Records", label: "Delete customers", description: "Permanently remove customer records" },
  "customers.import": { group: "Records", label: "Import customers", description: "Upload customer lists from CSV" },
  "customers.export": { group: "Records", label: "Export customers", description: "Download the customer list as CSV" },
  "customers.merge": { group: "Records", label: "Merge duplicates", description: "Combine duplicate customer records" },
  "prospects.manage": { group: "Marketing", label: "Prospect for new business", description: "Search Google Maps, manage prospect lists and turn prospects into leads" },
  "campaigns.manage": { group: "Marketing", label: "Run campaigns", description: "Send campaigns and manage message templates" },
  "reports.insights": { group: "Insights", label: "Generate AI insights", description: "Ask for AI summaries of report data" },
  "reports.spend": { group: "Insights", label: "Enter marketing spend", description: "Record spend per lead source for cost reports" },
  "settings.manage": { group: "Administration", label: "Manage workspace settings", description: "Branches, pipelines, stages, fields, lead sources, automation and organisation details" },
  "integrations.manage": { group: "Administration", label: "Manage integrations", description: "Messaging channels, API keys and webhooks" },
  "audit.view": { group: "Administration", label: "View audit log", description: "See who changed what and when" },
  "team.manage": { group: "Administration", label: "Manage team", description: "Invite, edit and remove members; manage categories and shifts" },
  "billing.manage": { group: "Administration", label: "Manage subscription and billing", description: "See the plan, usage and renewal; change plan and pay" },
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const PERMISSION_KEYS = Object.keys(PERMISSIONS) as Permission[];
export const isPermission = (value: string): value is Permission => Object.hasOwn(PERMISSIONS, value);

export type BuiltInRole = Exclude<MembershipRole, "CUSTOM">;

/** Built-in roles. These sets reproduce the role checks the API had before custom roles existed. */
export const BUILT_IN_ROLES: Record<BuiltInRole, { label: string; permissions: readonly Permission[] }> = {
  OWNER: { label: "Owner", permissions: PERMISSION_KEYS },
  ADMIN: { label: "Admin", permissions: PERMISSION_KEYS },
  MARKETING_MANAGER: { label: "Marketing manager", permissions: ["records.write", "customers.import", "prospects.manage", "campaigns.manage", "reports.insights", "reports.spend"] },
  SALES_MANAGER: { label: "Sales manager", permissions: ["records.write", "prospects.manage", "reports.insights"] },
  SUPPORT_EXECUTIVE: { label: "Support executive", permissions: ["records.write"] },
  ANALYST: { label: "Analyst", permissions: ["customers.export", "reports.insights"] },
};

/** The permissions a membership grants: from its built-in role, or from its custom role. */
export function permissionsFor(role: MembershipRole, customRolePermissions?: readonly string[] | null): Permission[] {
  if (role === "CUSTOM") return (customRolePermissions ?? []).filter(isPermission);
  return [...BUILT_IN_ROLES[role].permissions];
}
