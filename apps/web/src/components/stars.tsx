import { Star } from "lucide-react";

/** A 1-5 star rating, drawn (the value is also given as text for screen readers). */
export function Stars({ value, size = 14 }: { value: number; size?: number }) {
  return <span className="stars" role="img" aria-label={`${value} out of 5`}>{[1, 2, 3, 4, 5].map((n) => <Star key={n} size={size} className={n <= Math.round(value) ? "on" : ""} aria-hidden="true" />)}</span>;
}
