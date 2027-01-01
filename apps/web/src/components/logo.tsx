"use client";

import { useEffect, useState } from "react";
import { API_URL } from "@/lib/api";
// The Zyva Connect mark: a lowercase "z" drawn as one connecting line, with a lime "ping"
// stuck on the corner like a sticker. Used by every shell, the sign-in screens and the favicon.

type Variant = "app" | "admin";

export function LogoMark({ size = 24, variant = "app" }: { size?: number; variant?: Variant }) {
  const tile = variant === "admin" ? "#1c2024" : "#1f6feb";
  return <svg className="logo-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <rect x="1" y="3" width="28" height="28" rx="9" fill={tile} />
    <path d="M9.5 11.5h11l-11 11h11" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="26" cy="6" r="4.5" fill="#c6f24e" stroke="var(--logo-ring, #fff)" strokeWidth="2" />
  </svg>;
}

/** Mark plus the lowercase wordmark. */
export function Logo({ size = 24, variant = "app" }: { size?: number; variant?: Variant }) {
  return <span className="logo">
    <LogoMark size={size} variant={variant} />
    <span className="logo-word"><b>zyva</b>{variant === "admin" ? "admin" : "connect"}</span>
  </span>;
}

// Organisations without an uploaded logo get a monogram in one of a few fixed colour pairs,
// chosen from its name so it is the same everywhere it appears.
const MONO = [
  ["#1f6feb", "#fff"], ["#c6f24e", "#1c2024"], ["#ff6b4a", "#fff"], ["#7c5cff", "#fff"],
  ["#ffc53d", "#1c2024"], ["#12a594", "#fff"], ["#ff8fc7", "#1c2024"], ["#1c2024", "#fff"],
] as const;

export function monogram(name: string) {
  const [first = "?", second] = name.trim().split(/\s+/).filter(Boolean);
  const letters = (second ? first.charAt(0) + second.charAt(0) : first.slice(0, 2)).toUpperCase();
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const [bg, fg] = MONO[h % MONO.length] ?? MONO[0];
  return { letters, bg, fg };
}

/** The organisation's uploaded logo when there is one (src), else its monogram. */
export function OrgMark({ name, size = 24, src }: { name: string; size?: number; src?: string | null }) {
  if (src) return <img className="org-mark org-logo" src={src} alt="" width={size} height={size} style={{ width: size, height: size, flex: `0 0 ${size}px`, borderRadius: Math.round(size * 0.3) }} />;
  const m = monogram(name || "?");
  return <span className="org-mark" aria-hidden="true" style={{ width: size, height: size, flex: `0 0 ${size}px`, background: m.bg, color: m.fg, fontSize: Math.round(size * 0.4), borderRadius: Math.round(size * 0.3) }}>{m.letters}</span>;
}

/**
 * The organisation's logo as an object URL, fetched with the session cookie (the image route is for
 * members only). Null while loading, or when there is no logo.
 */
export function useOrgLogo(organisationId: string | undefined, version: number | null | undefined) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!organisationId || !version) { setUrl(null); return; }
    let live = true, made: string | null = null;
    fetch(`${API_URL}/organisations/${organisationId}/logo?v=${version}`, { credentials: "include" })
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => { if (live && blob) { made = URL.createObjectURL(blob); setUrl(made); } })
      .catch(() => undefined);
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, [organisationId, version]);
  return url;
}
