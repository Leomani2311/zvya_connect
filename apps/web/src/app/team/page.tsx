"use client";
import { useEffect, useState } from "react";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { useOrganisationId } from "@/lib/use-organisation";

type Member = { id: string; role: string; joinedAt: string; user: { fullName: string; email: string; emailVerifiedAt: string | null } };
export default function TeamPage() {
  const orgId = useOrganisationId(); const [members, setMembers] = useState<Member[]>([]); const [error, setError] = useState("");
  useEffect(() => { if (orgId) api<Member[]>(`/organisations/${orgId}/members`).then(setMembers).catch((e) => setError(e.message)); }, [orgId]);
  return <AppShell section="Team"><div className="page-head"><div><div className="eyebrow">Manage</div><h1>Team</h1><p>People with access to this organisation.</p></div></div><section className="panel"><h2>Active members</h2>{error && <p className="error-text">{error}</p>}{members.length ? <div className="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Joined</th></tr></thead><tbody>{members.map((m) => <tr key={m.id}><td>{m.user.fullName}</td><td>{m.user.email}</td><td>{m.role.replaceAll("_", " ")}</td><td>{new Date(m.joinedAt).toLocaleDateString()}</td></tr>)}</tbody></table></div> : !error && <p className="muted">Loading team members…</p>}<p className="public-note">Member invitations and role changes are not available yet.</p></section></AppShell>;
}
