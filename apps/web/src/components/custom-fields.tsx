"use client";

export type FieldDef = { id: string; key: string; label: string; type: "TEXT" | "NUMBER" | "DATE" | "SELECT" | "BOOLEAN"; options: string[]; required: boolean };
export type FieldValues = Record<string, string | number | boolean>;

/** Inputs for an organisation's custom fields; renders nothing when none are defined. */
export function CustomFieldInputs({ defs, values, onChange }: { defs: FieldDef[]; values: FieldValues; onChange: (values: FieldValues) => void }) {
  const set = (key: string, value: string | number | boolean | undefined) => {
    const next = { ...values };
    if (value === undefined || value === "") delete next[key]; else next[key] = value;
    onChange(next);
  };
  return <>{defs.map((def) => {
    const id = `cf-${def.key}`;
    const label = <label htmlFor={id}>{def.label}{def.required ? " *" : ""}</label>;
    const value = values[def.key];
    switch (def.type) {
      case "SELECT": return <div className="field" key={def.id}>{label}<select id={id} className="select-control" required={def.required} value={String(value ?? "")} onChange={(e) => set(def.key, e.target.value)}><option value="">—</option>{def.options.map((o) => <option key={o}>{o}</option>)}</select></div>;
      case "BOOLEAN": return <div className="field" key={def.id}>{label}<select id={id} className="select-control" required={def.required} value={value === undefined ? "" : value ? "yes" : "no"} onChange={(e) => set(def.key, e.target.value === "" ? undefined : e.target.value === "yes")}><option value="">—</option><option value="yes">Yes</option><option value="no">No</option></select></div>;
      case "NUMBER": return <div className="field" key={def.id}>{label}<input id={id} type="number" step="any" required={def.required} value={String(value ?? "")} onChange={(e) => set(def.key, e.target.value === "" ? undefined : Number(e.target.value))} /></div>;
      case "DATE": return <div className="field" key={def.id}>{label}<input id={id} type="date" required={def.required} value={String(value ?? "")} onChange={(e) => set(def.key, e.target.value)} /></div>;
      default: return <div className="field" key={def.id}>{label}<input id={id} maxLength={500} required={def.required} value={String(value ?? "")} onChange={(e) => set(def.key, e.target.value)} /></div>;
    }
  })}</>;
}

/** Read-only display of stored custom field values, in definition order. */
export function CustomFieldValues({ defs, values }: { defs: FieldDef[]; values: FieldValues | null | undefined }) {
  const shown = defs.filter((d) => values && values[d.key] !== undefined);
  if (!shown.length) return null;
  return <>{shown.map((d) => <div key={d.id}><div className="profile-label">{d.label}</div><div className="profile-value">{d.type === "BOOLEAN" ? (values![d.key] ? "Yes" : "No") : String(values![d.key])}</div></div>)}</>;
}
