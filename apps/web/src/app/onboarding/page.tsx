"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Bot, Check, CheckCircle2, HeartPulse, Loader2, Lock, LogOut, RotateCcw, Sparkles, UsersRound, Zap } from "lucide-react";
import { api } from "@/lib/api";
import { selectOrganisation } from "@/lib/workspace";
import { CatalogIcon } from "@/components/catalog-icon";

// ---------- Types (from GET /onboarding/catalog and POST /onboarding/recommendation) ----------

type Size = "MICRO" | "SMALL" | "MEDIUM" | "LARGE" | "ENTERPRISE";
type Category = { key: string; name: string; description: string | null; icon: string | null; template: { key: string; name: string; tailored: boolean } | null };
type Industry = { key: string; name: string; description: string | null; icon: string | null; categories: Category[] };
type SizeProfile = { size: Size; label: string; minEmployees: number; maxEmployees: number | null; recommendations: { automationLevel?: string; aiAgentCapacity?: number } };
type Catalogue = { industries: Industry[]; sizes: SizeProfile[] };
type RecModule = { key: string; name: string; description: string; icon: string | null; core: boolean; dependencies: string[]; availability: string; tier: "required" | "recommended" | "optional"; available: boolean; selectedByDefault: boolean };
type Recommendation = {
  template: { key: string; name: string; version: number };
  recommendation: {
    size: Size; computedSize: Size; sizeOverridden: boolean; sizeLabel: string; automationLevel: string; aiAgentCapacity: number;
    modules: RecModule[];
    workflows: Array<{ key: string; name: string; description: string; module: string; available: boolean }>;
    aiAgents: Array<{ key: string; name: string; description: string; forbidden: string[]; available: boolean }>;
    roles: Array<{ key: string; name: string; description: string }>;
    settings: { country: string; currency: string; timezone: string; pipelineStages: Array<{ key: string; name: string }>; leadSources: string[]; recordNotice?: string };
  };
};
type Details = { name?: string; phone?: string; country?: string; timezone?: string; addressLine?: string; city?: string; region?: string; postalCode?: string };
type Answers = {
  industryKey?: string; categoryKey?: string;
  sizing?: { employeeCount?: number; locationCount?: number; sizeOverride?: Size | null };
  modules?: string[]; workflows?: string[]; aiAgents?: string[]; details?: Details;
};
type Me = { organisations: Array<{ organisation: { id: string; name: string } }>; onboarding: { id: string } | null; platformAccess?: unknown };

const STEPS = [
  { key: "industry", label: "Industry" },
  { key: "category", label: "Business" },
  { key: "size", label: "Size" },
  { key: "template", label: "Template" },
  { key: "modules", label: "Modules" },
  { key: "automation", label: "Automation" },
  { key: "details", label: "Details" },
  { key: "review", label: "Review" },
] as const;
type StepKey = typeof STEPS[number]["key"];

const FORBIDDEN_LABELS: Record<string, string> = {
  clinical_advice: "give clinical advice", diagnosis: "diagnose", prescribing: "prescribe",
  send_without_approval: "send anything without approval", delete_records: "delete records", change_consent: "change consent",
};

const validTimeZone = (tz?: string) => { if (!tz) return false; try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } };
const PHONE = /^[+0-9 ()-]*$/;
const range = (s: SizeProfile) => s.maxEmployees ? `${s.minEmployees}–${s.maxEmployees}` : `${s.minEmployees}+`;

/** Only what the server accepts while answers are still being typed. */
function draftOf(a: Answers): Answers {
  const d = a.details ?? {};
  const details: Details = {};
  for (const [k, v] of Object.entries(d) as Array<[keyof Details, string | undefined]>) if (v?.trim()) details[k] = v.trim();
  if (details.name && details.name.length < 2) delete details.name;
  if (details.phone && !PHONE.test(details.phone)) delete details.phone;
  if (details.country && !/^[A-Z]{2}$/.test(details.country)) delete details.country;
  if (details.timezone && !validTimeZone(details.timezone)) delete details.timezone;
  const sizing = a.sizing && Object.fromEntries(Object.entries(a.sizing).filter(([, v]) => v !== undefined && v !== null && !(typeof v === "number" && (!Number.isInteger(v) || v < 1))));
  return { ...a, sizing, details: Object.keys(details).length ? details : undefined };
}

/** Modules a selection needs, following dependencies. */
function withDependencies(keys: Iterable<string>, modules: RecModule[]) {
  const out = new Set(keys);
  const queue = [...out];
  while (queue.length) {
    const key = queue.shift();
    for (const dep of modules.find((m) => m.key === key)?.dependencies ?? []) if (!out.has(dep)) { out.add(dep); queue.push(dep); }
  }
  return out;
}
/** Modules that would stop working if `key` were switched off. */
function dependants(key: string, selected: Set<string>, modules: RecModule[]) {
  const out = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of modules) if (selected.has(m.key) && !out.has(m.key) && m.dependencies.some((d) => d === key || out.has(d))) { out.add(m.key); grew = true; }
  }
  return out;
}

export default function OnboardingPage() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [answers, setAnswers] = useState<Answers>({});
  const [step, setStep] = useState<StepKey>("industry");
  const [sessionId, setSessionId] = useState("");
  const [rec, setRec] = useState<Recommendation | null>(null);
  const [recError, setRecError] = useState("");
  const [save, setSave] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ id: string; name: string } | null>(null);
  const dirty = useRef(false);
  const pending = useRef<Promise<unknown> | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  // Load the user, the catalogue and any saved progress.
  useEffect(() => {
    Promise.all([api<Me>("/auth/me"), api<Catalogue>("/onboarding/catalog"), api<{ session: { id: string; step: StepKey; data: Answers } | null }>("/onboarding/session")])
      .then(([user, cat, saved]) => {
        if (user.platformAccess) { router.replace("/dashboard"); return; }
        setMe(user); setCatalogue(cat);
        if (saved.session) {
          setSessionId(saved.session.id); setAnswers(saved.session.data ?? {});
          setStep(STEPS.some((s) => s.key === saved.session!.step) ? saved.session.step : "industry");
          setSave("saved");
        }
      })
      .catch(() => router.replace("/login"));
  }, [router]);

  const persist = useCallback(async (nextStep: StepKey, data: Answers) => {
    setSave("saving");
    const run = api<{ session: { id: string } }>("/onboarding/session", { method: "PUT", body: JSON.stringify({ step: nextStep, data: draftOf(data) }) })
      .then((r) => { setSessionId(r.session.id); setSave("saved"); return r.session.id; })
      .catch((e) => { setSave("error"); throw e; });
    pending.current = run.catch(() => undefined);
    return run;
  }, []);

  // Autosave shortly after each change.
  useEffect(() => {
    if (!dirty.current) return;
    const timer = setTimeout(() => { dirty.current = false; void persist(step, answers).catch(() => undefined); }, 600);
    return () => clearTimeout(timer);
  }, [answers, step, persist]);

  const update = useCallback((change: (a: Answers) => Answers) => { dirty.current = true; setAnswers(change); }, []);
  const go = useCallback((next: StepKey) => {
    dirty.current = true; setStep(next); setError(""); setNote("");
    requestAnimationFrame(() => { window.scrollTo({ top: 0 }); heading.current?.focus(); });
  }, []);

  const industry = catalogue?.industries.find((i) => i.key === answers.industryKey);
  const category = industry?.categories.find((c) => c.key === answers.categoryKey);
  const sizing = answers.sizing ?? {};
  const sizingValid = Number.isInteger(sizing.employeeCount) && sizing.employeeCount! >= 1 && Number.isInteger(sizing.locationCount) && sizing.locationCount! >= 1;

  // The recommendation follows the category and size.
  useEffect(() => {
    if (!answers.categoryKey || !sizingValid) { setRec(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      api<Recommendation>("/onboarding/recommendation", { method: "POST", body: JSON.stringify({ categoryKey: answers.categoryKey, sizing: { employeeCount: sizing.employeeCount, locationCount: sizing.locationCount, sizeOverride: sizing.sizeOverride ?? null } }) })
        .then((r) => { if (live) { setRec(r); setRecError(""); } })
        .catch((e) => { if (live) setRecError(e instanceof Error ? e.message : "Could not load the recommendation"); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [answers.categoryKey, sizing.employeeCount, sizing.locationCount, sizing.sizeOverride, sizingValid]);

  // First time a recommendation is seen, start from it.
  useEffect(() => {
    if (!rec) return;
    setAnswers((a) => {
      const r = rec.recommendation;
      let next = a;
      if (!a.modules) {
        const modules = [...withDependencies(r.modules.filter((m) => m.selectedByDefault).map((m) => m.key), r.modules)];
        next = { ...next, modules, workflows: a.workflows ?? r.workflows.filter((w) => modules.includes(w.module) && w.available).map((w) => w.key), aiAgents: a.aiAgents ?? [] };
      }
      if (!a.details?.country || !a.details?.timezone) {
        const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        next = { ...next, details: { ...next.details, country: next.details?.country || r.settings.country, timezone: next.details?.timezone || (validTimeZone(browserTz) ? browserTz : r.settings.timezone) } };
      }
      if (next !== a) dirty.current = true;
      return next;
    });
  }, [rec]);

  const selected = useMemo(() => {
    const required = rec?.recommendation.modules.filter((m) => m.tier === "required").map((m) => m.key) ?? [];
    return new Set([...required, ...(answers.modules ?? [])]);
  }, [rec, answers.modules]);

  const moduleErrors = useMemo(() => {
    if (!rec) return [];
    const mods = rec.recommendation.modules;
    return mods.filter((m) => selected.has(m.key)).flatMap((m) => m.dependencies.filter((d) => !selected.has(d)).map((d) => `${m.name} needs ${mods.find((x) => x.key === d)?.name ?? d}`));
  }, [rec, selected]);

  const details = answers.details ?? {};
  const detailErrors = {
    name: (details.name?.trim().length ?? 0) < 2 ? "Enter your organisation's name" : "",
    phone: details.phone && !PHONE.test(details.phone) ? "Use digits, spaces, +, ( ) or -" : "",
    country: !/^[A-Z]{2}$/.test(details.country ?? "") ? "Use a two-letter country code, such as IN" : "",
    timezone: !validTimeZone(details.timezone) ? "Choose a valid time zone" : "",
  };

  const canContinue: Record<StepKey, boolean> = {
    industry: Boolean(industry), category: Boolean(category), size: sizingValid, template: Boolean(rec),
    modules: Boolean(rec) && moduleErrors.length === 0, automation: true, details: !Object.values(detailErrors).some(Boolean), review: confirmed,
  };
  const index = STEPS.findIndex((s) => s.key === step);
  const next = () => { const n = STEPS[index + 1]; if (n && canContinue[step]) go(n.key); };
  const back = () => { const p = STEPS[index - 1]; if (p) go(p.key); };
  const furthest = (() => { let i = 0; while (i < STEPS.length - 1 && canContinue[STEPS[i]!.key]) i++; return i; })();

  function toggleModule(m: RecModule) {
    if (!rec || m.tier === "required") return;
    const mods = rec.recommendation.modules;
    update((a) => {
      const current = new Set(a.modules ?? []);
      if (selected.has(m.key)) {
        const also = dependants(m.key, selected, mods);
        current.delete(m.key); also.forEach((k) => current.delete(k));
        setNote(also.size ? `Also switched off ${[...also].map((k) => mods.find((x) => x.key === k)?.name).join(", ")}, which needs ${m.name}.` : "");
        const keep = new Set([...current, ...mods.filter((x) => x.tier === "required").map((x) => x.key)]);
        return { ...a, modules: [...current], workflows: (a.workflows ?? []).filter((w) => keep.has(rec.recommendation.workflows.find((x) => x.key === w)?.module ?? "")) };
      }
      const added = [...withDependencies([m.key], mods)].filter((k) => !selected.has(k) && k !== m.key);
      setNote(added.length ? `Also switched on ${added.map((k) => mods.find((x) => x.key === k)?.name).join(", ")}, which ${m.name} needs.` : "");
      return { ...a, modules: [...withDependencies([...current, m.key], mods)] };
    });
  }

  function toggleIn(list: "workflows" | "aiAgents", key: string) {
    update((a) => { const s = new Set(a[list] ?? []); if (s.has(key)) s.delete(key); else s.add(key); return { ...a, [list]: [...s] }; });
  }

  async function startOver() {
    if (!window.confirm("Start over? Your answers so far will be cleared.")) return;
    await api("/onboarding/session", { method: "DELETE" }).catch(() => undefined);
    dirty.current = false; setAnswers({}); setRec(null); setSessionId(""); setSave("idle"); setConfirmed(false); go("industry"); dirty.current = false;
  }

  async function create() {
    if (!confirmed || creating) return;
    setCreating(true); setError("");
    try {
      dirty.current = false;
      await pending.current;
      const id = await persist("review", answers);
      const result = await api<{ organisation: { id: string; name: string } }>("/onboarding/complete", { method: "POST", body: JSON.stringify({ sessionId: id || sessionId, confirmed: true }) });
      selectOrganisation(result.organisation.id);
      setCreated(result.organisation);
      window.scrollTo({ top: 0 });
    } catch (e) { setError(e instanceof Error ? e.message : "Could not create your workspace"); }
    finally { setCreating(false); }
  }

  async function signOut() {
    await api("/auth/logout", { method: "POST" }).catch(() => undefined);
    localStorage.removeItem("zyva_organisation"); router.replace("/login");
  }

  if (!catalogue || !me) return <main className="onb"><div className="onb-loading" role="status"><Loader2 className="spin" size={22} /> Loading your setup…</div></main>;

  const hasWorkspace = me.organisations.length > 0;
  const r = rec?.recommendation;
  const sizeName = (s?: Size) => catalogue.sizes.find((x) => x.size === s)?.label ?? s ?? "";
  const moduleName = (k: string) => r?.modules.find((m) => m.key === k)?.name ?? k;

  if (created) return <Activated organisation={created} rec={rec} answers={answers} selected={selected} onOpen={() => router.push("/dashboard")} />;

  return <main className="onb">
    <header className="onb-top">
      <div className="onb-brand"><span className="brand-mark"><HeartPulse size={16} /></span><span>zyva connect</span></div>
      <div className="onb-save" aria-live="polite">{save === "saving" ? <><Loader2 className="spin" size={13} /> Saving</> : save === "saved" ? <><Check size={13} /> Saved</> : save === "error" ? <span className="onb-save-error">Not saved, retrying on your next change</span> : null}</div>
      {hasWorkspace ? <Link className="onb-exit" href="/dashboard"><ArrowLeft size={14} /> Back to workspace</Link> : <button className="onb-exit" onClick={() => void signOut()}><LogOut size={14} /> Sign out</button>}
    </header>

    <nav className="onb-progress" aria-label="Setup progress">
      <div className="onb-bar"><span style={{ width: `${((index + 1) / STEPS.length) * 100}%` }} /></div>
      <ol>{STEPS.map((s, i) => <li key={s.key}>
        <button type="button" className={`onb-dot ${i === index ? "current" : i < index ? "done" : ""}`} aria-current={i === index ? "step" : undefined} disabled={i > furthest} onClick={() => go(s.key)}>
          <span className="onb-dot-mark">{i < index ? <Check size={11} /> : i + 1}</span><span className="onb-dot-label">{s.label}</span>
        </button></li>)}</ol>
      <div className="onb-step-count">Step {index + 1} of {STEPS.length} · {STEPS[index]!.label}</div>
    </nav>

    <section className="onb-card">
      {step === "industry" && <>
        <StepHead ref={heading} eyebrow="Let's set up your workspace" title="What industry are you in?" text="We'll tailor your workspace to how businesses like yours work. You can change modules any time." />
        <div className="onb-grid">{catalogue.industries.map((i) => <button key={i.key} type="button" className={`onb-option ${answers.industryKey === i.key ? "selected" : ""}`} aria-pressed={answers.industryKey === i.key}
          onClick={() => { update((a) => a.industryKey === i.key ? a : { ...a, industryKey: i.key, categoryKey: undefined, modules: undefined, workflows: undefined, aiAgents: undefined }); go("category"); }}>
          <span className="onb-option-icon"><CatalogIcon name={i.icon} /></span><span className="onb-option-text"><strong>{i.name}</strong>{i.description && <small>{i.description}</small>}</span>
        </button>)}</div>
      </>}

      {step === "category" && industry && <>
        <StepHead ref={heading} eyebrow={industry.name} title="Which best describes your business?" text="Pick the closest match. It decides your starting template." />
        <div className="onb-list">{industry.categories.map((c) => <button key={c.key} type="button" className={`onb-option row ${answers.categoryKey === c.key ? "selected" : ""}`} aria-pressed={answers.categoryKey === c.key}
          onClick={() => { update((a) => a.categoryKey === c.key ? a : { ...a, categoryKey: c.key, modules: undefined, workflows: undefined, aiAgents: undefined }); go("size"); }}>
          <span className="onb-option-text"><strong>{c.name}</strong>{c.description && <small>{c.description}</small>}</span>
          {c.template?.tailored && <span className="badge blue"><Sparkles size={11} /> Tailored template</span>}
        </button>)}</div>
      </>}

      {step === "size" && <>
        <StepHead ref={heading} eyebrow={category?.name ?? "Your business"} title="How big is your team?" text="Size shapes the automation, roles and AI capacity we suggest. It never affects price here." />
        <div className="onb-fields two">
          <div className="field"><label htmlFor="employees">People on your team</label><input id="employees" type="number" inputMode="numeric" min={1} value={sizing.employeeCount ?? ""} onChange={(e) => update((a) => ({ ...a, sizing: { ...a.sizing, employeeCount: e.target.value ? Number(e.target.value) : undefined } }))} placeholder="e.g. 8" /></div>
          <div className="field"><label htmlFor="locations">Locations or branches</label><input id="locations" type="number" inputMode="numeric" min={1} value={sizing.locationCount ?? ""} onChange={(e) => update((a) => ({ ...a, sizing: { ...a.sizing, locationCount: e.target.value ? Number(e.target.value) : undefined } }))} placeholder="e.g. 1" /></div>
        </div>
        <fieldset className="onb-sizes"><legend>Business size{r && <span className="onb-hint"> · suggested: {sizeName(r.computedSize)}</span>}</legend>
          {catalogue.sizes.map((s) => {
            const active = (r?.size ?? sizing.sizeOverride) === s.size;
            return <button key={s.size} type="button" className={`onb-size ${active ? "selected" : ""}`} aria-pressed={active} disabled={!sizingValid}
              onClick={() => update((a) => ({ ...a, sizing: { ...a.sizing, sizeOverride: r?.computedSize === s.size ? null : s.size } }))}>
              <strong>{s.label}</strong><small>{range(s)} people</small>
            </button>;
          })}
        </fieldset>
        {r?.sizeOverridden && <p className="onb-hint">You chose {sizeName(r.size)} instead of the suggested {sizeName(r.computedSize)}.</p>}
      </>}

      {step === "template" && <>
        <StepHead ref={heading} eyebrow="Recommended template" title={rec ? rec.template.name : "Preparing your template…"} text={category?.template?.tailored ? `Built for ${category.name.toLowerCase()} teams.` : "A flexible starting point you can adjust to your business."} />
        {recError && <div className="error-box" role="alert">{recError}</div>}
        {r ? <div className="onb-summary-grid">
          <SummaryTile icon={<Zap size={15} />} title="Automation" text={`${r.automationLevel.charAt(0).toUpperCase()}${r.automationLevel.slice(1)} · ${r.workflows.length} ready-made workflows`} />
          <SummaryTile icon={<UsersRound size={15} />} title="Roles" text={r.roles.length ? r.roles.map((x) => x.name).join(", ") : "Owner, managers and staff"} />
          <SummaryTile icon={<CheckCircle2 size={15} />} title="Pipeline" text={r.settings.pipelineStages.map((s) => s.name).join(" → ")} />
          <SummaryTile icon={<Bot size={15} />} title="AI agents" text={`Up to ${r.aiAgentCapacity} for your size · coming soon`} />
        </div> : !recError && <div className="onb-loading inline" role="status"><Loader2 className="spin" size={18} /> Building your recommendation…</div>}
        {r?.settings.recordNotice && <p className="onb-notice">{r.settings.recordNotice}</p>}
      </>}

      {step === "modules" && r && <>
        <StepHead ref={heading} eyebrow={rec!.template.name} title="Choose your modules" text="We've switched on what we recommend for you. Turn anything off, or on, now or later in settings." />
        {note && <div className="form-message success" role="status">{note}</div>}
        {moduleErrors.length > 0 && <div className="error-box" role="alert">{moduleErrors.join(". ")}</div>}
        {(["required", "recommended", "optional"] as const).map((tier) => {
          const list = r.modules.filter((m) => m.tier === tier);
          if (!list.length) return null;
          return <div key={tier} className="onb-group"><h3>{tier === "required" ? "Included in every workspace" : tier === "recommended" ? "Recommended for you" : "Optional"}</h3>
            <div className="onb-modules">{list.map((m) => {
              const on = selected.has(m.key);
              return <label key={m.key} className={`onb-module ${on ? "selected" : ""} ${m.tier === "required" ? "locked" : ""}`}>
                <span className="onb-option-icon"><CatalogIcon name={m.icon} size={16} /></span>
                <span className="onb-option-text"><strong>{m.name}{!m.available && <span className="badge amber">Coming soon</span>}</strong><small>{m.description}{m.dependencies.length > 0 && ` Needs ${m.dependencies.map(moduleName).join(", ")}.`}</small></span>
                {m.tier === "required" ? <Lock size={14} className="onb-lock" aria-label="Always on" /> : <input type="checkbox" className="onb-switch" checked={on} onChange={() => toggleModule(m)} aria-label={`${m.name}${m.available ? "" : " (coming soon)"}`} />}
              </label>;
            })}</div></div>;
        })}
        <p className="onb-hint">Modules marked coming soon are noted as requested. We'll let you know when they're ready.</p>
      </>}

      {step === "automation" && r && <>
        <StepHead ref={heading} eyebrow="Optional" title="Workflows and AI agents" text="Ready-made workflows are created switched off. Nothing runs until you approve it in settings." />
        <div className="onb-group"><h3>Workflows</h3>
          {r.workflows.length ? <div className="onb-modules">{r.workflows.map((w) => {
            const usable = w.available && selected.has(w.module);
            const on = usable && (answers.workflows ?? []).includes(w.key);
            return <label key={w.key} className={`onb-module ${on ? "selected" : ""} ${usable ? "" : "muted"}`}>
              <span className="onb-option-icon"><Zap size={16} /></span>
              <span className="onb-option-text"><strong>{w.name}</strong><small>{w.description}{!usable && ` Needs ${moduleName(w.module)}.`}</small></span>
              <input type="checkbox" className="onb-switch" checked={on} disabled={!usable} onChange={() => toggleIn("workflows", w.key)} aria-label={w.name} />
            </label>;
          })}</div> : <p className="onb-hint">This template has no ready-made workflows.</p>}
        </div>
        {r.aiAgents.length > 0 && <div className="onb-group"><h3>AI agents <span className="badge amber">Coming soon</span></h3>
          <p className="onb-hint">Choose the assistants you'd like. They'll arrive switched off, and they always ask before acting.</p>
          <div className="onb-modules">{r.aiAgents.map((a) => {
            const on = (answers.aiAgents ?? []).includes(a.key);
            const never = a.forbidden.map((f) => FORBIDDEN_LABELS[f]).filter(Boolean);
            return <label key={a.key} className={`onb-module ${on ? "selected" : ""}`}>
              <span className="onb-option-icon"><Bot size={16} /></span>
              <span className="onb-option-text"><strong>{a.name}</strong><small>{a.description}</small>{never.length > 0 && <small className="onb-never">Never will: {never.join(", ")}.</small>}</span>
              <input type="checkbox" className="onb-switch" checked={on} onChange={() => toggleIn("aiAgents", a.key)} aria-label={`${a.name} (coming soon)`} />
            </label>;
          })}</div></div>}
      </>}

      {step === "details" && <>
        <StepHead ref={heading} eyebrow="Almost there" title="About your organisation" text="Shown to your team and on messages you send. Only the name is required." />
        <div className="onb-fields">
          <DetailField id="name" label="Organisation name" value={details.name} error={detailErrors.name} required placeholder="e.g. Greenview Dental" autoComplete="organization" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, name: v } }))} />
          <DetailField id="phone" label="Business phone" value={details.phone} error={detailErrors.phone} type="tel" placeholder="+91 98450 12345" autoComplete="tel" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, phone: v } }))} />
          <div className="onb-fields two">
            <DetailField id="country" label="Country code" value={details.country} error={detailErrors.country} required maxLength={2} placeholder="IN" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, country: v.toUpperCase() } }))} />
            <DetailField id="timezone" label="Time zone" value={details.timezone} error={detailErrors.timezone} required placeholder="Asia/Kolkata" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, timezone: v } }))} />
          </div>
          <DetailField id="address" label="Address" value={details.addressLine} autoComplete="street-address" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, addressLine: v } }))} />
          <div className="onb-fields three">
            <DetailField id="city" label="City" value={details.city} autoComplete="address-level2" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, city: v } }))} />
            <DetailField id="region" label="State or region" value={details.region} autoComplete="address-level1" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, region: v } }))} />
            <DetailField id="postal" label="Postal code" value={details.postalCode} autoComplete="postal-code" onChange={(v) => update((a) => ({ ...a, details: { ...a.details, postalCode: v } }))} />
          </div>
        </div>
      </>}

      {step === "review" && r && <>
        <StepHead ref={heading} eyebrow="Review" title="Check your setup" text="Nothing is created until you confirm. You can change modules and workflows later." />
        <dl className="onb-review">
          <ReviewRow label="Business" onEdit={() => go("category")}>{category?.name} <span className="onb-hint">· {industry?.name}</span></ReviewRow>
          <ReviewRow label="Size" onEdit={() => go("size")}>{sizeName(r.size)} <span className="onb-hint">· {sizing.employeeCount} people, {sizing.locationCount} location{sizing.locationCount === 1 ? "" : "s"}</span></ReviewRow>
          <ReviewRow label="Template" onEdit={() => go("template")}>{rec!.template.name}</ReviewRow>
          <ReviewRow label="Modules" onEdit={() => go("modules")}>
            <span className="onb-chips">{r.modules.filter((m) => selected.has(m.key)).map((m) => <span key={m.key} className={`badge ${m.available ? "blue" : "amber"}`}>{m.name}{m.available ? "" : " · requested"}</span>)}</span>
          </ReviewRow>
          <ReviewRow label="Workflows" onEdit={() => go("automation")}>{(answers.workflows ?? []).length ? `${answers.workflows!.length} ready to approve after setup` : "None for now"}{(answers.aiAgents ?? []).length ? ` · ${answers.aiAgents!.length} AI agent${answers.aiAgents!.length === 1 ? "" : "s"} requested` : ""}</ReviewRow>
          <ReviewRow label="Organisation" onEdit={() => go("details")}>{details.name}<span className="onb-hint">{[details.city, details.country, details.timezone].filter(Boolean).length ? ` · ${[details.city, details.country, details.timezone].filter(Boolean).join(", ")}` : ""}</span></ReviewRow>
        </dl>
        <label className="onb-confirm"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> <span>I've reviewed this setup and want to create <strong>{details.name}</strong>.</span></label>
        {error && <div className="error-box" role="alert">{error}</div>}
      </>}

      {(step === "modules" || step === "automation" || step === "review") && !r && <div className="onb-loading inline" role="status"><Loader2 className="spin" size={18} /> Loading your recommendation…</div>}
    </section>

    <footer className="onb-actions">
      <div>{index > 0 && <button type="button" className="button secondary" onClick={back}><ArrowLeft size={15} /> Back</button>}</div>
      <div className="onb-actions-right">
        {sessionId && step === "industry" && <button type="button" className="onb-link" onClick={() => void startOver()}><RotateCcw size={13} /> Start over</button>}
        {step === "automation" && <button type="button" className="onb-link" onClick={() => { update((a) => ({ ...a, workflows: [], aiAgents: [] })); go("details"); }}>Skip for now</button>}
        {step === "review"
          ? <button type="button" className="button" disabled={!confirmed || creating} onClick={() => void create()}>{creating ? <><Loader2 className="spin" size={15} /> Creating workspace…</> : <>Create workspace <ArrowRight size={15} /></>}</button>
          : step !== "industry" && step !== "category" && <button type="button" className="button" disabled={!canContinue[step]} onClick={next}>Continue <ArrowRight size={15} /></button>}
      </div>
    </footer>
  </main>;
}

// ---------- Pieces ----------

function StepHead({ ref, eyebrow, title, text }: { ref: React.Ref<HTMLHeadingElement>; eyebrow: string; title: string; text: string }) {
  return <div className="onb-head"><div className="eyebrow">{eyebrow}</div><h1 ref={ref} tabIndex={-1}>{title}</h1><p>{text}</p></div>;
}

function SummaryTile({ icon, title, text }: { icon: React.ReactNode; title: string; text: string }) {
  return <div className="onb-tile"><div className="onb-tile-title">{icon}{title}</div><p>{text}</p></div>;
}

function DetailField({ id, label, value, error, onChange, required, ...input }: { id: string; label: string; value?: string; error?: string; required?: boolean; onChange: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange">) {
  const [touched, setTouched] = useState(false);
  const show = touched && error;
  return <div className="field"><label htmlFor={id}>{label}{!required && <span className="onb-optional"> · optional</span>}</label>
    <input id={id} value={value ?? ""} onChange={(e) => onChange(e.target.value)} onBlur={() => setTouched(true)} aria-invalid={Boolean(show)} aria-describedby={show ? `${id}-error` : undefined} {...input} />
    {show && <span id={`${id}-error`} className="onb-field-error">{error}</span>}
  </div>;
}

function ReviewRow({ label, onEdit, children }: { label: string; onEdit: () => void; children: React.ReactNode }) {
  return <div className="onb-review-row"><dt>{label}</dt><dd>{children}</dd><button type="button" className="onb-link" onClick={onEdit} aria-label={`Edit ${label.toLowerCase()}`}>Edit</button></div>;
}

function Activated({ organisation, rec, answers, selected, onOpen }: { organisation: { id: string; name: string }; rec: Recommendation | null; answers: Answers; selected: Set<string>; onOpen: () => void }) {
  const r = rec?.recommendation;
  const on = r?.modules.filter((m) => selected.has(m.key) && m.available).length ?? 0;
  const workflows = answers.workflows?.length ?? 0;
  return <main className="onb">
    <section className="onb-card onb-done">
      <span className="onb-done-mark"><CheckCircle2 size={30} /></span>
      <div className="eyebrow">Workspace ready</div>
      <h1 tabIndex={-1} autoFocus>{organisation.name} is set up</h1>
      <p>Your {rec?.template.name.toLowerCase() ?? ""} workspace has {on} modules switched on{r ? `, a ${r.settings.pipelineStages.length}-stage pipeline` : ""}{r?.roles.length ? ` and ${r.roles.length} team role${r.roles.length === 1 ? "" : "s"}` : ""}.</p>
      <ol className="onb-next">
        {workflows > 0 && <li><Zap size={15} /><span><strong>Approve your workflows</strong><small>{workflows} ready-made workflow{workflows === 1 ? " is" : "s are"} waiting. They stay off until you approve them.</small></span><Link className="onb-link" href="/settings/modules">Review</Link></li>}
        <li><UsersRound size={15} /><span><strong>Invite your team</strong><small>Give each person the role that fits.</small></span><Link className="onb-link" href="/team">Invite</Link></li>
        <li><CheckCircle2 size={15} /><span><strong>Add your first enquiry</strong><small>Capture a lead and see your pipeline work.</small></span><Link className="onb-link" href="/leads">Open leads</Link></li>
      </ol>
      <button type="button" className="button wide" onClick={onOpen}>Go to dashboard <ArrowRight size={15} /></button>
    </section>
  </main>;
}
