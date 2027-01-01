"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api";

export type ModuleStatus = "ENABLED" | "DISABLED" | "REQUESTED";
export type WorkspaceModule = {
  key: string; name: string; description: string; category: string; icon: string | null;
  core: boolean; dependencies: string[]; availability: "AVAILABLE" | "COMING_SOON" | "RETIRED"; status: ModuleStatus;
  /** Whether the organisation's subscription includes it (always true without a subscription). */
  inPlan: boolean;
};
export type WorkspaceWorkflow = {
  id: string; kind: "AUTOMATION" | "AI_AGENT"; presetKey: string; name: string; description: string;
  moduleKey: string; status: "PENDING_APPROVAL" | "ACTIVE" | "DISMISSED" | "UNAVAILABLE"; approvedAt: string | null;
  definition: { forbidden?: string[]; capabilities?: string[] } | null;
};
export type Workspace = {
  templated: boolean;
  profile: null | {
    industryKey: string; categoryKey: string; businessSize: string; sizeOverridden: boolean; employeeCount: number | null; locationCount: number | null;
    template: { key: string; name: string }; templateVersion: { version: number }; createdAt: string;
    configuration: { dashboardWidgets?: Array<{ key: string; title?: string }> } | null;
  };
  modules: WorkspaceModule[];
  workflows: WorkspaceWorkflow[];
  /** Version of the uploaded logo, or null when there is none. */
  logoVersion?: number | null;
};

/** Fired after a module is switched, so the navigation and dashboard follow at once. */
export const WORKSPACE_CHANGED = "zyva:workspace";

/** The organisation's template profile, modules and presets; null while loading or unreadable. */
export function useWorkspace(organisationId: string | undefined) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  useEffect(() => {
    if (!organisationId) return;
    let live = true;
    const load = () => api<Workspace>(`/organisations/${organisationId}/workspace`).then((w) => { if (live) setWorkspace(w); }).catch(() => { if (live) setWorkspace(null); });
    void load();
    window.addEventListener(WORKSPACE_CHANGED, load);
    return () => { live = false; window.removeEventListener(WORKSPACE_CHANGED, load); };
  }, [organisationId]);
  return workspace;
}

/** Whether a module is on (switched on, and in the plan). Unknown while loading: treated as on, so nothing flickers away. */
export function moduleOn(workspace: Workspace | null, key: string) {
  if (!workspace) return true;
  const module = workspace.modules.find((m) => m.key === key);
  return module?.status === "ENABLED" && module.inPlan !== false;
}

/** Makes an organisation the active one in this browser. */
export function selectOrganisation(id: string) {
  localStorage.setItem("zyva_organisation", id);
  window.dispatchEvent(new CustomEvent("zyva:organisation", { detail: id }));
}
