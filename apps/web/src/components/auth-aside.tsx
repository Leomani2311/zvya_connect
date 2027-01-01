import type { ReactNode } from "react";
import { Logo } from "@/components/logo";

/** Brand panel for the sign-in screens. */
export function AuthAside({ title, text, points }: { title: ReactNode; text: string; points?: string[] }) {
  return <aside className="login-aside">
    <div className="brand"><Logo size={28} /></div>
    <div className="login-copy">
      <h1>{title}</h1>
      <p>{text}</p>
      {points && <ul className="login-points">{points.map((point) => <li key={point}>{point}</li>)}</ul>}
    </div>
    <div className="login-tagline">A ZyvaCare product · Built for growing businesses</div>
  </aside>;
}
