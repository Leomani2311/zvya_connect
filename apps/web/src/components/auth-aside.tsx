import type { ReactNode } from "react";
import { HeartPulse } from "lucide-react";

/** Brand panel for the sign-in screens: pastel gradient with the copy on a glass card. */
export function AuthAside({ title, text, points }: { title: ReactNode; text: string; points?: string[] }) {
  return <aside className="login-aside">
    <div className="brand"><span className="brand-mark"><HeartPulse size={18} /></span><span className="brand-name">zyva connect</span></div>
    <div className="login-copy">
      <h1>{title}</h1>
      <p>{text}</p>
      {points && <ul className="login-points">{points.map((point) => <li key={point}>{point}</li>)}</ul>}
    </div>
    <div className="login-tagline">A ZyvaCare product · Built for growing businesses</div>
  </aside>;
}
