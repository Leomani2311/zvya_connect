import { rupees } from "@/components/platform-shell";

export type CataloguePrice = { id: string; interval: "MONTHLY" | "ANNUAL"; amountPaise: number; taxInclusive: boolean };

/** A price as admins read it, e.g. "₹2,999/month + GST". */
export const priceText = (p: CataloguePrice) => `${rupees(p.amountPaise)}/${p.interval === "MONTHLY" ? "month" : "year"}${p.taxInclusive ? " incl. GST" : " + GST"}`;

export const PlaceholderBadge = () => <span className="badge amber" title="Sample data: replace the values and clear the flag before activating">placeholder</span>;
