"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { CheckCircle2, HeartPulse } from "lucide-react";
import { api } from "@/lib/api";

export default function VerifyEmailPage() {
  const [status, setStatus] = useState("Verifying your email…");
  const [success, setSuccess] = useState(false);
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get("token");
    if (!token) { setStatus("This verification link is incomplete."); return; }
    api<{ verified: boolean }>("/auth/verify-email", { method: "POST", body: JSON.stringify({ token }) })
      .then(() => { setSuccess(true); setStatus("Your email is verified. You can now sign in."); })
      .catch((error: unknown) => setStatus(error instanceof Error ? error.message : "This verification link is invalid or expired."));
  }, []);
  return <main className="login-screen"><aside className="login-aside"><div className="brand"><span className="brand-mark"><HeartPulse size={18} /></span><span className="brand-name">zyva connect</span></div><div className="login-copy"><h1>One more step to your workspace.</h1><p>We verify every account so your organisation and customer records stay protected.</p></div><div style={{ color: "#0369a1", fontSize: 11 }}>A ZyvaCare product · Built for healthcare teams</div></aside><section className="login-main"><div className="login-card"><div className="empty-icon" style={{ marginLeft: 0 }}>{success ? <CheckCircle2 size={19} /> : <HeartPulse size={19} />}</div><div className="eyebrow" style={{ marginTop: 17 }}>Email verification</div><h2>{success ? "Verified" : "Check your email"}</h2><p>{status}</p>{success && <Link className="button" href="/login">Continue to sign in</Link>}</div></section></main>;
}
