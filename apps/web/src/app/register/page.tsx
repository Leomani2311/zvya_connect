"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { FormEvent, useState } from "react";
import { ArrowRight } from "lucide-react";
import { api } from "@/lib/api";
import { AuthAside } from "@/components/auth-aside";

export default function RegisterPage() {
  const router = useRouter();
  const [form, setForm] = useState({ fullName: "", email: "", password: "", organisationName: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      const result = await api<{ developmentEmailBypass?: boolean }>("/auth/register", { method: "POST", body: JSON.stringify(form) });
      router.push(result.developmentEmailBypass ? "/login?created=1&verified=1" : "/login?created=1");
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to create account"); }
    finally { setBusy(false); }
  }
  return <main className="login-screen"><AuthAside title={<>Make every customer relationship <em>count</em>.</>} text="Start with a calmer way to capture enquiries, coordinate follow-ups, and understand your growth." points={["Set up in minutes", "Invite your team when you are ready", "Your data stays in your organisation"]} />
    <section className="login-main"><div className="login-card"><div className="eyebrow">Get started</div><h2>Create your workspace</h2><p>Set up your organisation and invite your team when you're ready.</p>
      <form onSubmit={submit}>
        <div className="field"><label htmlFor="fullName">Your name</label><input id="fullName" required maxLength={180} value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} /></div>
        <div className="field"><label htmlFor="organisation">Organisation name</label><input id="organisation" required minLength={2} maxLength={180} value={form.organisationName} onChange={(e) => setForm({ ...form, organisationName: e.target.value })} placeholder="e.g. Greenview Dental" /></div>
        <div className="field"><label htmlFor="email">Work email</label><input id="email" type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
        <div className="field"><label htmlFor="password">Password</label><input id="password" type="password" required minLength={12} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></div>
        {error && <div className="form-message" role="alert">{error}</div>}
        <button className="button wide" disabled={busy}>{busy ? "Creating workspace…" : <>Create workspace <ArrowRight size={15} /></>}</button>
      </form>
      <div className="login-foot">Already have an account? <Link href="/login" style={{ color: "var(--brand-blue)", fontWeight: 700, textDecoration: "none" }}>Sign in</Link><br /><br />You are responsible for collecting appropriate permission to store customer contact data.</div>
    </div></section></main>;
}
